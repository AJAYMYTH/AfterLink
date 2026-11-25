const { Client } = require('@ajaymyth/client');

class McpClient {
  constructor(urlOrClient, options = {}) {
    this.options = options;
    this.prefix = options.prefix || 'mcp';
    this._idCounter = 1;
    this._notificationHandlers = new Set();
    this._resourceHandlers = new Map();
    this._subscribedNotifications = false;
    this._httpSessionId = null;

    if (typeof urlOrClient === 'string') {
      if (urlOrClient.startsWith('http://') || urlOrClient.startsWith('https://')) {
        this.mode = 'http';
        this.httpUrl = urlOrClient;
        this.client = null;
        this._ownsClient = false;
      } else {
        this.mode = 'afterlink';
        this.client = new Client(urlOrClient, options.clientOptions || {});
        this._ownsClient = true;
      }
    } else {
      this.mode = 'afterlink';
      this.client = urlOrClient;
      this._ownsClient = false;
    }
  }

  _nextId() {
    return this._idCounter++;
  }

  onNotification(handler) {
    this._notificationHandlers.add(handler);
    return () => this._notificationHandlers.delete(handler);
  }

  async connect() {
    if (this.mode === 'http') {
      return this.initialize();
    }

    if (!this.client.isConnected()) {
      await this.client.connect();
    }

    if (!this._subscribedNotifications) {
      this._subscribedNotifications = true;
      const handleNotif = (notification) => {
        for (const h of this._notificationHandlers) {
          try {
            h(notification);
          } catch {
            // Ignore handler failures
          }
        }
        if (notification?.method === 'notifications/resources/updated' && notification.params?.uri) {
          const handlers = this._resourceHandlers.get(notification.params.uri);
          if (handlers) {
            for (const h of handlers) {
              try {
                h(notification.params);
              } catch {
                // Ignore handler failures
              }
            }
          }
        }
      };

      await this.client.subscribe(`${this.prefix}/notifications`, handleNotif);
      const sessionId = this.client.getSessionId();
      if (sessionId) {
        await this.client.subscribe(`${this.prefix}/session/${sessionId}/notifications`, handleNotif);
      }
    }

    return this.initialize();
  }

  async disconnect() {
    if (this.mode === 'http') {
      if (this._httpSessionId) {
        try {
          await fetch(this.httpUrl, {
            method: 'DELETE',
            headers: {
              'Mcp-Session-Id': this._httpSessionId,
              ...(this.options.headers || {}),
            },
          });
        } catch {
          // Ignore close errors
        }
        this._httpSessionId = null;
      }
      return;
    }

    if (this._ownsClient && this.client.isConnected()) {
      await this.client.disconnect();
    }
  }

  async rpc(method, params = {}, reqOptions = {}) {
    const id = this._nextId();
    const payload = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    let response;
    if (this.mode === 'http') {
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(this._httpSessionId ? { 'Mcp-Session-Id': this._httpSessionId } : {}),
        ...(this.options.headers || {}),
      };
      const res = await fetch(this.httpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: reqOptions.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this._httpSessionId = sid;
      if (!res.ok) {
        throw new Error(`MCP HTTP error ${res.status}`);
      }
      response = await res.json();
    } else {
      response = await this.client.request(`${this.prefix}/rpc`, payload, reqOptions);
    }

    if (response && response.error) {
      const err = new Error(response.error.message || 'MCP RPC error');
      err.code = response.error.code;
      err.data = response.error.data;
      throw err;
    }
    return response?.result;
  }

  async initialize(clientInfo = { name: 'afterlink-mcp-client', version: '2.0.3' }) {
    const res = await this.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo,
    });
    if (this.mode === 'afterlink') {
      await this.client.request(`${this.prefix}/rpc`, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      }).catch(() => {});
    }
    return res;
  }

  ping(reqOptions) {
    return this.rpc('ping', {}, reqOptions);
  }

  listTools(reqOptions) {
    return this.rpc('tools/list', {}, reqOptions);
  }

  async callTool(name, args = {}, options = {}) {
    if (typeof options.onProgress === 'function' && this.mode === 'afterlink') {
      return this.callToolStream(name, args, options);
    }
    return this.rpc('tools/call', { name, arguments: args }, options);
  }

  async callToolStream(name, args = {}, options = {}) {
    if (this.mode !== 'afterlink') {
      return this.rpc('tools/call', { name, arguments: args }, options);
    }
    const stream = this.client.stream(
      `${this.prefix}/tools/call_stream`,
      { name, arguments: args },
      options
    );
    let finalResult = null;
    for await (const item of stream) {
      if (item && item.type === 'progress' && typeof options.onProgress === 'function') {
        options.onProgress(item);
      } else if (item && item.type === 'result') {
        finalResult = item.result;
      }
    }
    return finalResult;
  }

  listResources(reqOptions) {
    return this.rpc('resources/list', {}, reqOptions);
  }

  listResourceTemplates(reqOptions) {
    return this.rpc('resources/templates/list', {}, reqOptions);
  }

  readResource(uri, reqOptions) {
    return this.rpc('resources/read', { uri }, reqOptions);
  }

  async subscribeResource(uri, handler) {
    if (!this._resourceHandlers.has(uri)) {
      this._resourceHandlers.set(uri, new Set());
    }
    if (typeof handler === 'function') {
      this._resourceHandlers.get(uri).add(handler);
    }
    return this.rpc('resources/subscribe', { uri });
  }

  async unsubscribeResource(uri) {
    this._resourceHandlers.delete(uri);
    return this.rpc('resources/unsubscribe', { uri });
  }

  listPrompts(reqOptions) {
    return this.rpc('prompts/list', {}, reqOptions);
  }

  getPrompt(name, args = {}, reqOptions) {
    return this.rpc('prompts/get', { name, arguments: args }, reqOptions);
  }
}

module.exports = { McpClient };
