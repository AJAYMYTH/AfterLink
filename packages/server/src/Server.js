const http = require('http');
const { version } = require('../package.json');
const { createServerTransport, isTLSSocket, getTLSInfo } = require('./transport/tls');
const { TokenBucket, createRateLimitMiddleware } = require('./middleware/rate-limit');
const { GracefulShutdown } = require('./shutdown/graceful');
const { handleHealthRequest } = require('./health/handler');
const MetricsRegistry = require('./metrics/prometheus');
const { TracingManager } = require('./tracing/otel');
const { createTracingMiddleware } = require('./tracing/middleware');
const { createLogger } = require('./logging/logger');
const {
  errors: {
    TLSCertInvalidError,
  },
} = require('@ajaymyth/core');

const Connection = require('./Connection');
const Router = require('./Router');
const { validatePrivateDeployment } = require('./private-deployment');

class Server {
  constructor(config = {}) {
    this._privateDeployment = config.privateDeployment !== undefined;
    this.config = {
      port: 4000,
      host: this._privateDeployment ? '127.0.0.1' : '0.0.0.0',
      maxConnections: this._privateDeployment ? 128 : 10000,
      requestTimeout: this._privateDeployment ? 5000 : 0,
      compression: {
        enabled: false,
        algorithm: 'zlib',
        threshold: 1024,
        level: 6,
      },
      rateLimit: {
        enabled: this._privateDeployment,
        requestsPerSecond: 100,
        burstSize: 200,
        closeAfterViolations: null,
        errorMessage: 'Rate limit exceeded. Please slow down.',
        onLimited: null,
      },
      shutdown: {
        drainTimeout: 5000,
        reason: 'planned_restart',
        notifyClients: true,
      },
      health: {
        enabled: !this._privateDeployment,
        path: '/__health',
        include: {
          connections: true,
          memory: true,
          uptime: true,
          routes: true,
          rateLimit: true,
        },
      },
      browser: {
        enabled: false,
        port: 4001,
        path: '/ws',
        cors: {
          origins: [],
        },
      },
      metrics: {
        enabled: false,
        port: null,
        path: '/metrics',
        token: null,
        labels: {},
      },
      tracing: {
        enabled: false,
        serviceName: 'afterlink-server',
        serviceVersion: version,
        sampleRate: 1.0,
        exporter: { type: 'console', endpoint: '' },
      },
      ...config,
    };

    if (config.compression) {
      this.config.compression = { ...this.config.compression, ...config.compression };
    }
    if (config.rateLimit) {
      this.config.rateLimit = {
        enabled: this._privateDeployment,
        requestsPerSecond: 100,
        burstSize: 200,
        ...config.rateLimit,
      };
    }
    if (config.shutdown) {
      this.config.shutdown = { ...this.config.shutdown, ...config.shutdown };
    }
    if (config.health) {
      this.config.health = { enabled: !this._privateDeployment, ...config.health };
      if (config.health.include) {
        this.config.health.include = { ...this.config.health.include, ...config.health.include };
      }
    }
    if (config.browser) {
      this.config.browser = { ...this.config.browser, ...config.browser };
      if (config.browser.cors) {
        this.config.browser.cors = { ...this.config.browser.cors, ...config.browser.cors };
      }
    }
    if (config.metrics) {
      this.config.metrics = { ...this.config.metrics, ...config.metrics };
    }
    if (config.tracing) {
      this.config.tracing = { ...this.config.tracing, ...config.tracing };
      if (config.tracing.exporter) {
        this.config.tracing.exporter = { ...this.config.tracing.exporter, ...config.tracing.exporter };
      }
    }

    this.logger = createLogger(config.logger !== undefined ? config.logger : { service: 'afterlink' });
    this.metrics = this.config.metrics.enabled ? new MetricsRegistry(this.config.metrics.labels) : null;
    this.tracing = this.config.tracing.enabled ? new TracingManager(this.config.tracing) : null;

    this.router = new Router({
      logger: this.logger,
      metrics: this.metrics,
      tracing: this.tracing,
      defaultTimeout: this.config.requestTimeout,
      protectedTopics: this._privateDeployment ? validatePrivateDeployment(this.config) : null,
    });

    this.connections = new Set();
    this.transport = null;
    this._listening = false;
    this._tlsEnabled = !!config.tls?.enabled;
    this._shutdown = null;
    this._eventListeners = new Map();
    this._state = 'initialized';
    this._startTime = null;
    this._totalRequests = 0;
    this._totalErrors = 0;
    this._latencySum = 0;
    this._healthServer = null;
    this._wsServer = null;
    this._builtInMiddlewareAttached = false;

    this._shutdown = new GracefulShutdown(this, this.config.shutdown);
    this._routeStats = new Map();
  }

