#!/usr/bin/env node
const { StdioMcpTransport } = require('../src/transports/stdio');
const { HttpMcpTransport } = require('../src/transports/http');
const { StdioToAfterLinkBridge } = require('../src/bridge/StdioToAfterLinkBridge');
const { createDevMcpServer } = require('../src/dev/DevMcpServer');

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'dev';

  if (cmd === 'dev') {
    const httpIdx = args.indexOf('--http');
    const wsIdx = args.indexOf('--workspace');
    const workspaceDir = wsIdx !== -1 ? args[wsIdx + 1] : process.cwd();
    const mcp = createDevMcpServer({ workspaceDir });

    if (httpIdx !== -1) {
      const port = parseInt(args[httpIdx + 1] || '3333', 10);
      const httpTransport = new HttpMcpTransport(mcp, { port });
      await httpTransport.start();
      process.stderr.write(`[afterlink-mcp] Dev MCP HTTP listening on http://127.0.0.1:${httpTransport.port}/mcp\n`);
      return;
    }

    const stdio = new StdioMcpTransport(mcp);
    stdio.start();
    return;
  }

  if (cmd === 'bridge') {
    const url = args[1];
    if (!url) {
      process.stderr.write('Usage: afterlink-mcp bridge <afterlink://host:port> [--auth <token>]\n');
      process.exit(1);
    }
    const authIdx = args.indexOf('--auth');
    const auth = authIdx !== -1 ? args[authIdx + 1] : undefined;
    const bridge = new StdioToAfterLinkBridge(url, {
      clientOptions: { auth, tls: url.startsWith('afterlinks://') ? { rejectUnauthorized: false } : undefined },
    });
    await bridge.start();
    return;
  }

  process.stderr.write(`Unknown subcommand '${cmd}'. Use 'dev' or 'bridge <url>'.\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`[afterlink-mcp] Fatal: ${err.message}\n`);
  process.exit(1);
});
