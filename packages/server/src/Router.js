const {
  FrameTypes: {
    REQUEST,
    RESPONSE,
    STREAM_START,
    STREAM_DATA,
    STREAM_END,
    ERROR,
    SUBSCRIBE,
    UNSUBSCRIBE,
    PUBLISH,
    ROUTE_REQUEST,
    PRIORITY_ACK,
    PRIORITY,
  },
  Serializer,
  errors: {
    ValidationError,
    RouteTimeoutError,
    AuthRequiredError,
    AuthInsufficientPermissionsError,
    RateLimitError,
    AfterLinkError,
  },
  schema: {
    isZodSchema,
    isPlainJsonSchema,
    validateSchema,
  },
} = require('@ajaymyth/core');
const { TokenBucket } = require('./middleware/rate-limit');
const { isRoleList } = require('./private-deployment');

function isSchemaObject(candidate) {
  return isZodSchema(candidate) || isPlainJsonSchema(candidate);
}

function hasAnyRole(session, allowedRoles) {
  const user = session?.user;
  const roles = Array.isArray(user?.roles) ? user.roles : [user?.role];
  return allowedRoles.some((role) => roles.includes(role));
}

class IncomingStream {
  constructor() {
    this._queue = [];
    this._waiters = [];
    this._ended = false;
    this._error = null;
  }

  push(chunk) {
    if (this._ended) return;
    if (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: chunk, done: false });
    } else {
      this._queue.push(chunk);
    }
  }

  end() {
    if (this._ended) return;
    this._ended = true;
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(err) {
    if (this._ended) return;
    this._ended = true;
    this._error = err;
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.reject(err);
    }
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this._queue.length > 0) {
          return Promise.resolve({ value: this._queue.shift(), done: false });
        }
        if (this._error) {
          const err = this._error;
          this._error = null;
          return Promise.reject(err);
        }
        if (this._ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this._waiters.push({ resolve, reject });
        });
      },
    };
  }
}

class Router {
  constructor(options = {}) {
    this.routes = new Map();
    this.middlewares = [];
    this.pubSubBroker = new PubSubBroker();
    this.logger = options.logger || null;
    this.metrics = options.metrics || null;
    this.tracing = options.tracing || null;
    this.defaultTimeout = options.defaultTimeout || 0;
    this.protectedTopics = options.protectedTopics || null;
  }

  register(route, handler, schema = null, options = {}) {
    if (typeof handler !== 'function') {
      throw new TypeError(`Handler for route '${route}' must be a function`);
    }

    let resolvedSchema = schema;
    let resolvedOptions = options || {};
    if (schema && !isSchemaObject(schema) && typeof schema === 'object' && Object.keys(resolvedOptions).length === 0) {
      resolvedSchema = schema.inputSchema || schema.schema || null;
      resolvedOptions = schema;
    }
    if (this.protectedTopics) {
      if (!isRoleList(resolvedOptions.roles)) {
        throw new TypeError(`Protected route '${route}' requires one or more caller roles`);
      }
      if (resolvedOptions.streaming ||
          (resolvedOptions.timeout !== undefined &&
            (!Number.isInteger(resolvedOptions.timeout) || resolvedOptions.timeout <= 0 ||
              resolvedOptions.timeout > this.defaultTimeout))) {
        throw new TypeError(`Protected route '${route}' requires a bounded request timeout and no streaming`);
      }
      resolvedOptions = { ...resolvedOptions, roles: [...resolvedOptions.roles] };
    }

    let routeBuckets = null;
    if (resolvedOptions.rateLimit && resolvedOptions.rateLimit.enabled !== false) {
      routeBuckets = new Map();
    }

    this.routes.set(route, {
      handler,
      schema: resolvedSchema,
      options: resolvedOptions,
      routeBuckets,
    });
  }

  getRouteDefinitions() {
    const definitions = [];
    for (const [name, config] of this.routes.entries()) {
      definitions.push({
        name,
        schema: config.schema || null,
        outputSchema: config.options?.outputSchema || null,
        description: config.options?.description || '',
        tags: config.options?.tags || [],
        auth: Boolean(config.options?.auth || (config.options?.roles && config.options.roles.length > 0)),
        roles: config.options?.roles || [],
        timeout: config.options?.timeout || this.defaultTimeout || 0,
        streaming: Boolean(config.options?.streaming),
        mcp: config.options?.mcp !== undefined ? config.options.mcp : null,
      });
    }
    return definitions;
  }

  addMiddleware(middleware) {
    if (typeof middleware !== 'function') {
      throw new TypeError('Middleware must be a function');
    }
    this.middlewares.push(middleware);
  }

