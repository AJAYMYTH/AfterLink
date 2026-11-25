const {
  schema: { isZodSchema, isPlainJsonSchema, toJsonSchema, validateSchema },
  errors: {
    AuthRequiredError,
    AuthInsufficientPermissionsError,
    RateLimitError,
    ValidationError,
    RouteTimeoutError,
  },
} = require('@ajaymyth/core');
const { createLogger, MetricsRegistry, TracingManager } = require('@ajaymyth/server');
const { TokenBucket } = require('@ajaymyth/server/src/middleware/rate-limit');

const JSONRPC_VERSION = '2.0';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32003,
  TIMEOUT: -32004,
  RATE_LIMITED: -32005,
};

function makeJsonRpcResult(id, result) {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}

function makeJsonRpcError(id, code, message, data) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id !== undefined ? id : null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function compileUriTemplate(template) {
  const paramNames = [];
  const escaped = String(template).replace(/[.*+?^${}()|[\]\\]/g, (ch) => {
    if (ch === '{' || ch === '}') return ch;
    return `\\${ch}`;
  });
  const pattern = escaped.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return {
    regex: new RegExp(`^${pattern}$`),
    paramNames,
    isTemplate: paramNames.length > 0,
  };
}

function normalizeToolResult(raw) {
  if (raw && typeof raw === 'object' && Array.isArray(raw.content)) {
    return {
      content: raw.content,
      ...(raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
      ...(raw.isError ? { isError: true } : {}),
    };
  }
  if (typeof raw === 'string') {
    return { content: [{ type: 'text', text: raw }] };
  }
  if (raw === undefined || raw === null) {
    return { content: [{ type: 'text', text: 'ok' }] };
  }
  const isPlainObj = typeof raw === 'object' && !Array.isArray(raw);
  return {
    content: [{ type: 'text', text: JSON.stringify(raw) }],
    ...(isPlainObj ? { structuredContent: raw } : {}),
  };
}

function normalizeResourceContent(uri, raw, defaultMimeType = 'text/plain') {
  if (raw && typeof raw === 'object' && Array.isArray(raw.contents)) {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return {
      contents: [{ uri, mimeType: defaultMimeType, blob: raw.toString('base64') }],
    };
  }
  if (typeof raw === 'string') {
    return {
      contents: [{ uri, mimeType: defaultMimeType, text: raw }],
    };
  }
  if (raw && typeof raw === 'object' && ('text' in raw || 'blob' in raw)) {
    return {
      contents: [{ uri, mimeType: raw.mimeType || defaultMimeType, ...raw }],
    };
  }
  return {
    contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(raw, null, 2) }],
  };
}

function normalizePromptResult(raw, description) {
  if (raw && typeof raw === 'object' && Array.isArray(raw.messages)) {
    return {
      ...(description || raw.description ? { description: raw.description || description } : {}),
      messages: raw.messages,
    };
  }
  if (Array.isArray(raw)) {
    return {
      ...(description ? { description } : {}),
      messages: raw,
    };
  }
  return {
    ...(description ? { description } : {}),
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: typeof raw === 'string' ? raw : JSON.stringify(raw) },
      },
    ],
  };
}

function routeMatchesFilter(name, filter) {
  if (!filter) return false;
  if (Array.isArray(filter)) {
    return filter.some((entry) => (entry instanceof RegExp ? entry.test(name) : entry === name));
  }
  if (filter instanceof RegExp) {
    return filter.test(name);
  }
  if (typeof filter === 'function') {
    return Boolean(filter(name));
  }
  return false;
}

