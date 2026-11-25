const http = require('http');
const { Frame, FrameTypes, Serializer } = require('@ajaymyth/core');

function createWsBridge(server, config) {
  const { port, path = '/ws', cors = { origins: [] } } = config;

  const httpServer = http.createServer((req, res) => {
    if (req.url === path) return;
    res.writeHead(404);
    res.end('Not Found');
  });

  const WebSocketServer = require('ws').WebSocketServer;
  const wss = new WebSocketServer({
    server: httpServer,
    path,
    verifyClient: (info, cb) => {
      if (cors.origins === '*') {
        return cb(true);
      }

      const origin = info.req.headers.origin;
      if (!origin) {
        if (!Array.isArray(cors.origins) || cors.origins.length === 0) {
          return cb(true);
        }
        return cb(false, 403, 'Forbidden');
      }

      if (Array.isArray(cors.origins) && cors.origins.includes(origin)) {
        return cb(true);
      }

      cb(false, 403, 'Forbidden');
    },
  });

  wss.on('connection', (ws, req) => {
    handleWsConnection(ws, req, server);
  });

  wss.on('error', (err) => {
    if (server.logger) {
      server.logger.error(`WebSocket bridge error: ${err.message}`);
    } else {
      console.error('[AfterLink] WebSocket bridge error:', err.message);
    }
  });

  httpServer.listen(port, server.config.host, () => {
    if (server.logger) {
      server.logger.info(`WebSocket bridge listening on ${server.config.host}:${port}${path}`);
    } else {
      console.log(`[AfterLink] WebSocket bridge listening on ${server.config.host}:${port}${path}`);
    }
  });

  return httpServer;
}