  async dispatch(frame, connection) {
    const { type, messageId, payload } = frame;

    switch (type) {
      case REQUEST:
      case ROUTE_REQUEST:
        await this._handleRequest(frame, connection);
        break;
      case STREAM_START:
        await this._handleIncomingStreamStart(frame, connection);
        break;
      case STREAM_DATA:
        this._handleIncomingStreamData(payload, messageId, connection);
        break;
      case STREAM_END:
        this._handleIncomingStreamEnd(messageId, connection);
        break;
      case SUBSCRIBE:
        this._handleSubscribe(payload, messageId, connection);
        break;
      case UNSUBSCRIBE:
        this._handleUnsubscribe(payload, messageId, connection);
        break;
      case PUBLISH:
        if (this.protectedTopics) {
          connection.sendError('AUTH_INSUFFICIENT_PERMISSIONS', 'Only the server can publish events', messageId);
        } else {
          this._handlePublish(payload, connection);
        }
        break;
      default:
        connection.sendError('UNKNOWN_FRAME_TYPE', `Unexpected frame type: 0x${type.toString(16)}`, messageId);
    }
  }

  async _handleRequest(frame, connection) {
    const { messageId, payload } = frame;
    let route, body, headers;
    try {
      const decoded = Serializer.decode(payload);
      route = decoded.route;
      body = decoded.body !== undefined ? decoded.body : {};
      headers = decoded.headers || {};
    } catch {
      connection.sendError('MALFORMED_PAYLOAD', 'Invalid request payload', messageId);
      return;
    }

    await this.executeRequest({
      route,
      body,
      headers,
      frame,
      session: connection.session,
      connection,
      sendFrame: (type, flags, msgId, outPayload) => connection.send(type, flags, msgId, outPayload),
      sendError: (code, msg, msgId, details) => {
        const errPayload = Serializer.encode({ code, message: msg, ...(details ? { details } : {}) });
        connection.send(ERROR, 0, msgId, errPayload);
      },
      destroyConnection: () => connection.destroy(),
      onComplete: connection._onRequestComplete,
    });
  }

  async _handleIncomingStreamStart(frame, connection) {
    const { messageId, payload } = frame;
    let decoded;
    try {
      decoded = Serializer.decode(payload);
    } catch {
      connection.sendError('MALFORMED_PAYLOAD', 'Invalid stream start payload', messageId);
      return;
    }

    const route = decoded.route;
    if (!route) {
      connection.sendError('MALFORMED_PAYLOAD', 'Stream start missing route', messageId);
      return;
    }

    if (!connection._incomingStreams) {
      connection._incomingStreams = new Map();
    }

    const incomingStream = new IncomingStream();
    connection._incomingStreams.set(messageId, incomingStream);

    await this.executeRequest({
      route,
      body: decoded.body || {},
      headers: decoded.headers || {},
      frame,
      stream: incomingStream,
      session: connection.session,
      connection,
      sendFrame: (type, flags, msgId, outPayload) => connection.send(type, flags, msgId, outPayload),
      sendError: (code, msg, msgId, details) => {
        incomingStream.fail(new Error(msg));
        connection._incomingStreams.delete(msgId);
        const errPayload = Serializer.encode({ code, message: msg, ...(details ? { details } : {}) });
        connection.send(ERROR, 0, msgId, errPayload);
      },
      destroyConnection: () => connection.destroy(),
      onComplete: (r, latency, isErr) => {
        connection._incomingStreams?.delete(messageId);
        if (connection._onRequestComplete) {
          connection._onRequestComplete(r, latency, isErr);
        }
      },
    });
  }

  _handleIncomingStreamData(payload, messageId, connection) {
    const stream = connection._incomingStreams?.get(messageId);
    if (!stream) return;
    try {
      const decoded = Serializer.decode(payload);
      stream.push(decoded.chunk !== undefined ? decoded.chunk : decoded);
    } catch {
      stream.fail(new Error('Malformed stream chunk'));
      connection._incomingStreams.delete(messageId);
    }
  }

  _handleIncomingStreamEnd(messageId, connection) {
    const stream = connection._incomingStreams?.get(messageId);
    if (!stream) return;
    stream.end();
    connection._incomingStreams.delete(messageId);
  }

