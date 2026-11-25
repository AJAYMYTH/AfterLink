const { JSONRPC_ERRORS } = require('../McpServer');

class StdioMcpTransport {
  constructor(mcpServer, options = {}) {
    this.mcpServer = mcpServer;
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.sessionId = options.sessionId || `stdio_${Date.now()}`;
    this._buffer = '';
    this._started = false;
    this._unsubscribeNotifications = null;
  }

  start() {
    if (this._started) return this;
    this._started = true;

    this._unsubscribeNotifications = this.mcpServer.addNotificationSink((notification, targetSessionId) => {
      if (!targetSessionId || targetSessionId === this.sessionId) {
        this._writeMessage(notification);
      }
    });

    this._onData = (chunk) => {
      this._buffer += chunk.toString('utf8');
      let newlineIdx;
      while ((newlineIdx = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, newlineIdx).trim();
        this._buffer = this._buffer.slice(newlineIdx + 1);
        if (!line) continue;
        this._processLine(line);
      }
    };

    this.input.on('data', this._onData);
    return this;
  }

  async _processLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      this._writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSONRPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON' },
      });
      return;
    }

    const response = await this.mcpServer.handleJsonRpc(parsed, {
      sessionId: this.sessionId,
      session: { id: this.sessionId, user: null },
    });

    if (response !== null) {
      this._writeMessage(response);
    }
  }

  _writeMessage(obj) {
    try {
      this.output.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Ignore write failures after stream close
    }
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    if (this._onData) {
      this.input.off('data', this._onData);
    }
    if (this._unsubscribeNotifications) {
      this._unsubscribeNotifications();
      this._unsubscribeNotifications = null;
    }
  }
}

module.exports = { StdioMcpTransport };