function handleWsConnection(ws, req, server) {
  const router = server.router;
  const sessionId = `ws_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const session = {
    id: sessionId,
    version: 'AL/1.1',
    protocol: 1,
    capabilities: ['streaming', 'pubsub'],
    connectedAt: new Date().toISOString(),
    remoteAddress: req.socket.remoteAddress || 'unknown',
    compression: 'none',
    user: null,
  };

  const wsConn = {
    session,
    _abortControllers: new Map(),
    getId: () => sessionId,
    getSession: () => session,
    getRemoteAddress: () => session.remoteAddress,
    isActive: () => ws.readyState === 1,
    send: (type, flags, msgId, payload) => {
      sendWsFrame(ws, session, type, flags, msgId, payload);
    },
    destroy: () => {
      try {
        ws.close();
      } catch {
        // Ignore close errors
      }
    },
  };

  if (server.metrics) {
    server.metrics.recordConnection('websocket', 1);
  }

  let buffer = Buffer.alloc(0);
  let handshakeComplete = false;

  ws.on('message', async (data) => {
    if (!Buffer.isBuffer(data)) {
      data = Buffer.from(data);
    }

    if (!handshakeComplete) {
      buffer = Buffer.concat([buffer, data]);

      const helloFrame = Frame.decodeAuto(buffer);
      if (!helloFrame) {
        return;
      }

      if (helloFrame.type !== FrameTypes.HELLO) {
        ws.close(1008, 'Send HELLO frame first');
        return;
      }

      const remaining = buffer.slice(helloFrame.totalSize);

      try {
        await handleWsHandshake(helloFrame, ws, session, server.config.auth);
      } catch (err) {
        ws.close(1008, err.message);
        return;
      }

      handshakeComplete = true;
      buffer = remaining;
    } else {
      buffer = Buffer.concat([buffer, data]);
    }

    while (buffer.length >= 10) {
      const frame = Frame.decode(buffer, session.protocol === 2 ? 2 : 1);
      if (!frame) break;

      buffer = buffer.slice(frame.totalSize);
      handleWsFrame(frame, ws, session, wsConn, router, server);
    }
  });

  ws.on('close', () => {
    for (const controller of wsConn._abortControllers.values()) {
      controller.abort(new Error('WebSocket disconnected'));
    }
    wsConn._abortControllers.clear();
    router.onDisconnect(wsConn);
    if (server.metrics) {
      server.metrics.recordConnection('websocket', -1);
    }
  });

  ws.on('error', (err) => {
    if (err.code !== 'ECONNRESET') {
      if (server.logger) {
        server.logger.error(`WS ${sessionId} error: ${err.message}`, { sessionId });
      } else {
        console.error(`[AfterLink] WS ${sessionId} error:`, err.message);
      }
    }
  });
}

async function handleWsHandshake(frame, ws, session, authConfig) {
  const helloData = Serializer.decode(frame.payload);
  session.version = helloData.version || 'AL/1.1';
  session.protocol = String(session.version).startsWith('AL/2') ? 2 : 1;
  session.capabilities = helloData.capabilities || [];

  if (authConfig?.type === 'jwt' && authConfig.secret && helloData.auth) {
    const { jwtVerify } = await import('jose');
    const { payload } = await jwtVerify(
      helloData.auth,
      new TextEncoder().encode(authConfig.secret)
    );
    session.user = payload;
  }

  const ackPayload = Serializer.encode({
    session_id: session.id,
    server_version: session.protocol === 2 ? 'AL/2' : 'AL/1.1',
    accepted_protocol: session.protocol === 2 ? 'v2' : 'v1',
    capabilities: ['streaming', 'pubsub', 'compression', 'priority', 'routing-key'],
    compression: 'none',
  });

  sendWsFrame(ws, session, FrameTypes.HELLO_ACK, 0, frame.messageId, ackPayload);
}

function sendWsFrame(ws, session, type, flags, messageId, payload) {
  if (ws.readyState !== 1) return;
  const version = session && session.protocol === 2 ? 2 : 1;
  ws.send(Frame.encode(type, flags, messageId, payload, { version }), { binary: true });
}

function handleWsFrame(frame, ws, session, wsConn, router, server) {
  if (frame.type === FrameTypes.REQUEST || frame.type === FrameTypes.ROUTE_REQUEST) {
    handleWsRequest(frame, ws, session, wsConn, router, server);
  } else if (frame.type === FrameTypes.SUBSCRIBE) {
    handleWsSubscribe(frame, ws, session, wsConn, router);
  } else if (frame.type === FrameTypes.UNSUBSCRIBE) {
    handleWsUnsubscribe(frame, ws, session, wsConn, router);
  } else if (frame.type === FrameTypes.PUBLISH) {
    handleWsPublish(frame, router);
  } else if (frame.type === FrameTypes.PING) {
    sendWsFrame(ws, session, FrameTypes.PONG, 0, 0, Buffer.alloc(0));
  } else {
    const errorPayload = Serializer.encode({
      code: 'UNKNOWN_FRAME_TYPE',
      message: `Frame type 0x${frame.type.toString(16)} not supported over WebSocket`,
    });
    sendWsFrame(ws, session, FrameTypes.ERROR, 0, frame.messageId, errorPayload);
  }
}

function handleWsRequest(frame, ws, session, wsConn, router, server) {
  let route, body, headers;
  try {
    const decoded = Serializer.decode(frame.payload);
    route = decoded.route;
    body = decoded.body !== undefined ? decoded.body : {};
    headers = decoded.headers || {};
  } catch {
    const errorPayload = Serializer.encode({ code: 'MALFORMED_PAYLOAD', message: 'Invalid request payload' });
    sendWsFrame(ws, session, FrameTypes.ERROR, 0, frame.messageId, errorPayload);
    return;
  }

  router.executeRequest({
    route,
    body,
    headers,
    frame,
    session,
    connection: wsConn,
    sendFrame: (type, flags, msgId, payload) => sendWsFrame(ws, session, type, flags, msgId, payload),
    sendError: (code, message, msgId, details) => {
      const errorPayload = Serializer.encode({ code, message, ...(details ? { details } : {}) });
      sendWsFrame(ws, session, FrameTypes.ERROR, 0, msgId, errorPayload);
    },
    destroyConnection: () => wsConn.destroy(),
    onComplete: (r, latencyMs, isError, errorCode) => {
      if (server && server._recordRequestMetrics) {
        server._recordRequestMetrics(r, latencyMs, isError, errorCode);
      }
    },
  }).catch((err) => {
    const errorPayload = Serializer.encode({ code: 'INTERNAL_SERVER_ERROR', message: err.message });
    sendWsFrame(ws, session, FrameTypes.ERROR, 0, frame.messageId, errorPayload);
  });
}

function handleWsSubscribe(frame, ws, session, wsConn, router) {
  let topic;
  try {
    topic = Serializer.decode(frame.payload).topic;
  } catch {
    const errorPayload = Serializer.encode({ code: 'MALFORMED_PAYLOAD', message: 'Invalid subscribe payload' });
    sendWsFrame(ws, session, FrameTypes.ERROR, 0, frame.messageId, errorPayload);
    return;
  }

  if (!topic || typeof topic !== 'string') {
    const errorPayload = Serializer.encode({ code: 'VALIDATION_ERROR', message: 'Topic must be a non-empty string' });
    sendWsFrame(ws, session, FrameTypes.ERROR, 0, frame.messageId, errorPayload);
    return;
  }

  router.pubSubBroker.subscribe(topic, wsConn);
  router._syncPubSubMetrics();
  const ackPayload = Serializer.encode({ topic, sub_id: `s_${Date.now()}` });
  sendWsFrame(ws, session, FrameTypes.RESPONSE, 0, frame.messageId, ackPayload);
}

function handleWsUnsubscribe(frame, ws, session, wsConn, router) {
  let topic;
  try {
    topic = Serializer.decode(frame.payload).topic;
  } catch {
    return;
  }

  router.pubSubBroker.unsubscribe(topic, wsConn);
  router._syncPubSubMetrics();
  const ackPayload = Serializer.encode({ topic });
  sendWsFrame(ws, session, FrameTypes.RESPONSE, 0, frame.messageId, ackPayload);
}

function handleWsPublish(frame, router) {
  let topic, data;
  try {
    const decoded = Serializer.decode(frame.payload);
    topic = decoded.topic;
    data = decoded.data;
  } catch {
    return;
  }

  router.pubSubBroker.publish(topic, data);
  if (router.metrics && topic) {
    router.metrics.recordPubSubMessage(topic);
  }
}

module.exports = { createWsBridge };
