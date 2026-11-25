const Client = require('./Client');

class ClientPool {
  constructor(url, options = {}) {
    this.url = url;
    this.size = Math.max(1, options.size || 4);
    this.strategy = options.strategy || 'round-robin';
    this.clientOptions = {
      autoReconnect: true,
      ...(options.clientOptions || {}),
    };
    this.clients = [];
    this._cursor = 0;
  }

  async connect() {
    if (this.clients.length === 0) {
      for (let i = 0; i < this.size; i++) {
        this.clients.push(new Client(this.url, this.clientOptions));
      }
    }
    await Promise.all(
      this.clients.map((c) => (c.isConnected() ? Promise.resolve() : c.connect()))
    );
    return this;
  }

  async disconnect() {
    await Promise.all(this.clients.map((c) => c.disconnect()));
  }

  _pickClient() {
    const connected = this.clients.filter((c) => c.isConnected());
    if (connected.length === 0) {
      throw new Error('No connected clients available in pool');
    }

    if (this.strategy === 'least-inflight') {
      let best = connected[0];
      let bestCount = best.getInflightCount();
      for (let i = 1; i < connected.length; i++) {
        const count = connected[i].getInflightCount();
        if (count < bestCount) {
          best = connected[i];
          bestCount = count;
        }
      }
      return best;
    }

    const client = connected[this._cursor % connected.length];
    this._cursor = (this._cursor + 1) % connected.length;
    return client;
  }

  async request(route, body = {}, options = {}) {
    const client = this._pickClient();
    return client.request(route, body, options);
  }

  stream(route, body = {}, options = {}) {
    const client = this._pickClient();
    return client.stream(route, body, options);
  }

  isConnected() {
    return this.clients.some((c) => c.isConnected());
  }

  getStats() {
    return {
      size: this.size,
      connected: this.clients.filter((c) => c.isConnected()).length,
      inflight: this.clients.reduce((sum, c) => sum + c.getInflightCount(), 0),
    };
  }
}

module.exports = ClientPool;