  on(routeOrEvent, handlerOrListener, schema = null, options = {}) {
    if (typeof routeOrEvent === 'string' && typeof handlerOrListener === 'function' && !this._eventListeners.has(routeOrEvent)) {
      const lifecycleEvents = new Set(['listening', 'connection', 'closing', 'drained', 'closed', 'error']);
      if (!lifecycleEvents.has(routeOrEvent)) {
        this.router.register(routeOrEvent, handlerOrListener, schema, options);
        this._routeStats.set(routeOrEvent, { totalCalls: 0, latencySum: 0, errorCount: 0 });
        return this;
      }
    }

    const event = routeOrEvent;
    const listener = handlerOrListener;
    if (!this._eventListeners.has(event)) {
      this._eventListeners.set(event, new Set());
    }
    this._eventListeners.get(event).add(listener);
    return this;
  }

  onStream(route, handler, schema = null, options = {}) {
    const mergedOptions = typeof schema === 'object' && schema && typeof schema.parse !== 'function' && typeof schema.safeParse !== 'function'
      ? { ...schema, streaming: true }
      : { ...options, streaming: true };
    const resolvedSchema = typeof schema?.parse === 'function' || typeof schema?.safeParse === 'function' || typeof schema === 'function'
      ? schema
      : null;
    this.router.register(route, handler, resolvedSchema, mergedOptions);
    this._routeStats.set(route, { totalCalls: 0, latencySum: 0, errorCount: 0 });
    return this;
  }

  use(middleware) {
    this.router.addMiddleware(middleware);
    return this;
  }

  publish(topic, data) {
    this.router.publish(topic, data);
    return this;
  }

  getRoutes() {
    return this.router.getRouteDefinitions();
  }

  getMetricsText() {
    return this.metrics ? this.metrics.getMetricsText() : '';
  }

  listen(port = this.config.port) {
    return new Promise((resolve, reject) => {
      if (this._listening) {
        return reject(new Error('Server is already listening'));
      }

      try {
        if (this._privateDeployment) validatePrivateDeployment(this.config);
        this.transport = createServerTransport(this.config, this._privateDeployment ? { handshakeTimeout: 5000 } : {});
        if (this._privateDeployment) {
          this.transport.maxConnections = this.config.maxConnections;
        }
      } catch (err) {
        return reject(err);
      }

      if (!this._builtInMiddlewareAttached) {
        this._builtInMiddlewareAttached = true;
        if (this.tracing && this.tracing.config.enabled) {
          this.router.middlewares.unshift(createTracingMiddleware(this.tracing));
        }
        if (this.config.rateLimit.enabled && !this._privateDeployment) {
          const rateLimitMiddleware = createRateLimitMiddleware(this.config.rateLimit);
          if (rateLimitMiddleware) {
            this.router.addMiddleware(rateLimitMiddleware);
          }
        }
      }

      const startTransportAndMetrics = async () => {
        if (this.metrics && this.config.metrics.port) {
          await this.metrics.startServer(
            this.config.metrics.port,
            this.config.metrics.path || '/metrics',
            this.config.metrics.token || null
          );
        }
        this._startTransport(port, resolve, reject);
      };

      const healthEnabled = this.config.health?.enabled !== false;
      const healthPort = this.config.health?.port;

      if (healthEnabled && healthPort && healthPort !== port) {
        this._startHealthServer(healthPort, () => {
          startTransportAndMetrics().catch(reject);
        });
      } else {
        startTransportAndMetrics().catch(reject);
      }

      if (this.config.browser?.enabled) {
        this._startWsBridge();
      }
    });
  }

