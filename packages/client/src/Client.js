const EventEmitter = require('events');
const { createClientTransport, isTLSUrl } = require('./transport/tls');
const {
  Frame,
  FrameTypes: {
    REQUEST,
    ROUTE_REQUEST,
    RESPONSE,
    STREAM_START,
    STREAM_DATA,
    STREAM_END,
    PRIORITY_ACK,
    ERROR,
    HELLO,
    HELLO_ACK,
    CLOSE,
    CLOSE_ACK,
    SUBSCRIBE,
    UNSUBSCRIBE,
    PUBLISH,
    PING,
    PONG,
    SERVER_CLOSING,
  },
  Serializer,
  compression,
  errors: {
    ConnectionTimeoutError,
    TLSCertInvalidError,
    fromFramePayload,
    DecompressionFailedError,
  },
} = require('@ajaymyth/core');
const PendingRequests = require('./PendingRequests');
const { CircuitBreaker, withRetry } = require('./Resilience');

class AfterLinkClientStream extends EventEmitter {
  constructor(id, onCancel) {
    super();
    this.id = id;
    this.meta = null;
    this.summary = null;
    this._queue = [];
    this._waiters = [];
    this._ended = false;
    this._error = null;
    this._onCancel = onCancel;
  }

  _onStart(meta) {
    this.meta = meta;
    this.emit('start', meta);
  }