class McpServer {
  constructor(options = {}) {
    this.name = options.name || 'afterlink-mcp-server';
    this.version = options.version || '1.0.0';
    this.instructions = options.instructions || '';
    this.defaultToolTimeoutMs = options.defaultToolTimeoutMs ?? 30000;
    this.onToolCall = typeof options.onToolCall === 'function' ? options.onToolCall : null;

    this.logger = createLogger(
      options.logger !== undefined ? options.logger : { level: 'silent', service: 'afterlink-mcp' }
    );
    this.metrics = options.metrics instanceof MetricsRegistry
      ? options.metrics
      : options.metrics?.enabled
        ? new MetricsRegistry(options.metrics.labels)
        : null;
    this.tracing = options.tracing instanceof TracingManager
      ? options.tracing
      : options.tracing?.enabled
        ? new TracingManager(options.tracing)
        : null;

    this.tools = new Map();
    this.resources = new Map();
    this.resourceTemplates = new Map();
    this.prompts = new Map();

    this._subscriptions = new Map(); // uri -> Set<sessionId>
    this._notificationSinks = new Set(); // fn(notification, targetSessionId?)
    this._inflightRequests = new Map(); // requestKey -> AbortController
    this._logLevel = options.logLevel || 'info';
    this._rateLimitConfig = options.rateLimit || null;
    this._globalBuckets = new Map();
  }

  addNotificationSink(sink) {
    if (typeof sink === 'function') {
      this._notificationSinks.add(sink);
    }
    return () => this._notificationSinks.delete(sink);
  }

  emitNotification(method, params = {}, targetSessionId = null) {
    const notification = {
      jsonrpc: JSONRPC_VERSION,
      method,
      params,
    };
    for (const sink of this._notificationSinks) {
      try {
        sink(notification, targetSessionId);
      } catch (err) {
        this.logger.error(`Notification sink error: ${err.message}`);
      }
    }
    return notification;
  }

  tool(name, specOrSchemaOrHandler, maybeHandler) {
    if (!name || typeof name !== 'string') {
      throw new TypeError('Tool name must be a non-empty string');
    }

    let spec = {};
    let handler = maybeHandler;

    if (typeof specOrSchemaOrHandler === 'function' && !maybeHandler) {
      handler = specOrSchemaOrHandler;
    } else if (isZodSchema(specOrSchemaOrHandler) || isPlainJsonSchema(specOrSchemaOrHandler)) {
      spec = { inputSchema: specOrSchemaOrHandler };
    } else if (specOrSchemaOrHandler && typeof specOrSchemaOrHandler === 'object') {
      spec = specOrSchemaOrHandler;
      if (!handler && typeof spec.handler === 'function') {
        handler = spec.handler;
      }
    }

    if (typeof handler !== 'function') {
      throw new TypeError(`Tool '${name}' must provide a handler function`);
    }

    const inputSchema = spec.inputSchema || spec.schema || null;
    const outputSchema = spec.outputSchema || null;
    const jsonInputSchema = inputSchema ? toJsonSchema(inputSchema) : { type: 'object', properties: {} };
    const jsonOutputSchema = outputSchema ? toJsonSchema(outputSchema) : null;

    this.tools.set(name, {
      name,
      description: spec.description || '',
      inputSchema,
      outputSchema,
      jsonInputSchema,
      jsonOutputSchema,
      annotations: spec.annotations || null,
      timeout: spec.timeout ?? this.defaultToolTimeoutMs,
      auth: Boolean(spec.auth || (spec.roles && spec.roles.length > 0)),
      roles: spec.roles || [],
      rateLimit: spec.rateLimit || null,
      buckets: spec.rateLimit ? new Map() : null,
      handler,
    });

    this.emitNotification('notifications/tools/list_changed', {});
    return this;
  }

  removeTool(name) {
    const deleted = this.tools.delete(name);
    if (deleted) {
      this.emitNotification('notifications/tools/list_changed', {});
    }
    return deleted;
  }