  async executeRequest({
    route,
    body,
    headers = {},
    frame,
    stream = null,
    session,
    connection,
    sendFrame,
    sendError,
    destroyConnection,
    onComplete,
  }) {
    const messageId = frame.messageId;
    const priority = frame.priority !== undefined ? frame.priority : PRIORITY.NORMAL;
    const routingKey = frame.routingKey || '';

    if (this.metrics && frame.version === 2) {
      const label = Object.keys(PRIORITY).find((k) => PRIORITY[k] === priority) || 'NORMAL';
      this.metrics.recordPriority(priority, label);
      if (routingKey) {
        this.metrics.recordRoutingKey(routingKey);
      }
    }

    const routeConfig = this.routes.get(route);
    if (!routeConfig) {
      sendError('ROUTE_NOT_FOUND', `Route '${route}' not found`, messageId);
      if (onComplete) onComplete(route || 'unknown', 0, true, 'ROUTE_NOT_FOUND');
      return;
    }

    const routeOpts = routeConfig.options || {};

    // Emit PRIORITY_ACK on high-priority AL/2 requests if requested or priority >= HIGH
    if (frame.version === 2 && (priority >= PRIORITY.HIGH || routeOpts.ackPriority)) {
      try {
        const ackPayload = Serializer.encode({
          messageId,
          priority,
          routingKey,
        });
        sendFrame(PRIORITY_ACK, 0, messageId, ackPayload);
      } catch {
        // Best-effort ack
      }
    }

    // Route-level auth / RBAC check
    if (routeOpts.auth || (Array.isArray(routeOpts.roles) && routeOpts.roles.length > 0)) {
      if (!session || !session.user) {
        const authErr = new AuthRequiredError('Authentication required for this route', { requestId: messageId });
        sendFrame(ERROR, 0, messageId, Serializer.encode(authErr.toJSON()));
        if (onComplete) onComplete(route, 0, true, authErr.code);
        return;
      }

      if (Array.isArray(routeOpts.roles) && routeOpts.roles.length > 0) {
        const allowed = hasAnyRole(session, routeOpts.roles);
        if (!allowed) {
          const permErr = new AuthInsufficientPermissionsError(
            `Required role(s): ${routeOpts.roles.join(', ')}`,
            { requestId: messageId }
          );
          sendFrame(ERROR, 0, messageId, Serializer.encode(permErr.toJSON()));
          if (onComplete) onComplete(route, 0, true, permErr.code);
          return;
        }
      }
    }

    // Per-route rate limiting check
    if (routeConfig.routeBuckets) {
      const rlCfg = routeOpts.rateLimit;
      const rps = rlCfg.requestsPerSecond || 20;
      const burst = rlCfg.burstSize || rps * 2;
      const key = session?.user?.sub || session?.id || (connection.getRemoteAddress ? connection.getRemoteAddress() : 'anon');
      let bucket = routeConfig.routeBuckets.get(key);
      if (!bucket) {
        bucket = new TokenBucket(burst, rps / 1000);
        routeConfig.routeBuckets.set(key, bucket);
      }
      const rlRes = bucket.consume();
      if (!rlRes.allowed) {
        const rlErr = RateLimitError.create({
          retryAfter: rlRes.retryAfter,
          limit: rps,
          remaining: 0,
          message: rlCfg.errorMessage || `Rate limit exceeded for route '${route}'`,
          requestId: messageId,
        });
        sendFrame(ERROR, 0, messageId, Serializer.encode(rlErr.toJSON()));
        if (onComplete) onComplete(route, 0, true, rlErr.code);
        return;
      }
    }

    // Input schema validation
    let validatedBody = body;
    if (routeConfig.schema) {
      try {
        validatedBody = validateSchema(routeConfig.schema, body, messageId);
      } catch (err) {
        const validationErr = err instanceof AfterLinkError
          ? err
          : ValidationError.fromZodError(err, { requestId: messageId });
        sendFrame(ERROR, 0, messageId, Serializer.encode(validationErr.toJSON()));
        if (onComplete) onComplete(route, 0, true, validationErr.code);
        return;
      }
    }

    const abortController = new AbortController();
    const timeoutMs = routeOpts.timeout ?? this.defaultTimeout;
    let timeoutHandle = null;
    let responseSent = false;
    let streamStarted = false;
    let streamSeq = 0;
    let completedRecorded = false;
    let errorCode = '';

    const startTime = Date.now();
    const finalize = (isError, errCode = '') => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (connection && connection._abortControllers) {
        connection._abortControllers.delete(messageId);
      }
      if (!completedRecorded) {
        completedRecorded = true;
        const latencyMs = Date.now() - startTime;
        if (onComplete) {
          onComplete(route, latencyMs, isError, errCode);
        }
      }
    };

    if (connection && connection._abortControllers) {
      connection._abortControllers.set(messageId, abortController);
    }