  _onData(chunk, envelope) {
    if (this._ended) return;
    this.emit('data', chunk, envelope);
    if (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: chunk, done: false });
    } else {
      this._queue.push(chunk);
    }
  }

  _onEnd(summary) {
    if (this._ended) return;
    this._ended = true;
    this.summary = summary;
    this.emit('end', summary);
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.resolve({ value: undefined, done: true });
    }
  }

  _onError(err) {
    if (this._ended) return;
    this._ended = true;
    this._error = err;
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      waiter.reject(err);
    }
  }

  cancel(reason = new Error('Stream cancelled')) {
    if (this._ended) return;
    if (this._onCancel) this._onCancel(this.id);
    this._onError(reason);
  }

  async collect() {
    const chunks = [];
    for await (const chunk of this) {
      chunks.push(chunk);
    }
    return {
      meta: this.meta,
      chunks,
      summary: this.summary,
    };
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

class Client {
  constructor(url, options = {}) {
    this.url = new URL(url);
    this.options = {
      timeout: 30000,
      autoReconnect: false,
      maxReconnectAttempts: 5,
      reconnectDelay: 1000,
      reconnectMaxDelay: 30000,
      pingInterval: 30000,
      connectTimeout: 5000,
      protocolVersion: 2,
      autoResubscribe: true,
      ...options,
    };
    this.pending = new PendingRequests(this.options.timeout);
    this._streams = new Map();
    this._msgId = 0;
    this._protocol = 1;
    this._connected = false;
    this._connecting = false;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._handlers = new Map();
    this._eventListeners = new Map();
    this._buffer = Buffer.alloc(0);
    this.socket = null;
    this.sessionId = null;
    this._tlsEnabled = isTLSUrl(url);
    this._compression = {
      enabled: false,
      algorithm: 'none',
      level: 6,
      threshold: 1024,
    };
    this._serverClosing = false;
    this._circuitBreaker = options.circuitBreaker?.enabled
      ? new CircuitBreaker(options.circuitBreaker)
      : options.circuitBreaker instanceof CircuitBreaker
        ? options.circuitBreaker
        : null;
  }

  _nextId() {
    return (++this._msgId) >>> 0;
  }

  _encode(type, flags, messageId, payload, frameOptions = {}) {
    return Frame.encode(type, flags, messageId, payload, {
      version: this._protocol,
      ...frameOptions,
    });
  }

  _resolveProtocol(ackData, ackFrame) {
    if (this.options.protocolVersion === 1) return 1;
    if (ackData && ackData.accepted_protocol === 'v2') return 2;
    if (ackData && ackData.accepted_protocol === 'v1') return 1;
    return ackFrame && ackFrame.version === 2 ? 2 : 1;
  }

  async connect() {
    if (this._connected) {
      throw new Error('Already connected');
    }
    if (this._connecting) {
      throw new Error('Connection in progress');
    }

    this._connecting = true;
    this._buffer = Buffer.alloc(0);
    this._protocol = 1;

    return new Promise((resolve, reject) => {
      const port = parseInt(this.url.port, 10) || (this._tlsEnabled ? 443 : 4000);
      const connectTimeout = setTimeout(() => {
        this._connecting = false;
        if (this.socket) {
          this.socket.destroy();
          this.socket = null;
        }
        reject(new ConnectionTimeoutError(this.url.hostname, port));
      }, this.options.connectTimeout);

      try {
        this.socket = createClientTransport(this.url, this.options);
      } catch (err) {
        this._connecting = false;
        clearTimeout(connectTimeout);
        reject(err);
        return;
      }

      const socket = this.socket;
      socket.on('data', (d) => this._handleData(d));
      socket.once(this._tlsEnabled ? 'secureConnect' : 'connect', () => {
        clearTimeout(connectTimeout);
        this._doHandshake().then((ackData) => {
          if (socket.destroyed) throw new Error('Connection closed during handshake');
          this._connected = true;
          this._connecting = false;
          this._reconnectAttempts = 0;
          this._serverClosing = false;
          this._startPingInterval();
          this._emit('connected', ackData);
          resolve(ackData);
        }).catch((err) => {
          this._connecting = false;
          this._connected = false;
          socket.destroy();
          reject(err);
        });
      });
      this.socket.once('error', (err) => {
        clearTimeout(connectTimeout);
        this._connecting = false;
        this._connected = false;
        if (err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
          reject(new TLSCertInvalidError(`TLS certificate verification failed: ${err.message}`));
        } else if (err.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
          reject(new TLSCertInvalidError(`TLS certificate hostname mismatch`));
        } else {
          reject(err);
        }
      });
      socket.on('close', () => {
        clearTimeout(connectTimeout);
        this._onDisconnect();
        reject(new Error('Connection closed'));
      });
    });
  }

  async _doHandshake() {
    return new Promise((resolve, reject) => {
      const id = this._nextId();
      const capabilities = ['streaming', 'pubsub', 'priority', 'routing-key'];
      if (this._tlsEnabled) capabilities.push('tls');
      if (this.options.compression?.enabled) capabilities.push('compression');

      const clientAlgorithm = this.options.compression?.enabled
        ? (this.options.compression.algorithm || 'zlib')
        : 'none';

      const requestedVersion = this.options.protocolVersion === 1 ? 'AL/1.1' : 'AL/2';

      const payload = Serializer.encode({
        version: requestedVersion,
        auth: this.options.auth || null,
        capabilities,
        compression: clientAlgorithm,
      });
      const frame = Frame.encode(HELLO, 0, id, payload);

      const timeout = setTimeout(() => {
        this.pending.reject(id, new Error('Handshake timed out'));
        reject(new Error('Handshake timed out'));
      }, 5000);

      this.pending.add(id, (data) => {
        clearTimeout(timeout);
        this.sessionId = data.session_id;
        const negotiated = data.compression || 'none';
        this._compression.enabled = negotiated !== 'none';
        this._compression.algorithm = negotiated;
        this._compression.level = this.options.compression?.level ?? 6;
        this._compression.threshold = this.options.compression?.threshold ?? 1024;
        resolve(data);
      }, (error) => {
        clearTimeout(timeout);
        reject(error);
      }, 0);

      if (this.socket && !this.socket.destroyed) {
        this.socket.write(frame);
      } else {
        clearTimeout(timeout);
        reject(new Error('Socket closed before handshake'));
      }
    });
  }

  _prepareOutgoingPayload(rawPayload) {
    let payload = rawPayload;
    let flags = 0;

    if (this._compression.enabled) {
      const { data, compressed } = compression.compress(
        payload,
        this._compression.algorithm,
        this._compression.level,
        this._compression.threshold
      );
      payload = data;
      flags = compression.setCompressedFlag(flags, compressed);
    }

    return { payload, flags };
  }

  async request(route, body = {}, options = {}) {
    const exec = () => this._sendRequestOnce(route, body, options);

    const runWithBreaker = () => (
      this._circuitBreaker
        ? this._circuitBreaker.execute(exec)
        : exec()
    );

    const retryConfig = options.retry || this.options.retry;
    if (retryConfig && (retryConfig.attempts ?? 1) > 1) {
      return withRetry(runWithBreaker, {
        ...retryConfig,
        signal: options.signal,
      });
    }

    return runWithBreaker();
  }

  _sendRequestOnce(route, body = {}, options = {}) {
    if (!this._connected) return Promise.reject(new Error('Not connected'));
    if (!this.socket || this.socket.destroyed) return Promise.reject(new Error('Socket destroyed'));
    if (options.signal?.aborted) {
      const err = new Error('Request aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      return Promise.reject(err);
    }

    const id = this._nextId();
    const requestEnvelope = options.headers
      ? { route, body, headers: options.headers }
      : { route, body };
    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode(requestEnvelope));

    const frameType = options.routeRequest ? ROUTE_REQUEST : REQUEST;
    const frameOpts = {};
    if (this._protocol === 2) {
      if (options.priority !== undefined) frameOpts.priority = options.priority;
      if (options.routingKey !== undefined) frameOpts.routingKey = options.routingKey;
    }

    const frame = this._encode(frameType, flags, id, payload, frameOpts);
    const timeoutMs = options.timeout !== undefined ? options.timeout : this.options.timeout;

    return new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanupAbort = () => {
        if (options.signal && onAbort) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      this.pending.add(
        id,
        (data) => {
          cleanupAbort();
          resolve(data);
        },
        (err) => {
          cleanupAbort();
          reject(err);
        },
        timeoutMs
      );

      if (options.signal) {
        onAbort = () => {
          const abortErr = new Error('Request aborted');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          this.pending.reject(id, abortErr);
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.socket.write(frame);
    });
  }

  stream(route, body = {}, options = {}) {
    if (!this._connected) throw new Error('Not connected');
    if (!this.socket || this.socket.destroyed) throw new Error('Socket destroyed');

    const id = this._nextId();
    const stream = new AfterLinkClientStream(id, (streamId) => {
      this._streams.delete(streamId);
    });
    this._streams.set(id, stream);

    const requestEnvelope = options.headers
      ? { route, body, headers: options.headers }
      : { route, body };
    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode(requestEnvelope));
    const frameType = options.routeRequest ? ROUTE_REQUEST : REQUEST;
    const frameOpts = {};
    if (this._protocol === 2) {
      if (options.priority !== undefined) frameOpts.priority = options.priority;
      if (options.routingKey !== undefined) frameOpts.routingKey = options.routingKey;
    }

    if (options.signal) {
      if (options.signal.aborted) {
        stream.cancel(new Error('Stream aborted'));
        return stream;
      }
      options.signal.addEventListener('abort', () => stream.cancel(new Error('Stream aborted')), { once: true });
    }

    this.socket.write(this._encode(frameType, flags, id, payload, frameOpts));
    return stream;
  }

  openStream(route, body = {}, options = {}) {
    if (!this._connected) throw new Error('Not connected');
    if (!this.socket || this.socket.destroyed) throw new Error('Socket destroyed');

    const id = this._nextId();
    const startEnvelope = options.headers
      ? { route, body, headers: options.headers }
      : { route, body };
    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode(startEnvelope));
    const frameOpts = this._protocol === 2
      ? { priority: options.priority, routingKey: options.routingKey }
      : {};
    this.socket.write(this._encode(STREAM_START, flags, id, payload, frameOpts));

    const timeoutMs = options.timeout !== undefined ? options.timeout : this.options.timeout;
    const responsePromise = new Promise((resolve, reject) => {
      this.pending.add(id, resolve, reject, timeoutMs);
    });

    let seq = 0;
    let ended = false;
    return {
      write: (chunk) => {
        if (ended) throw new Error('Stream already ended');
        seq++;
        const chunkData = this._prepareOutgoingPayload(Serializer.encode({ seq, chunk }));
        this.socket.write(this._encode(STREAM_DATA, chunkData.flags, id, chunkData.payload));
      },
      end: () => {
        if (ended) return;
        ended = true;
        const endData = this._prepareOutgoingPayload(Serializer.encode({ totalChunks: seq }));
        this.socket.write(this._encode(STREAM_END, endData.flags, id, endData.payload));
      },
      waitForResponse: () => responsePromise,
    };
  }

  async subscribe(topic, handler) {
    if (!this._connected) throw new Error('Not connected');
    if (typeof handler !== 'function') throw new TypeError('Handler must be a function');

    const id = this._nextId();
    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode({ topic }));
    const frame = this._encode(SUBSCRIBE, flags, id, payload);

    if (!this._handlers.has(topic)) {
      this._handlers.set(topic, new Set());
    }
    const handlers = this._handlers.get(topic);
    const existingHandler = handlers.has(handler);
    handlers.add(handler);

    return new Promise((resolve, reject) => {
      this.pending.add(id, resolve, (error) => {
        if (!existingHandler && this._handlers.get(topic) === handlers) {
          handlers.delete(handler);
          if (handlers.size === 0) this._handlers.delete(topic);
        }
        reject(error);
      });
      this.socket.write(frame);
    });
  }

  unsubscribe(topic) {
    if (!this._connected) throw new Error('Not connected');

    this._handlers.delete(topic);

    const id = this._nextId();
    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode({ topic }));
    const frame = this._encode(UNSUBSCRIBE, flags, id, payload);
    this.socket.write(frame);
  }

  publish(topic, data) {
    if (!this._connected) throw new Error('Not connected');

    const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode({ topic, data }));
    const frame = this._encode(PUBLISH, flags, 0, payload);
    this.socket.write(frame);
  }

  async disconnect() {
    this._clearReconnect();

    if (!this._connected && !this._connecting) return;

    this._stopPingInterval();
    this.pending.clear(new Error('Client disconnected'));
    for (const stream of this._streams.values()) {
      stream._onError(new Error('Client disconnected'));
    }
    this._streams.clear();

    return new Promise((resolve) => {
      if (!this.socket || this.socket.destroyed) {
        this._cleanup();
        return resolve();
      }

      const id = this._nextId();
      const frame = this._encode(CLOSE, 0, id, Buffer.alloc(0));

      let resolved = false;
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.socket.destroy();
          this._cleanup();
          resolve();
        }
      }, 2000);

      this.socket.once('close', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          this._cleanup();
          resolve();
        }
      });

      try {
        this.socket.write(frame);
      } catch {
        this.socket.destroy();
      }
    });
  }

  _handleData(data) {
    this._buffer = Buffer.concat([this._buffer, data]);

    while (this._buffer.length > 0) {
      const frame = Frame.decodeAuto(this._buffer);
      if (!frame) break;

      this._buffer = this._buffer.slice(frame.totalSize);
      this._handleFrame(frame);
    }
  }

  _handleFrame(frame) {
    const { type, messageId, payload, flags } = frame;

    let decodedPayload = payload;
    if (compression.isCompressed(flags)) {
      try {
        decodedPayload = compression.decompress(
          payload,
          true,
          this._compression.algorithm
        );
      } catch (err) {
        const decErr = new DecompressionFailedError(`Failed to decompress: ${err.message}`);
        if (this._streams.has(messageId)) {
          const stream = this._streams.get(messageId);
          this._streams.delete(messageId);
          stream._onError(decErr);
        } else {
          this.pending.reject(messageId, decErr);
        }
        return;
      }
    }

    switch (type) {
      case RESPONSE: {
        try {
          const data = Serializer.decode(decodedPayload);
          const body = data.body !== undefined ? data.body : data;
          if (this._streams.has(messageId)) {
            const stream = this._streams.get(messageId);
            this._streams.delete(messageId);
            stream._onStart({ singleResponse: true });
            stream._onData(body, { seq: 1, chunk: body });
            stream._onEnd({ totalChunks: 1, summary: null });
          } else {
            this.pending.resolve(messageId, body);
          }
        } catch (err) {
          this.pending.reject(messageId, new Error(`Failed to decode response: ${err.message}`));
        }
        break;
      }
      case STREAM_START: {
        const stream = this._streams.get(messageId);
        if (stream) {
          try {
            const meta = Serializer.decode(decodedPayload);
            stream._onStart(meta);
          } catch (err) {
            this._streams.delete(messageId);
            stream._onError(err);
          }
        }
        break;
      }
      case STREAM_DATA: {
        const stream = this._streams.get(messageId);
        if (stream) {
          try {
            const data = Serializer.decode(decodedPayload);
            stream._onData(data.chunk !== undefined ? data.chunk : data, data);
          } catch (err) {
            this._streams.delete(messageId);
            stream._onError(err);
          }
        }
        break;
      }
      case STREAM_END: {
        const stream = this._streams.get(messageId);
        if (stream) {
          this._streams.delete(messageId);
          try {
            const summary = decodedPayload.length > 0 ? Serializer.decode(decodedPayload) : null;
            stream._onEnd(summary);
          } catch {
            stream._onEnd(null);
          }
        }
        break;
      }
      case PRIORITY_ACK: {
        try {
          const ack = Serializer.decode(decodedPayload);
          this._emit('priority-ack', ack);
        } catch {
          // Ignore malformed ack
        }
        break;
      }
      case HELLO_ACK: {
        try {
          const data = Serializer.decode(decodedPayload);
          this._protocol = this._resolveProtocol(data, frame);
          this.pending.resolve(messageId, data);
        } catch (err) {
          this.pending.reject(messageId, new Error(`Failed to decode handshake: ${err.message}`));
        }
        break;
      }
      case ERROR: {
        const err = fromFramePayload(decodedPayload, messageId);
        if (this._streams.has(messageId)) {
          const stream = this._streams.get(messageId);
          this._streams.delete(messageId);
          stream._onError(err);
        } else {
          this.pending.reject(messageId, err);
        }
        break;
      }
      case PUBLISH: {
        try {
          const { topic, data } = Serializer.decode(decodedPayload);
          const handlers = this._handlers.get(topic);
          if (handlers) {
            for (const handler of handlers) {
              try {
                handler(data);
              } catch (err) {
                console.error(`[AfterLink] Handler error for topic '${topic}':`, err.message);
              }
            }
          }
          this._emit('message', { topic, data });
        } catch {
          // Ignore malformed publish frames
        }
        break;
      }
      case PING: {
        if (this.socket && !this.socket.destroyed) {
          const pongFrame = this._encode(PONG, 0, 0, Buffer.alloc(0));
          this.socket.write(pongFrame);
        }
        break;
      }
      case PONG:
        break;
      case CLOSE: {
        if (this.socket && !this.socket.destroyed) {
          const ackFrame = this._encode(CLOSE_ACK, 0, messageId, Buffer.alloc(0));
          this.socket.write(ackFrame);
          this.socket.end();
        }
        break;
      }
      case SERVER_CLOSING: {
        try {
          const data = Serializer.decode(decodedPayload);
          this._emit('server-closing', data);
          this._serverClosing = true;
        } catch {
          // Ignore malformed frames
        }
        break;
      }
    }
  }

  _startPingInterval() {
    this._stopPingInterval();
    this._pingTimer = setInterval(() => {
      if (this._connected && this.socket && !this.socket.destroyed) {
        try {
          const frame = this._encode(PING, 0, 0, Buffer.alloc(0));
          this.socket.write(frame);
        } catch {
          // Socket may have closed between checks
        }
      }
    }, this.options.pingInterval);
    if (this._pingTimer.unref) this._pingTimer.unref();
  }

  _stopPingInterval() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _onDisconnect() {
    const wasGraceful = this._serverClosing;
    this._connected = false;
    this._connecting = false;
    this._stopPingInterval();
    this.pending.clear(new Error('Connection closed'));
    for (const stream of this._streams.values()) {
      stream._onError(new Error('Connection closed'));
    }
    this._streams.clear();
    this._emit('disconnected', { graceful: wasGraceful });

    if (this.options.autoReconnect && this._reconnectAttempts < this.options.maxReconnectAttempts) {
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    this._clearReconnect();

    this._reconnectAttempts++;
    const delay = Math.min(
      this.options.reconnectDelay * Math.pow(2, this._reconnectAttempts - 1),
      this.options.reconnectMaxDelay
    );
    const jitter = Math.random() * delay * 0.3;

    this._emit('reconnecting', { attempt: this._reconnectAttempts, delay: delay + jitter });

    this._reconnectTimer = setTimeout(async () => {
      try {
        await this.connect();
        if (this.options.autoResubscribe && this._handlers.size > 0) {
          for (const topic of this._handlers.keys()) {
            const id = this._nextId();
            const { payload, flags } = this._prepareOutgoingPayload(Serializer.encode({ topic }));
            this.socket.write(this._encode(SUBSCRIBE, flags, id, payload));
          }
        }
        this._emit('reconnected');
      } catch {
        this._scheduleReconnect();
      }
    }, delay + jitter);
  }

  _clearReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _cleanup() {
    this._connected = false;
    this._connecting = false;
    this._stopPingInterval();
    this._clearReconnect();
    this.pending.clear(new Error('Client cleaned up'));
    this._streams.clear();
    this.socket = null;
    this._buffer = Buffer.alloc(0);
  }

  on(event, listener) {
    if (!this._eventListeners.has(event)) {
      this._eventListeners.set(event, new Set());
    }
    this._eventListeners.get(event).add(listener);
    return this;
  }

  off(event, listener) {
    const listeners = this._eventListeners.get(event);
    if (listeners) {
      listeners.delete(listener);
    }
    return this;
  }

  _emit(event, data) {
    const listeners = this._eventListeners.get(event);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(data);
        } catch (err) {
          console.error(`[AfterLink] Event listener error for '${event}':`, err.message);
        }
      }
    }
  }

  isConnected() {
    return this._connected;
  }

  getInflightCount() {
    return this.pending.size() + this._streams.size;
  }

  getSessionId() {
    return this.sessionId;
  }

  getProtocolVersion() {
    return this._protocol;
  }

  getCircuitBreakerState() {
    return this._circuitBreaker ? this._circuitBreaker.getState() : null;
  }

  isTLS() {
    return this._tlsEnabled;
  }
}

module.exports = Client;
module.exports.AfterLinkClientStream = AfterLinkClientStream;