  resource(uriOrTemplate, specOrReader, maybeReader) {
    if (!uriOrTemplate || typeof uriOrTemplate !== 'string') {
      throw new TypeError('Resource URI or template must be a non-empty string');
    }

    let spec = {};
    let reader = maybeReader;
    if (typeof specOrReader === 'function' && !maybeReader) {
      reader = specOrReader;
    } else if (specOrReader && typeof specOrReader === 'object') {
      spec = specOrReader;
      if (!reader && typeof spec.read === 'function') {
        reader = spec.read;
      }
    }

    if (typeof reader !== 'function') {
      throw new TypeError(`Resource '${uriOrTemplate}' must provide a reader function`);
    }

    const compiled = compileUriTemplate(uriOrTemplate);
    const entry = {
      uri: uriOrTemplate,
      name: spec.name || uriOrTemplate,
      description: spec.description || '',
      mimeType: spec.mimeType || 'text/plain',
      auth: Boolean(spec.auth || (spec.roles && spec.roles.length > 0)),
      roles: spec.roles || [],
      list: typeof spec.list === 'function' ? spec.list : null,
      reader,
      compiled,
    };

    if (compiled.isTemplate) {
      this.resourceTemplates.set(uriOrTemplate, entry);
    } else {
      this.resources.set(uriOrTemplate, entry);
    }

    this.emitNotification('notifications/resources/list_changed', {});
    return this;
  }

  async notifyResourceUpdated(uri) {
    const subscribers = this._subscriptions.get(uri);
    if (!subscribers || subscribers.size === 0) {
      this.emitNotification('notifications/resources/updated', { uri });
      return;
    }
    for (const sessionId of subscribers) {
      this.emitNotification('notifications/resources/updated', { uri }, sessionId);
    }
  }

  prompt(name, specOrHandler, maybeHandler) {
    if (!name || typeof name !== 'string') {
      throw new TypeError('Prompt name must be a non-empty string');
    }

    let spec = {};
    let handler = maybeHandler;
    if (typeof specOrHandler === 'function' && !maybeHandler) {
      handler = specOrHandler;
    } else if (specOrHandler && typeof specOrHandler === 'object') {
      spec = specOrHandler;
      if (!handler && typeof spec.handler === 'function') {
        handler = spec.handler;
      }
    }

    if (typeof handler !== 'function') {
      throw new TypeError(`Prompt '${name}' must provide a handler function`);
    }

    this.prompts.set(name, {
      name,
      description: spec.description || '',
      arguments: Array.isArray(spec.arguments) ? spec.arguments : [],
      auth: Boolean(spec.auth || (spec.roles && spec.roles.length > 0)),
      roles: spec.roles || [],
      handler,
    });

    this.emitNotification('notifications/prompts/list_changed', {});
    return this;
  }

  fromAfterLinkServer(afterlinkServer, options = {}) {
    if (!afterlinkServer || !afterlinkServer.router) {
      throw new TypeError('fromAfterLinkServer requires a valid AfterLink Server instance');
    }

    const prefix = options.prefix || '';
    const include = options.include || null;
    const exclude = options.exclude || null;
    const readOnlyRoutes = options.readOnlyRoutes || null;
    const destructiveRoutes = options.destructiveRoutes || null;
    const mapName = options.mapName || ((route) => `${prefix}${route.replace(/[^a-zA-Z0-9_-]/g, '_')}`);

    for (const routeDef of afterlinkServer.getRoutes()) {
      if (routeDef.mcp === false) continue;
      if (include && !routeMatchesFilter(routeDef.name, include)) continue;
      if (exclude && routeMatchesFilter(routeDef.name, exclude)) continue;

      const toolName = (routeDef.mcp && routeDef.mcp.name) || mapName(routeDef.name);
      const annotations = {
        ...(routeDef.mcp?.annotations || {}),
        ...(routeMatchesFilter(routeDef.name, readOnlyRoutes) ? { readOnlyHint: true } : {}),
        ...(routeMatchesFilter(routeDef.name, destructiveRoutes) ? { destructiveHint: true } : {}),
      };

      const routeEntry = afterlinkServer.router.routes.get(routeDef.name);
      if (!routeEntry) continue;

      this.tool(
        toolName,
        {
          description: routeDef.mcp?.description || routeDef.description || `Invoke AfterLink route '${routeDef.name}'`,
          inputSchema: routeDef.schema || { type: 'object', properties: {} },
          outputSchema: routeDef.outputSchema || null,
          annotations: Object.keys(annotations).length > 0 ? annotations : null,
          timeout: routeDef.timeout || this.defaultToolTimeoutMs,
          auth: routeDef.auth,
          roles: routeDef.roles,
        },
        async (args, ctx) => {
          let captured = null;
          let capturedErr = null;
          let streamChunks = null;

          const req = {
            body: args,
            route: routeDef.name,
            headers: {},
            messageId: ctx.requestId,
            priority: 3,
            routingKey: '',
            signal: ctx.signal,
            traceId: ctx.traceId,
            log: ctx.log,
            session: ctx.session || {
              id: ctx.sessionId,
              user: ctx.user || null,
              capabilities: ['mcp'],
            },
            connection: {
              session: ctx.session || { id: ctx.sessionId, user: ctx.user || null },
              getRemoteAddress: () => ctx.session?.remoteAddress || 'mcp',
            },
          };

          const res = {
            send: (data) => {
              captured = data;
            },
            error: (code, message, details) => {
              const err = new Error(message || code);
              err.code = code;
              err.details = details;
              capturedErr = err;
            },
            stream: () => {
              streamChunks = [];
              return {
                write: (chunk) => {
                  streamChunks.push(chunk);
                  ctx.progress(streamChunks.length, undefined, typeof chunk === 'string' ? chunk : JSON.stringify(chunk));
                },
                end: (summary) => {
                  captured = { chunks: streamChunks, summary };
                },
                error: (code, message) => {
                  const err = new Error(message || code);
                  err.code = code;
                  capturedErr = err;
                },
                isEnded: () => captured !== null || capturedErr !== null,
                get seq() {
                  return streamChunks.length;
                },
              };
            },
          };

          await afterlinkServer.router._runMiddlewares(req, async () => {
            const ret = await routeEntry.handler(req, res);
            if (ret !== undefined && captured === null && capturedErr === null && streamChunks === null) {
              captured = ret;
            }
          });

          if (capturedErr) {
            throw capturedErr;
          }
          return captured;
        }
      );
    }

    return this;
  }

