const http = require('http');
const crypto = require('crypto');
const { JSONRPC_ERRORS } = require('../McpServer');

class HttpMcpTransport {
  constructor(mcpServer, options = {}) {
    this.mcpServer = mcpServer;
    this.port = options.port ?? 3333;
    this.host = options.host || '127.0.0.1';
    this.path = options.path || '/mcp';
    this.healthPath = options.healthPath || '/__health';
    this.auth = typeof options.auth === 'function' ? options.auth : null;
    this.corsOrigin = options.corsOrigin || '*';
    this.httpServer = null;
    this.sessions = new Map(); // sessionId -> { user, sseRes: Set<ServerResponse> }
    this._unsubscribeNotifications = null;
  }

  async start() {
    if (this.httpServer) return this;

    this._unsubscribeNotifications = this.mcpServer.addNotificationSink((notification, targetSessionId) => {
      if (targetSessionId) {
        const sess = this.sessions.get(targetSessionId);
        if (sess) {
          this._pushSse(sess.sseRes, notification);
        }
      } else {
        for (const sess of this.sessions.values()) {
          this._pushSse(sess.sseRes, notification);
        }
      }
    });

    this.httpServer = http.createServer((req, res) => {
      this._handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.port = this.httpServer.address().port;
        resolve();
      });
    });

    return this;
  }

  async stop() {
    if (this._unsubscribeNotifications) {
      this._unsubscribeNotifications();
      this._unsubscribeNotifications = null;
    }
    for (const sess of this.sessions.values()) {
      for (const sse of sess.sseRes) {
        try { sse.end(); } catch {}
      }
    }
    this.sessions.clear();
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(resolve));
      this.httpServer = null;
    }
  }

  _setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }

  _pushSse(sseSet, payload) {
    const serialized = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sseRes of sseSet) {
      if (!sseRes.writableEnded) {
        sseRes.write(serialized);
      }
    }
  }

  async _handleHttp(req, res) {
    this._setCors(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqPath = req.url.split('?')[0];

    if (req.method === 'GET' && reqPath === this.healthPath) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'healthy',
        name: this.mcpServer.name,
        version: this.mcpServer.version,
        tools: this.mcpServer.tools.size,
        resources: this.mcpServer.resources.size + this.mcpServer.resourceTemplates.size,
        prompts: this.mcpServer.prompts.size,
      }));
      return;
    }

    if (reqPath !== this.path) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    let user = null;
    if (this.auth) {
      try {
        user = await this.auth(req);
      } catch (err) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || 'Unauthorized' }));
        return;
      }
    }

    let sessionId = req.headers['mcp-session-id'];

    if (req.method === 'GET') {
      if (!sessionId || !this.sessions.has(sessionId)) {
        sessionId = sessionId || crypto.randomUUID();
        this.sessions.set(sessionId, { user, sseRes: new Set() });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Mcp-Session-Id': sessionId,
      });
      res.write(': connected\n\n');
      const sess = this.sessions.get(sessionId);
      sess.sseRes.add(res);
      req.on('close', () => {
        sess.sseRes.delete(res);
      });
      return;
    }

    if (req.method === 'DELETE') {
      if (sessionId && this.sessions.has(sessionId)) {
        const sess = this.sessions.get(sessionId);
        for (const sse of sess.sseRes) {
          try { sse.end(); } catch {}
        }
        this.sessions.delete(sessionId);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const bodyText = await new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });

    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSONRPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON' },
      }));
      return;
    }

    if (!sessionId) {
      sessionId = crypto.randomUUID();
    }
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, { user, sseRes: new Set() });
    } else if (user) {
      this.sessions.get(sessionId).user = user;
    }

    const sess = this.sessions.get(sessionId);
    const wantsSse = String(req.headers.accept || '').includes('text/event-stream');

    const response = await this.mcpServer.handleJsonRpc(parsed, {
      sessionId,
      session: { id: sessionId, user: sess.user || user },
    });

    if (response === null) {
      res.writeHead(202, { 'Mcp-Session-Id': sessionId });
      res.end();
      return;
    }

    if (wantsSse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Mcp-Session-Id': sessionId,
      });
      res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': sessionId,
    });
    res.end(JSON.stringify(response));
  }
}

module.exports = { HttpMcpTransport };
