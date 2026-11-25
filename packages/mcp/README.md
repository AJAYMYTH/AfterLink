# `@afterlink/mcp`

Production Model Context Protocol (MCP) SDK and Developer MCP Server for AfterLink.

## Features

- **`McpServer`**: Tools (Zod or JSON Schema input/output validation, per-tool timeouts, RBAC auth/roles, rate limiting, progress notifications, cancellation, OTel tracing, Prometheus metrics), Resources (static & URI templates + subscriptions), and Prompts.
- **Three Transports**:
  - `AfterLinkMcpServerTransport` — Binary AL/2 multiplexed TCP/TLS/WebSocket transport + streaming tool calls + Pub/Sub notifications.
  - `HttpMcpTransport` — Streamable HTTP + SSE MCP endpoint (`POST /mcp`, `GET /mcp`, `DELETE /mcp`, `GET /__health`).
  - `StdioMcpTransport` — Standard newline-delimited JSON-RPC 2.0 over stdin/stdout.
- **`McpClient`**: Connects to AfterLink AL/2 or HTTP MCP servers with streaming progress and resource subscriptions.
- **`StdioToAfterLinkBridge`**: Lets standard stdio MCP hosts (Antigravity, Claude Desktop, Cursor) talk seamlessly to remote clustered AfterLink MCP servers.
- **`fromAfterLinkServer()`**: Opt-in exposure of existing AfterLink routes as MCP tools.
- **`createDevMcpServer()`**: Built-in AfterLink Developer Support MCP Server (`afterlink mcp dev`).

## Quick Start

```js
const { z } = require('zod');
const { McpServer, AfterLinkMcpServerTransport } = require('@afterlink/mcp');

const mcp = new McpServer({ name: 'orders-mcp', version: '1.0.0', metrics: { enabled: true } });

mcp.tool(
  'orders/get',
  {
    description: 'Fetch an order by ID',
    inputSchema: z.object({ id: z.number().int().positive() }),
    annotations: { readOnlyHint: true },
  },
  async ({ id }) => ({ id, status: 'shipped' })
);

const transport = new AfterLinkMcpServerTransport(mcp, {
  serverOptions: { port: 4000, metrics: { enabled: true } },
});
await transport.listen();
```