  _checkAuth(spec, session) {
    if (!spec.auth && (!spec.roles || spec.roles.length === 0)) {
      return;
    }
    const user = session?.user || null;
    if (!user) {
      throw new AuthRequiredError('Authentication required');
    }
    if (Array.isArray(spec.roles) && spec.roles.length > 0) {
      const userRoles = Array.isArray(user.roles)
        ? user.roles
        : user.role
          ? [user.role]
          : [];
      if (!spec.roles.some((r) => userRoles.includes(r))) {
        throw new AuthInsufficientPermissionsError(`Required role(s): ${spec.roles.join(', ')}`);
      }
    }
  }

  _checkRateLimit(spec, sessionId, user) {
    const key = user?.sub || sessionId || 'default';
    if (this._rateLimitConfig?.enabled) {
      let bucket = this._globalBuckets.get(key);
      if (!bucket) {
        const rps = this._rateLimitConfig.requestsPerSecond || 60;
        const burst = this._rateLimitConfig.burstSize || rps * 2;
        bucket = new TokenBucket(burst, rps / 1000);
        this._globalBuckets.set(key, bucket);
      }
      const res = bucket.consume();
      if (!res.allowed) {
        throw RateLimitError.create({
          retryAfter: res.retryAfter,
          limit: this._rateLimitConfig.requestsPerSecond || 60,
          remaining: 0,
        });
      }
    }

    if (spec.buckets && spec.rateLimit) {
      let bucket = spec.buckets.get(key);
      if (!bucket) {
        const rps = spec.rateLimit.requestsPerSecond || 10;
        const burst = spec.rateLimit.burstSize || rps * 2;
        bucket = new TokenBucket(burst, rps / 1000);
        spec.buckets.set(key, bucket);
      }
      const res = bucket.consume();
      if (!res.allowed) {
        throw RateLimitError.create({
          retryAfter: res.retryAfter,
          limit: spec.rateLimit.requestsPerSecond || 10,
          remaining: 0,
        });
      }
    }
  }

  getCapabilities() {
    const capabilities = {
      logging: {},
      tools: { listChanged: true },
      resources: { subscribe: true, listChanged: true },
      prompts: { listChanged: true },
    };
    return capabilities;
  }

