const { Command } = require('commander');
const {
  StdioMcpTransport,
  HttpMcpTransport,
  StdioToAfterLinkBridge,
  createDevMcpServer,
} = require('@ajaymyth/mcp');

const mcpCommand = new Command('mcp')
  .description('Run AfterLink Developer MCP server or bridge an AfterLink MCP server over stdio');

mcpCommand
  .command('dev')
  .description('Start the AfterLink Developer Support MCP Server (stdio by default, or --http)')
  .option('-w, --workspace <dir>', 'Workspace root directory', process.cwd())
  .option('--http <port>', 'Serve over Streamable HTTP instead of stdio')
  .option('--host <host>', 'HTTP bind host', '127.0.0.1')
  .action(async (options) => {
    const mcp = createDevMcpServer({ workspaceDir: options.workspace });
    if (options.http) {
      const transport = new HttpMcpTransport(mcp, {
        port: parseInt(options.http, 10) || 3333,
        host: options.host,
      });
      await transport.start();
      process.stderr.write(`[afterlink mcp] Dev MCP HTTP listening on http://${options.host}:${transport.port}/mcp\n`);
      return;
    }

    const stdio = new StdioMcpTransport(mcp);
    stdio.start();
  });

mcpCommand
  .command('bridge')
  .description('Proxy stdio MCP hosts (Antigravity, Claude, Cursor) to a remote AfterLink MCP server')
  .argument('<url>', 'AfterLink MCP URL (e.g. tcp://127.0.0.1:4000 or afterlinks://host:4443)')
  .option('--auth <token>', 'JWT auth token')
  .option('--prefix <prefix>', 'AfterLink MCP route prefix', 'mcp')
  .action(async (url, options) => {
    const bridge = new StdioToAfterLinkBridge(url, {
      prefix: options.prefix,
      clientOptions: {
        auth: options.auth,
        tls: url.startsWith('afterlinks://') ? { rejectUnauthorized: false } : undefined,
      },
    });
    await bridge.start();
  });

module.exports = { mcpCommand };
