const { Client } = require('@ajaymyth/client');
const { JSONRPC_ERRORS } = require('../McpServer');

class StdioToAfterLinkBridge {
  constructor(url, options = {}) {
    this.url = url;
    this.prefix = options.prefix || 'mcp';
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.client = options.client || new Client(url, {
      autoReconnect: true,
      ...(options.clientOptions || {}),
    });
    this._buffer = '';
    this._started = false;
  }

  async start() {
    if (this._started) return this;
    this._started = true;

    if (!this.client.isConnected()) {
      await this.client.connect();
    }

    const forwardNotif = (notification) => {
      this._write(notification);
    };

    await this.client.subscribe(`${this.prefix}/notifications`, forwardNotif);
    const sid = this.client.getSessionId();
    if (sid) {
      await this.client.subscribe(`${this.prefix}/session/${sid}/notifications`, forwardNotif);
    }

    this._onData = (chunk) => {
      this._buffer += chunk.toString('utf8');
      let nl;
      while ((nl = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, nl).trim();
        this._buffer = this._buffer.slice(nl + 1);
        if (!line) continue;
        this._forwardLine(line);
      }
    };

    this.input.on('data', this._onData);
    return this;
  }

  async _forwardLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      this._write({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSONRPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON' },
      });
      return;
    }

    try {
      const response = await this.client.request(`${this.prefix}/rpc`, parsed);
      if (response !== null && response !== undefined) {
        this._write(response);
      }
    } catch (err) {
      const isBatch = Array.isArray(parsed);
      const id = isBatch ? null : parsed?.id;
      if (id !== undefined && id !== null) {
        this._write({
          jsonrpc: '2.0',
          id,
          error: { code: JSONRPC_ERRORS.INTERNAL_ERROR, message: err.message },
        });
      }
    }
  }

  _write(obj) {
    try {
      this.output.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Ignore write failures
    }
  }

  async stop() {
    if (!this._started) return;
    this._started = false;
    if (this._onData) {
      this.input.off('data', this._onData);
    }
    if (this.client.isConnected()) {
      await this.client.disconnect();
    }
  }
}

module.exports = { StdioToAfterLinkBridge };