    const traceId = this.tracing ? this.tracing.getActiveTraceId() : null;
    const reqLog = this.logger
      ? this.logger.child({
          requestId: messageId,
          sessionId: session?.id,
          route,
          ...(traceId ? { traceId } : {}),
        })
      : null;

    const req = {
      body: validatedBody,
      session,
      route,
      connection,
      headers,
      messageId,
      priority,
      routingKey,
      signal: abortController.signal,
      traceId,
      log: reqLog,
      ...(stream ? { stream } : {}),
    };

    const res = {
      send: (data) => {
        if (responseSent || streamStarted) return;
        let finalData = data;
        if (routeOpts.outputSchema) {
          finalData = validateSchema(routeOpts.outputSchema, data, messageId);
        }
        responseSent = true;
        try {
          const responsePayload = Serializer.encode({ status: 'ok', body: finalData });
          sendFrame(RESPONSE, 0, messageId, responsePayload);
          finalize(false);
        } catch {
          errorCode = 'INTERNAL_SERVER_ERROR';
          sendError('INTERNAL_SERVER_ERROR', 'Failed to encode response', messageId);
          finalize(true, errorCode);
        }
      },
      error: (code, message, details) => {
        if (responseSent) return;
        responseSent = true;
        errorCode = code || 'INTERNAL_SERVER_ERROR';
        sendError(errorCode, message, messageId, details);
        finalize(true, errorCode);
      },
      stream: (meta = {}) => {
        if (responseSent) {
          throw new Error('Response already sent');
        }
        if (!streamStarted) {
          streamStarted = true;
          const startPayload = Serializer.encode({ route, ...meta });
          sendFrame(STREAM_START, 0, messageId, startPayload);
        }
        return {
          write: (chunk) => {
            if (responseSent) return;
            const seq = ++streamSeq;
            const dataPayload = Serializer.encode({ seq, chunk });
            sendFrame(STREAM_DATA, 0, messageId, dataPayload);
          },
          end: (summary = null) => {
            if (responseSent) return;
            responseSent = true;
            const endPayload = Serializer.encode({ totalChunks: streamSeq, summary });
            sendFrame(STREAM_END, 0, messageId, endPayload);
            finalize(false);
          },
          error: (code, message, details) => {
            if (responseSent) return;
            responseSent = true;
            errorCode = code || 'STREAM_ERROR';
            sendError(errorCode, message, messageId, details);
            finalize(true, errorCode);
          },
          isEnded: () => responseSent,
          get seq() {
            return streamSeq;
          },
        };
      },
    };

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (!responseSent) {
          responseSent = true;
          abortController.abort(new RouteTimeoutError(route, timeoutMs, { requestId: messageId }));
          const timeoutErr = new RouteTimeoutError(route, timeoutMs, { requestId: messageId });
          errorCode = timeoutErr.code;
          sendFrame(ERROR, 0, messageId, Serializer.encode(timeoutErr.toJSON()));
          finalize(true, timeoutErr.code);
        }
      }, timeoutMs);
      if (timeoutHandle.unref) timeoutHandle.unref();
    }

    try {
      await this._runMiddlewares(req, async () => {
        const result = await routeConfig.handler(req, res);
        // Ergonomic handler return: if a handler returns a value without calling res.send/stream, send it automatically.
        if (result !== undefined && !responseSent && !streamStarted) {
          res.send(result);
        }
      });
    } catch (err) {
      if (!responseSent) {
        responseSent = true;
        if (err.code === 'RATE_LIMITED') {
          errorCode = err.code;
          const errorPayload = Serializer.encode({
            code: err.code,
            message: err.message,
            retryAfter: err.retryAfter,
            limit: err.limit,
            remaining: err.remaining,
          });
          sendFrame(ERROR, 0, messageId, errorPayload);
          finalize(true, err.code);
          if (err.closeConnection && destroyConnection) {
            destroyConnection();
          }
          return;
        }
        if (err instanceof AfterLinkError) {
          errorCode = err.code;
          sendFrame(ERROR, 0, messageId, Serializer.encode(err.toJSON()));
          finalize(true, err.code);
          return;
        }
        errorCode = 'INTERNAL_SERVER_ERROR';
        sendError('INTERNAL_SERVER_ERROR', err.message || 'Internal server error', messageId);
        finalize(true, errorCode);
      }
    } finally {
      if (!streamStarted && !completedRecorded) {
        finalize(!responseSent, errorCode);
      }
    }
  }

  async _runMiddlewares(req, next) {
    let index = 0;
    const run = async () => {
      if (index >= this.middlewares.length) {
        return next();
      }
      const middleware = this.middlewares[index++];
      await middleware(req, run);
    };
    await run();
  }

  _handleSubscribe(payload, messageId, connection) {
    let topic;
    try {
      topic = Serializer.decode(payload).topic;
    } catch {
      connection.sendError('MALFORMED_PAYLOAD', 'Invalid subscribe payload', messageId);
      return;
    }

    if (!topic || typeof topic !== 'string') {
      connection.sendError('VALIDATION_ERROR', 'Topic must be a non-empty string', messageId);
      return;
    }

    if (this.protectedTopics && !hasAnyRole(connection.session, this.protectedTopics.get(topic) || [])) {
      connection.sendError('AUTH_INSUFFICIENT_PERMISSIONS', 'Subscription is not permitted', messageId);
      return;
    }

    this.pubSubBroker.subscribe(topic, connection);
    this._syncPubSubMetrics();
    const ackPayload = Serializer.encode({ topic, sub_id: `s_${Date.now()}` });
    connection.send(RESPONSE, 0, messageId, ackPayload);
  }

  _handleUnsubscribe(payload, messageId, connection) {
    let topic;
    try {
      topic = Serializer.decode(payload).topic;
    } catch {
      connection.sendError('MALFORMED_PAYLOAD', 'Invalid unsubscribe payload', messageId);
      return;
    }

    this.pubSubBroker.unsubscribe(topic, connection);
    this._syncPubSubMetrics();
    const ackPayload = Serializer.encode({ topic });
    connection.send(RESPONSE, 0, messageId, ackPayload);
  }

  _handlePublish(payload, connection) {
    let topic, data;
    try {
      const decoded = Serializer.decode(payload);
      topic = decoded.topic;
      data = decoded.data;
    } catch {
      return;
    }

    this.pubSubBroker.publish(topic, data, connection);
    if (this.metrics && topic) {
      this.metrics.recordPubSubMessage(topic);
    }
  }

  publish(topic, data) {
    if (this.protectedTopics && !this.protectedTopics.has(topic)) {
      throw new TypeError('Declare the protected topic before publishing');
    }
    this.pubSubBroker.publishToAll(topic, data);
    if (this.metrics && topic) {
      this.metrics.recordPubSubMessage(topic);
    }
  }

  onDisconnect(connection) {
    this.pubSubBroker.cleanupConnection(connection);
    this._syncPubSubMetrics();
  }

  _syncPubSubMetrics() {
    if (!this.metrics) return;
    this.metrics.setGauge('afterlink_pubsub_topics_active', {}, this.pubSubBroker.topics.size);
    let totalSubs = 0;
    for (const subs of this.pubSubBroker.topics.values()) {
      totalSubs += subs.size;
    }
    this.metrics.setGauge('afterlink_pubsub_subscribers_total', {}, totalSubs);
  }

  getRouteCount() {
    return this.routes.size;
  }

  getSubscribers(topic) {
    const subs = this.pubSubBroker.topics.get(topic);
    return subs ? subs.size : 0;
  }
}

