const {
  Frame,
  FrameTypes: {
    HELLO,
    HELLO_ACK,
    ERROR,
    PING,
    PONG,
    REQUEST,
    ROUTE_REQUEST,
    STREAM_START,
    STREAM_DATA,
    RESPONSE,
    STREAM_END,
  },
  Serializer,
  compression,
  errors: {
    AuthFailedError,
  },
} = require('@ajaymyth/core');
const FrameAccumulator = require('./FrameAccumulator');
const PRIVATE_BUFFER_LIMIT = 1024 * 1024;
const PRIVATE_TOKEN_LIFETIME_SECONDS = 900;

class Connection {
  constructor(socket, router, options = {}) {
    this.socket = socket;
    this.router = router;
    this.session = null;
    this.options = options;
    this.logger = options.logger || null;
    this._id = `conn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._closed = false;
    this._authenticationPending = false;
    this._sessionExpiresAt = Infinity;
    this._sessionTimer = null;

    // Compression state (negotiated during handshake)
    this._compression = {
      enabled: false,
      algorithm: 'none',
      level: 6,
      threshold: 1024,
    };

    // Rate limiting bucket (attached by server if enabled)
    this._rateBucket = null;

    // Active request tracking for graceful shutdown and cancellation
    this._activeRequests = new Set();
    this._abortControllers = new Map();
    this._incomingStreams = new Map();

    try {
      this.accumulator = new FrameAccumulator(this._handleFrame.bind(this),
        options.privateDeployment ? { maxBufferSize: PRIVATE_BUFFER_LIMIT } : {});
    } catch (err) {
      this._onError(err);
      socket.destroy();
      return;
    }

    socket.on('data', (data) => this._onData(data));
    socket.on('close', () => this._onClose());
    socket.on('error', (err) => this._onError(err));
    if (options.privateDeployment) {
      this._sessionTimer = setTimeout(() => this.destroy(), 5000);
      this._sessionTimer.unref();
    }
  }

  getId() {
    return this._id;
  }

  getSession() {
    return this.session;
  }

  getRemoteAddress() {
    return this.socket.remoteAddress || 'unknown';
  }

  _onData(data) {
    if (this._closed) return;
    try {
      this.accumulator.push(data);
    } catch (err) {
      this._onError(err);
      this.sendError('INVALID_FRAME', err.message);
      this.socket.destroy();
    }
  }

  _handleFrame(frame) {
    if (this._closed) return;

    if (this.options.privateDeployment) {
      if (Date.now() >= this._sessionExpiresAt || this._authenticationPending ||
          (this._rateBucket && !this._rateBucket.consume().allowed)) {
        this.destroy();
        return;
      }
      if (compression.isCompressed(frame.flags) || [STREAM_START, STREAM_DATA, STREAM_END].includes(frame.type)) {
        this.sendError('NOT_SUPPORTED', 'Private deployment supports uncompressed requests and events', frame.messageId);
        return;
      }
    }

    if (frame.type === HELLO && !this.session) {
      this._handleHandshake(frame);
    } else if (frame.type === PING && this.session) {
      const pongPayload = frame.payload.length > 0 ? frame.payload : Serializer.encode({ timestamp: Date.now() });
      this.send(PONG, 0, frame.messageId, pongPayload);
    } else if (this.session) {
      if (compression.isCompressed(frame.flags)) {
        try {
          frame.payload = compression.decompress(
            frame.payload,
            true,
            this._compression.algorithm
          );
        } catch {
          this.sendError('DECOMPRESSION_FAILED', 'Failed to decompress payload');
          return;
        }
      }

      if (frame.type === REQUEST || frame.type === ROUTE_REQUEST || frame.type === STREAM_START) {
        this._activeRequests.add(frame.messageId);
      }

      this.router.dispatch(frame, this).catch((err) => {
        this._activeRequests.delete(frame.messageId);
        this._onError(err);
      });
    } else {
      this.sendError('AUTH_REQUIRED', 'Send HELLO first');
      this.socket.destroy();
    }
  }

  async _handleHandshake(frame) {
    const isPrivate = this.options.privateDeployment;
    if (isPrivate) this._authenticationPending = true;
    try {
      const data = Serializer.decode(frame.payload);
      const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const user = isPrivate || (this.options.auth && data.auth) ? await this._validateAuth(data.auth) : null;
      if (this._closed || this.socket.destroyed) return;

      if (isPrivate) {
        this._sessionExpiresAt = user.exp * 1000;
        const remaining = this._sessionExpiresAt - Date.now();
        if (remaining <= 0) throw new AuthFailedError('Service identity expired');
        clearTimeout(this._sessionTimer);
        this._sessionTimer = setTimeout(() => this.destroy(), remaining);
        this._sessionTimer.unref();
      }

      const serverCompression = this.options.compression || {};
      const clientAlgorithm = data.compression || 'none';
      const serverEnabled = !isPrivate && serverCompression.enabled !== false;
      const serverAlgorithm = serverCompression.algorithm || 'zlib';

      let agreedAlgorithm = 'none';
      if (serverEnabled && clientAlgorithm !== 'none') {
        if (clientAlgorithm === serverAlgorithm || clientAlgorithm === 'brotli') {
          agreedAlgorithm = clientAlgorithm;
        } else if (serverAlgorithm !== 'none') {
          agreedAlgorithm = serverAlgorithm;
        }
      }

      this._compression = {
        enabled: agreedAlgorithm !== 'none',
        algorithm: agreedAlgorithm,
        level: serverCompression.level ?? 6,
        threshold: serverCompression.threshold ?? 1024,
      };

      this.session = {
        id: sessionId,
        version: data.version || 'AL/1',
        protocol: String(data.version || 'AL/1').startsWith('AL/2') ? 2 : 1,
        capabilities: data.capabilities || [],
        connectedAt: new Date().toISOString(),
        remoteAddress: this.getRemoteAddress(),
        compression: agreedAlgorithm,
        user: user || null,
      };

      const ackPayload = Serializer.encode({
        session_id: sessionId,
        server_version: this.session.protocol === 2 ? 'AL/2' : 'AL/1.1',
        accepted_protocol: this.session.protocol === 2 ? 'v2' : 'v1',
        capabilities: isPrivate
          ? ['pubsub', 'rate-limit', 'priority', 'routing-key']
          : ['streaming', 'pubsub', 'compression', 'rate-limit', 'priority', 'routing-key'],
        compression: agreedAlgorithm,
        rateLimit: this.options.rateLimit?.enabled
          ? {
              requestsPerSecond: this.options.rateLimit.requestsPerSecond,
              burstSize: this.options.rateLimit.burstSize,
            }
          : undefined,
      });
      this.send(HELLO_ACK, 0, frame.messageId, ackPayload);
    } catch (err) {
      if (isPrivate) {
        this.sendError('AUTH_FAILED', 'A valid service identity is required', frame.messageId);
        this._closed = true;
        this.socket.destroySoon();
      } else if (err instanceof AuthFailedError) {
        this.sendError(err.code, err.message);
        this.socket.destroy();
      } else {
        this.sendError('AUTH_FAILED', err.message);
        this.socket.destroy();
      }
    } finally {
      this._authenticationPending = false;
    }
  }

  async _validateAuth(token) {
    const isPrivate = this.options.privateDeployment;
    if (isPrivate && (typeof token !== 'string' || !token)) {
      throw new AuthFailedError('Missing service identity');
    }
    if (this.options.auth?.type === 'jwt' && this.options.auth.secret) {
      const { jwtVerify } = await import('jose');
      const { secret, issuer, audience } = this.options.auth;
      const { payload } = await jwtVerify(
        token,
        new TextEncoder().encode(secret),
        isPrivate ? {
          algorithms: ['HS256'],
          issuer,
          audience,
          requiredClaims: ['sub', 'iat', 'exp'],
          maxTokenAge: PRIVATE_TOKEN_LIFETIME_SECONDS,
        } : undefined
      );
      if (isPrivate && (typeof payload.sub !== 'string' || !payload.sub.trim() ||
          !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) ||
          payload.exp - payload.iat > PRIVATE_TOKEN_LIFETIME_SECONDS)) {
        throw new AuthFailedError('Invalid service identity claims');
      }
      return payload;
    }
  }

  send(type, flags, messageId, payload) {
    if (this._closed || this.socket.destroyed ||
        (this.options.privateDeployment && Date.now() >= this._sessionExpiresAt)) return;
    try {
      let finalPayload = payload;
      let finalFlags = flags;
      if (this._compression.enabled && this.session) {
        const { data, compressed } = compression.compress(
          payload,
          this._compression.algorithm,
          this._compression.level,
          this._compression.threshold
        );
        finalPayload = data;
        finalFlags = compression.setCompressedFlag(flags, compressed);
      }

      const frame = Frame.encode(type, finalFlags, messageId, finalPayload, {
        version: this.session?.protocol === 2 ? 2 : 1,
      });
      if (this.options.privateDeployment && this.socket.writableLength + frame.length > PRIVATE_BUFFER_LIMIT) {
        this.destroy();
        return;
      }
      this.socket.write(frame);

      if (type === RESPONSE || type === ERROR || type === STREAM_END) {
        this._activeRequests.delete(messageId);
      }
    } catch (err) {
      this._onError(err);
    }
  }

  sendError(code, message, messageId = 0) {
    if (this._closed || this.socket.destroyed) return;
    try {
      const payload = Serializer.encode({ code, message });
      this.send(ERROR, 0, messageId, payload);
    } catch (err) {
      this._onError(err);
    }
  }

  _onError(err) {
    if (err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ECONNABORTED') return;
    if (this.logger) {
      this.logger.error(`Connection ${this._id} error: ${err.message}`, { connectionId: this._id });
    } else {
      console.error(`[AfterLink] Connection ${this._id} error:`, err.message);
    }
  }

  _onClose() {
    this._closed = true;
    clearTimeout(this._sessionTimer);
    for (const controller of this._abortControllers.values()) {
      controller.abort(new Error('Client disconnected'));
    }
    this._abortControllers.clear();
    for (const stream of this._incomingStreams.values()) {
      stream.fail(new Error('Client disconnected'));
    }
    this._incomingStreams.clear();
    this.router.onDisconnect(this);
  }

  destroy() {
    this._closed = true;
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  isActive() {
    return !this._closed && !this.socket.destroyed && this.session !== null &&
      (!this.options.privateDeployment || Date.now() < this._sessionExpiresAt);
  }
}

module.exports = Connection;