  async handleJsonRpc(message, sessionContext = {}) {
    if (Array.isArray(message)) {
      const responses = await Promise.all(
        message.map((entry) => this.handleJsonRpc(entry, sessionContext))
      );
      const nonNull = responses.filter((r) => r !== null);
      return nonNull.length > 0 ? nonNull : null;
    }

    if (!message || typeof message !== 'object' || message.jsonrpc !== JSONRPC_VERSION || typeof message.method !== 'string') {
      return makeJsonRpcError(message?.id, JSONRPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request');
    }

    const { id, method, params = {} } = message;
    const isNotification = id === undefined || id === null;
    const sessionId = sessionContext.sessionId || sessionContext.session?.id || 'default';

    if (method === 'notifications/initialized') {
      return null;
    }

    if (method === 'notifications/cancelled') {
      const reqKey = `${sessionId}:${params.requestId}`;
      const controller = this._inflightRequests.get(reqKey);
      if (controller) {
        controller.abort(new Error(params.reason || 'Cancelled by client'));
      }
      return null;
    }

    try {
      let result;
      switch (method) {
        case 'initialize': {
          const clientVer = params.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer)
            ? clientVer
            : DEFAULT_PROTOCOL_VERSION;
          result = {
            protocolVersion,
            capabilities: this.getCapabilities(),
            serverInfo: {
              name: this.name,
              version: this.version,
            },
            ...(this.instructions ? { instructions: this.instructions } : {}),
          };
          break;
        }

        case 'ping': {
          result = {};
          break;
        }

        case 'logging/setLevel': {
          if (params.level) {
            this._logLevel = params.level;
          }
          result = {};
          break;
        }

        case 'tools/list': {
          const tools = Array.from(this.tools.values()).map((t) => ({
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            inputSchema: t.jsonInputSchema,
            ...(t.jsonOutputSchema ? { outputSchema: t.jsonOutputSchema } : {}),
            ...(t.annotations ? { annotations: t.annotations } : {}),
          }));
          result = { tools };
          break;
        }

        case 'tools/call': {
          result = await this._handleToolCall(id, params, sessionContext, sessionId);
          break;
        }

        case 'resources/list': {
          const resources = [];
          for (const r of this.resources.values()) {
            resources.push({
              uri: r.uri,
              name: r.name,
              ...(r.description ? { description: r.description } : {}),
              ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            });
          }
          for (const tmpl of this.resourceTemplates.values()) {
            if (tmpl.list) {
              const items = await tmpl.list(sessionContext);
              for (const item of items || []) {
                resources.push({
                  uri: item.uri,
                  name: item.name || item.uri,
                  ...(item.description ? { description: item.description } : {}),
                  ...(item.mimeType || tmpl.mimeType ? { mimeType: item.mimeType || tmpl.mimeType } : {}),
                });
              }
            }
          }
          result = { resources };
          break;
        }

        case 'resources/templates/list': {
          const resourceTemplates = Array.from(this.resourceTemplates.values()).map((t) => ({
            uriTemplate: t.uri,
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            ...(t.mimeType ? { mimeType: t.mimeType } : {}),
          }));
          result = { resourceTemplates };
          break;
        }

        case 'resources/read': {
          result = await this._handleResourceRead(params, sessionContext);
          break;
        }

        case 'resources/subscribe': {
          if (!params.uri || typeof params.uri !== 'string') {
            return makeJsonRpcError(id, JSONRPC_ERRORS.INVALID_PARAMS, 'Missing resource uri');
          }
          if (!this._subscriptions.has(params.uri)) {
            this._subscriptions.set(params.uri, new Set());
          }
          this._subscriptions.get(params.uri).add(sessionId);
          result = {};
          break;
        }

        case 'resources/unsubscribe': {
          if (params.uri && this._subscriptions.has(params.uri)) {
            this._subscriptions.get(params.uri).delete(sessionId);
          }
          result = {};
          break;
        }

        case 'prompts/list': {
          const prompts = Array.from(this.prompts.values()).map((p) => ({
            name: p.name,
            ...(p.description ? { description: p.description } : {}),
            ...(p.arguments.length > 0 ? { arguments: p.arguments } : {}),
          }));
          result = { prompts };
          break;
        }

        case 'prompts/get': {
          result = await this._handlePromptGet(params, sessionContext);
          break;
        }

        default: {
          if (isNotification) return null;
          return makeJsonRpcError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Method '${method}' not found`);
        }
      }

      if (isNotification) return null;
      return makeJsonRpcResult(id, result);
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof AuthRequiredError) {
        return makeJsonRpcError(id, JSONRPC_ERRORS.UNAUTHORIZED, err.message);
      }
      if (err instanceof AuthInsufficientPermissionsError) {
        return makeJsonRpcError(id, JSONRPC_ERRORS.FORBIDDEN, err.message);
      }
      if (err instanceof RateLimitError) {
        return makeJsonRpcError(id, JSONRPC_ERRORS.RATE_LIMITED, err.message, { retryAfter: err.retryAfter });
      }
      if (err instanceof ValidationError) {
        return makeJsonRpcError(id, JSONRPC_ERRORS.INVALID_PARAMS, err.message, err.details);
      }
      if (err instanceof RouteTimeoutError) {
        return makeJsonRpcError(id, JSONRPC_ERRORS.TIMEOUT, err.message);
      }
      return makeJsonRpcError(id, err.rpcCode || JSONRPC_ERRORS.INTERNAL_ERROR, err.message || 'Internal error');
    }
  }

  async _handleToolCall(id, params, sessionContext, sessionId) {
    const toolName = params?.name;
    if (!toolName || typeof toolName !== 'string') {
      const err = new ValidationError('Missing tool name');
      throw err;
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      const notFound = new Error(`Tool '${toolName}' not found`);
      notFound.rpcCode = JSONRPC_ERRORS.METHOD_NOT_FOUND;
      throw notFound;
    }

    const session = sessionContext.session || { id: sessionId, user: sessionContext.user || null };
    this._checkAuth(tool, session);
    this._checkRateLimit(tool, sessionId, session.user);

    const rawArgs = params.arguments !== undefined ? params.arguments : {};
    const validatedArgs = tool.inputSchema
      ? validateSchema(tool.inputSchema, rawArgs, id)
      : rawArgs;

    const abortController = new AbortController();
    const reqKey = `${sessionId}:${id}`;
    this._inflightRequests.set(reqKey, abortController);

    let timer = null;
    const progressToken = params._meta?.progressToken;

    const run = async () => {
      const traceId = this.tracing ? this.tracing.getActiveTraceId() : null;
      const ctx = {
        toolName,
        requestId: id,
        sessionId,
        session,
        user: session.user || null,
        signal: abortController.signal,
        traceId,
        log: this.logger.child({ tool: toolName, requestId: id, sessionId }),
        sendNotification: (method, nParams) => this.emitNotification(method, nParams, sessionId),
        progress: (progress, total, message) => {
          if (progressToken !== undefined && progressToken !== null) {
            this.emitNotification(
              'notifications/progress',
              {
                progressToken,
                progress,
                ...(total !== undefined ? { total } : {}),
                ...(message !== undefined ? { message } : {}),
              },
              sessionId
            );
          }
          if (typeof sessionContext.onProgress === 'function') {
            sessionContext.onProgress({ progress, total, message });
          }
        },
        notifyLog: (level, data, loggerName = this.name) => {
          this.emitNotification('notifications/message', { level, logger: loggerName, data }, sessionId);
        },
      };

      const startMs = Date.now();
      const span = this.tracing
        ? this.tracing.startSpan(`mcp.tool ${toolName}`, { tool: toolName, session_id: sessionId }, 'SERVER')
        : null;

      try {
        const execPromise = span
          ? this.tracing.runWithSpan(span, () => tool.handler(validatedArgs, ctx))
          : tool.handler(validatedArgs, ctx);

        let rawOutput;
        if (tool.timeout > 0) {
          rawOutput = await Promise.race([
            execPromise,
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                const tErr = new RouteTimeoutError(`mcp:${toolName}`, tool.timeout);
                abortController.abort(tErr);
                reject(tErr);
              }, tool.timeout);
              if (timer.unref) timer.unref();
            }),
          ]);
        } else {
          rawOutput = await execPromise;
        }

        const normalized = normalizeToolResult(rawOutput);
        if (tool.outputSchema && !normalized.isError) {
          const target = normalized.structuredContent !== undefined ? normalized.structuredContent : rawOutput;
          validateSchema(tool.outputSchema, target, id);
        }

        const durationMs = Date.now() - startMs;
        if (span) {
          span.setStatus(normalized.isError ? 'ERROR' : 'OK');
          span.end();
        }
        if (this.metrics) {
          this.metrics.recordRequest(`mcp/tool/${toolName}`, durationMs / 1000, normalized.isError ? 'error' : 'success');
        }
        if (this.onToolCall) {
          this.onToolCall({ tool: toolName, sessionId, user: session.user, durationMs, isError: Boolean(normalized.isError) });
        }
        return normalized;
      } catch (err) {
        const durationMs = Date.now() - startMs;
        if (span) {
          span.setStatus('ERROR');
          span.setAttribute('error.message', err.message);
          span.end();
        }
        if (this.metrics) {
          this.metrics.recordRequest(`mcp/tool/${toolName}`, durationMs / 1000, 'error', err.code || 'TOOL_ERROR');
        }
        if (this.onToolCall) {
          this.onToolCall({ tool: toolName, sessionId, user: session.user, durationMs, isError: true, error: err.message });
        }
        if (err instanceof AuthRequiredError || err instanceof AuthInsufficientPermissionsError || err instanceof RateLimitError) {
          throw err;
        }
        return {
          content: [{ type: 'text', text: err.message || 'Tool execution failed' }],
          isError: true,
        };
      } finally {
        if (timer) clearTimeout(timer);
        this._inflightRequests.delete(reqKey);
      }
    };

    return run();
  }

  async _handleResourceRead(params, sessionContext) {
    const uri = params?.uri;
    if (!uri || typeof uri !== 'string') {
      throw new ValidationError('Missing resource uri');
    }

    const session = sessionContext.session || { id: sessionContext.sessionId || 'default', user: sessionContext.user || null };

    const staticEntry = this.resources.get(uri);
    if (staticEntry) {
      this._checkAuth(staticEntry, session);
      const raw = await staticEntry.reader(uri, {}, { session, user: session.user });
      return normalizeResourceContent(uri, raw, staticEntry.mimeType);
    }

    for (const tmpl of this.resourceTemplates.values()) {
      const match = uri.match(tmpl.compiled.regex);
      if (match) {
        this._checkAuth(tmpl, session);
        const templateParams = {};
        tmpl.compiled.paramNames.forEach((name, idx) => {
          templateParams[name] = decodeURIComponent(match[idx + 1]);
        });
        const raw = await tmpl.reader(uri, templateParams, { session, user: session.user });
        return normalizeResourceContent(uri, raw, tmpl.mimeType);
      }
    }

    const err = new Error(`Resource '${uri}' not found`);
    err.rpcCode = JSONRPC_ERRORS.INVALID_PARAMS;
    throw err;
  }

  async _handlePromptGet(params, sessionContext) {
    const name = params?.name;
    if (!name || typeof name !== 'string') {
      throw new ValidationError('Missing prompt name');
    }

    const prompt = this.prompts.get(name);
    if (!prompt) {
      const err = new Error(`Prompt '${name}' not found`);
      err.rpcCode = JSONRPC_ERRORS.INVALID_PARAMS;
      throw err;
    }

    const session = sessionContext.session || { id: sessionContext.sessionId || 'default', user: sessionContext.user || null };
    this._checkAuth(prompt, session);

    const args = params.arguments || {};
    for (const argSpec of prompt.arguments) {
      if (argSpec.required && (args[argSpec.name] === undefined || args[argSpec.name] === '')) {
        throw new ValidationError(`Missing required prompt argument '${argSpec.name}'`);
      }
    }

    const raw = await prompt.handler(args, { session, user: session.user });
    return normalizePromptResult(raw, prompt.description);
  }
}

module.exports = {
  McpServer,
  JSONRPC_VERSION,
  JSONRPC_ERRORS,
  SUPPORTED_PROTOCOL_VERSIONS,
};