class PubSubBroker {
  constructor() {
    this.topics = new Map();
  }

  subscribe(topic, connection) {
    if (!this.topics.has(topic)) {
      this.topics.set(topic, new Set());
    }
    this.topics.get(topic).add(connection);
  }

  unsubscribe(topic, connection) {
    const subs = this.topics.get(topic);
    if (subs) {
      subs.delete(connection);
      if (subs.size === 0) {
        this.topics.delete(topic);
      }
    }
  }

  publish(topic, data, excludeConnection) {
    const subs = this.topics.get(topic);
    if (!subs || subs.size === 0) return;

    let payload;
    try {
      payload = Serializer.encode({ topic, data });
    } catch {
      return;
    }

    for (const conn of subs) {
      if (conn !== excludeConnection && conn.isActive()) {
        conn.send(PUBLISH, 0, 0, payload);
      }
    }
  }

  publishToAll(topic, data) {
    const subs = this.topics.get(topic);
    if (!subs || subs.size === 0) return;

    let payload;
    try {
      payload = Serializer.encode({ topic, data });
    } catch {
      return;
    }

    for (const conn of subs) {
      if (conn.isActive()) {
        conn.send(PUBLISH, 0, 0, payload);
      }
    }
  }

  cleanupConnection(connection) {
    for (const [topic, subs] of this.topics) {
      subs.delete(connection);
      if (subs.size === 0) {
        this.topics.delete(topic);
      }
    }
  }
}

module.exports = Router;