  _startTransport(port, resolve, reject) {
    const healthEnabled = this.config.health?.enabled !== false;
    const hasSeparateHealthPort = this.config.health?.port && this.config.health.port !== port;
    const needsHttpProbe = (healthEnabled && !hasSeparateHealthPort) || (this.metrics && !this.config.metrics.port);

    this.transport.on('secureConnection', (socket) => {
      if (needsHttpProbe) {
        this._handleIncomingSocket(socket);
      } else {
        this._handleConnection(socket);
      }
    });

    this.transport.on('connection', (socket) => {
      if (this._tlsEnabled) return;
      if (needsHttpProbe) {
        this._handleIncomingSocket(socket);
      } else {
        this._handleConnection(socket);
      }
    });

    this.transport.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} is already in use`));
      } else if (err.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
        reject(new TLSCertInvalidError(`TLS certificate does not match hostname`));
      } else {
        this.logger.error(`Server error: ${err.message}`);
        this._emit('error', err);
        if (!this._listening) reject(err);
      }
    });

    this.transport.listen(port, this.config.host, () => {
      this._listening = true;
      this._state = 'running';
      this._startTime = Date.now();
      const proto = this._tlsEnabled ? 'TLS' : 'TCP';
      const boundPort = this.transport.address()?.port ?? port;
      this.logger.info(`${proto} Server listening on ${this.config.host}:${boundPort}`);
      this._emit('listening');
      resolve(this);
    });
  }

  _handleIncomingSocket(socket) {
    const onPreError = (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE' || err.code === 'ECONNABORTED') return;
      this.logger.error(`Socket error: ${err.message}`);
    };
    socket.on('error', onPreError);

    socket.once('data', (firstChunk) => {
      const isHTTP = firstChunk.length >= 4 && firstChunk.slice(0, 4).toString('ascii') === 'GET ';

      if (isHTTP) {
        const str = firstChunk.toString('ascii', 0, Math.min(firstChunk.length, 512));
        const healthPath = this.config.health?.path || '/__health';
        const metricsPath = this.config.metrics?.path || '/metrics';

        if (this.config.health?.enabled !== false && str.includes(healthPath)) {
          return this._handleHealthSocket(socket, firstChunk);
        }
        if (this.metrics && str.includes(metricsPath)) {
          return this._handleMetricsSocket(socket, firstChunk);
        }
      }

      socket.off('error', onPreError);
      this._handleConnection(socket, firstChunk);
    });
  }

  _handleHealthSocket(socket, firstChunk) {
    socket.setKeepAlive(true, 60000);
    handleHealthRequest(socket, firstChunk, this, this.config.health, this._state);
  }

  _handleMetricsSocket(socket, firstChunk) {
    const token = this.config.metrics?.token;
    if (token) {
      const str = firstChunk.toString('ascii', 0, Math.min(firstChunk.length, 2048));
      const match = str.match(/authorization:\s*Bearer\s+(\S+)/i);
      if (!match || match[1] !== token) {
        const body = 'Unauthorized';
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
        );
        socket.end();
        return;
      }
    }

    const body = this.metrics.getMetricsText();
    const bodyBuf = Buffer.from(body, 'utf8');
    const head =
      `HTTP/1.1 200 OK\r\n` +
      `Content-Type: text/plain; version=0.0.4; charset=utf-8\r\n` +
      `Content-Length: ${bodyBuf.length}\r\n` +
      `Cache-Control: no-cache\r\n` +
      `Connection: close\r\n\r\n`;
    socket.write(Buffer.concat([Buffer.from(head, 'ascii'), bodyBuf]));
    socket.end();
  }

  _handleConnection(socket, firstChunk = null) {
    if (this.connections.size >= this.config.maxConnections) {
      if (this.metrics) {
        this.metrics.recordRefusedConnection('max_connections');
      }
      socket.destroy();
      return;
    }

    socket.setKeepAlive(true, 60000);
    socket.setNoDelay(true);

    const conn = new Connection(socket, this.router, {
      auth: this.config.auth,
      privateDeployment: this._privateDeployment,
      compression: this.config.compression,
      rateLimit: this.config.rateLimit,
      logger: this.logger,
    });

    if (firstChunk) {
      conn.accumulator.push(firstChunk);
    }

    if (this.config.rateLimit.enabled) {
      const { requestsPerSecond, burstSize } = this.config.rateLimit;
      conn._rateBucket = new TokenBucket(burstSize, requestsPerSecond / 1000);
    }

    const transportName = isTLSSocket(socket) ? 'tls' : 'tcp';
    if (isTLSSocket(socket)) {
      conn.tlsInfo = getTLSInfo(socket);
    }

    this.connections.add(conn);
    if (this.metrics) {
      this.metrics.recordConnection(transportName, 1);
    }

    this._emit('connection', {
      remoteAddress: socket.remoteAddress || 'unknown',
      remotePort: socket.remotePort || 0,
      transport: transportName,
      sessionId: conn.getId(),
    });

    socket.on('close', () => {
      this.connections.delete(conn);
      if (this.metrics) {
        this.metrics.recordConnection(transportName, -1);
      }
    });

    conn._onRequestComplete = (route, latencyMs, isError, errorCode = '') => {
      this._recordRequestMetrics(route, latencyMs, isError, errorCode);
    };
  }

  _recordRequestMetrics(route, latencyMs, isError, errorCode = '') {
    this._totalRequests++;
    this._latencySum += latencyMs;
    if (isError) this._totalErrors++;

    const stats = this._routeStats.get(route);
    if (stats) {
      stats.totalCalls++;
      stats.latencySum += latencyMs;
      if (isError) stats.errorCount++;
    }

    if (this.metrics) {
      this.metrics.recordRequest(
        route || 'unknown',
        latencyMs / 1000,
        isError ? 'error' : 'success',
        errorCode
      );
    }
  }

  _startHealthServer(port, callback) {
    this._healthServer = http.createServer((req, res) => {
      const path = req.url.split('?')[0];
      const metricsPath = this.config.metrics?.path || '/metrics';

      if (this.metrics && !this.config.metrics.port && path === metricsPath) {
        const metricsToken = this.config.metrics.token;
        if (metricsToken) {
          const authHeader = req.headers['authorization'] || '';
          if (!authHeader.startsWith('Bearer ') || authHeader.slice(7) !== metricsToken) {
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('Unauthorized');
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(this.metrics.getMetricsText());
        return;
      }

      const healthConfig = this.config.health;

      if (healthConfig.token) {
        const authHeader = req.headers['authorization'] || '';
        if (!authHeader.startsWith('Bearer ') || authHeader.slice(7) !== healthConfig.token) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing authentication token' }));
          return;
        }
      }

      const stats = this.getStats();
      const { computeHealthStatus, buildHealthResponse } = require('./health/status');

      const healthInfo = computeHealthStatus(stats, this._state, {
        errorRateThreshold: 0.05,
        connectionUtilizationThreshold: 0.9,
        maxConnections: this.config.maxConnections,
      });

      let body;
      switch (path) {
        case '/__health/live': {
          const alive = this._state === 'running';
          res.writeHead(alive ? 200 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ alive }));
          return;
        }
        case '/__health/ready': {
          const ready = this._state === 'running';
          if (!ready) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'unhealthy', reason: 'Server is shutting down', ready: false }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ready: true }));
          }
          return;
        }
        case '/__health/stats': {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
          res.end(JSON.stringify(stats));
          return;
        }
        case '/__health':
        default: {
          body = buildHealthResponse(stats, healthInfo, healthConfig.include);
          res.writeHead(healthInfo.httpStatus, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache',
          });
          res.end(JSON.stringify(body));
          return;
        }
      }
    });

    this._healthServer.listen(port, this.config.host, () => {
      this.logger.info(`Health endpoint listening on ${this.config.host}:${port}`);
      callback();
    });

    this._healthServer.on('error', (err) => {
      this.logger.error(`Health server error: ${err.message}`);
    });
  }

  _startWsBridge() {
    try {
      const { createWsBridge } = require('./browser/ws-bridge');
      this._wsServer = createWsBridge(this, this.config.browser);
    } catch (err) {
      this.logger.error(`Failed to start WebSocket bridge: ${err.message}`);
    }
  }

  getStats() {
    const uptime = this._startTime ? (Date.now() - this._startTime) / 1000 : 0;
    const requestsPerSec = uptime > 0 ? this._totalRequests / uptime : 0;
    const avgLatencyMs = this._totalRequests > 0 ? this._latencySum / this._totalRequests : 0;
    const errorRate = this._totalRequests > 0 ? this._totalErrors / this._totalRequests : 0;

    const routes = [];
    for (const [name, stats] of this._routeStats) {
      routes.push({
        name,
        totalCalls: stats.totalCalls,
        avgLatencyMs: stats.totalCalls > 0 ? parseFloat((stats.latencySum / stats.totalCalls).toFixed(2)) : 0,
        errorRate: stats.totalCalls > 0 ? parseFloat((stats.errorCount / stats.totalCalls).toFixed(4)) : 0,
      });
    }

    return {
      uptime: parseFloat(uptime.toFixed(2)),
      connections: this.connections.size,
      maxConnections: this.config.maxConnections,
      totalRequests: this._totalRequests,
      requestsPerSec: parseFloat(requestsPerSec.toFixed(2)),
      avgLatencyMs: parseFloat(avgLatencyMs.toFixed(2)),
      errorRate: parseFloat(errorRate.toFixed(4)),
      routes,
      rateLimit: this.config.rateLimit.enabled
        ? {
            enabled: true,
            requestsPerSecond: this.config.rateLimit.requestsPerSecond,
            burstSize: this.config.rateLimit.burstSize,
          }
        : { enabled: false },
    };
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
          this.logger.error(`Event listener error for '${event}': ${err.message}`);
        }
      }
    }
  }

  async close(options = {}) {
    this._state = 'closing';

    return new Promise((resolve) => {
      if (!this.transport || !this._listening) {
        this._state = 'closed';
        if (this.metrics) {
          this.metrics.close().then(() => resolve());
          return;
        }
        return resolve();
      }

      this._listening = false;

      if (this._healthServer) {
        this._healthServer.close();
      }

      if (this._wsServer) {
        this._wsServer.close();
      }

      const finalizeClose = async () => {
        if (this.metrics) {
          await this.metrics.close();
        }
        this._state = 'closed';
        this._emit('closed');
        resolve();
      };

      if (options.force) {
        for (const conn of this.connections) {
          conn.destroy();
        }
        this.transport.close(() => {
          finalizeClose();
        });
        return;
      }

      this._shutdown.initiate().then(() => {
        this.transport.close(() => {
          finalizeClose();
        });
      });
    });
  }

  getConnectionCount() {
    return this.connections.size;
  }

  getRouteCount() {
    return this.router.getRouteCount();
  }

  isListening() {
    return this._listening;
  }

  isTLS() {
    return this._tlsEnabled;
  }

  getState() {
    return this._state;
  }

  handleProcessSignals() {
    process.on('SIGTERM', async () => {
      this.logger.info('SIGTERM received — shutting down gracefully');
      await this.close();
      process.exit(0);
    });

    process.on('SIGINT', async () => {
      this.logger.info('SIGINT received — shutting down gracefully');
      await this.close();
      process.exit(0);
    });

    return this;
  }
}

module.exports = Server;
