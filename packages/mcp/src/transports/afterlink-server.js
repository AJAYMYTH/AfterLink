const { Server } = require('@ajaymyth/server');

class AfterLinkMcpServerTransport {
  constructor(mcpServer, options = {}) {
    this.mcpServer = mcpServer;
    this.prefix = options.prefix || 'mcp';
    this.ownsServer = !options.server;
    this.server = options.server || new Server(options.serverOptions || {});
    this._attached = false;
    this._unsubscribeNotifications = null;
  }

  attach() {
    if (this._attached) return this;
    this._attached = true;

    const p = this.prefix;

    this._unsubscribeNotifications = this.mcpServer.addNotificationSink((notification, targetSessionId) => {
      if (targetSessionId) {
        this.server.publish(`${p}/session/${targetSessionId}/notifications`, notification);
      } else {
        this.server.publish(`${p}/notifications`, notification);
      }
    });

    this.server.on(`${p}/rpc`, async (req) => {
      const sessionId = req.session?.id || 'afterlink';
      return this.mcpServer.handleJsonRpc(req.body, {
        sessionId,
        session: req.session,
        user: req.session?.user || null,
      });
    }, { description: 'MCP JSON-RPC 2.0 dispatch endpoint', mcp: false });

    const directMethods = [
      ['initialize', 'initialize'],
      ['ping', 'ping'],
      ['tools/list', 'tools/list'],
      ['tools/call', 'tools/call'],
      ['resources/list', 'resources/list'],
      ['resources/templates/list', 'resources/templates/list'],
      ['resources/read', 'resources/read'],
      ['resources/subscribe', 'resources/subscribe'],
      ['resources/unsubscribe', 'resources/unsubscribe'],
      ['prompts/list', 'prompts/list'],
      ['prompts/get', 'prompts/get'],
    ];

    for (const [suffix, rpcMethod] of directMethods) {
      this.server.on(`${p}/${suffix}`, async (req) => {
        const sessionId = req.session?.id || 'afterlink';
        const rpcReq = {
          jsonrpc: '2.0',
          id: req.messageId || Date.now(),
          method: rpcMethod,
          params: req.body || {},
        };
        const rpcRes = await this.mcpServer.handleJsonRpc(rpcReq, {
          sessionId,
          session: req.session,
          user: req.session?.user || null,
        });
        if (rpcRes?.error) {
          const err = new Error(rpcRes.error.message);
          err.rpcCode = rpcRes.error.code;
          err.data = rpcRes.error.data;
          throw err;
        }
        return rpcRes?.result ?? {};
      }, { description: `MCP ${rpcMethod}`, mcp: false });
    }

    this.server.onStream(`${p}/tools/call_stream`, async (req, res) => {
      const sessionId = req.session?.id || 'afterlink';
      const stream = res.stream({ tool: req.body?.name || 'unknown' });
      const rpcReq = {
        jsonrpc: '2.0',
        id: req.messageId || Date.now(),
        method: 'tools/call',
        params: req.body || {},
      };

      const rpcRes = await this.mcpServer.handleJsonRpc(rpcReq, {
        sessionId,
        session: req.session,
        user: req.session?.user || null,
        onProgress: (prog) => {
          stream.write({ type: 'progress', ...prog });
        },
      });

      if (rpcRes?.error) {
        stream.error('MCP_TOOL_ERROR', rpcRes.error.message, rpcRes.error);
        return;
      }

      stream.write({ type: 'result', result: rpcRes?.result });
      stream.end({ ok: true });
    }, { description: 'Streaming MCP tool call', mcp: false });

    return this;
  }

  async listen(port) {
    this.attach();
    if (!this.server.isListening()) {
      await this.server.listen(port);
    }
    return this.server;
  }

  async close(options = {}) {
    if (this._unsubscribeNotifications) {
      this._unsubscribeNotifications();
      this._unsubscribeNotifications = null;
    }
    if (this.ownsServer && this.server.isListening()) {
      await this.server.close(options);
    }
  }
}

module.exports = { AfterLinkMcpServerTransport };
