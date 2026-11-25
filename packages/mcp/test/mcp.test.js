import { describe, it, expect, afterEach } from 'vitest';
import { PassThrough } from 'stream';
import { z } from 'zod';
import { Server } from '@ajaymyth/server';
import {
  McpServer,
  McpClient,
  StdioMcpTransport,
  HttpMcpTransport,
  AfterLinkMcpServerTransport,
  StdioToAfterLinkBridge,
  createDevMcpServer,
} from '../src/index.js';

describe('@ajaymyth/mcp Production MCP SDK & Dev MCP Server', () => {
  const cleanups = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try { await fn(); } catch {}
    }
  });

  it('supports tools (Zod + outputSchema), resources (static + URI templates), prompts, and AfterLink AL/2 transport with streaming progress', async () => {
    const mcp = new McpServer({
      name: 'prod-mcp',
      version: '2.0.3',
      metrics: { enabled: true },
    });

    mcp.tool(
      'math/sum',
      {
        description: 'Sum an array of numbers with progress',
        inputSchema: z.object({ numbers: z.array(z.number()).min(1) }),
        outputSchema: z.object({ total: z.number(), count: z.number() }),
        annotations: { readOnlyHint: true },
      },
      async ({ numbers }, ctx) => {
        let total = 0;
        for (let i = 0; i < numbers.length; i++) {
          total += numbers[i];
          ctx.progress(i + 1, numbers.length, `Processed ${i + 1}`);
        }
        return { total, count: numbers.length };
      }
    );

    mcp.tool('auth/secret', { auth: true, roles: ['admin'] }, async () => ({ secret: 'ok' }));

    mcp.resource('config://app', { name: 'App Config', mimeType: 'application/json' }, async () => ({
      env: 'production',
    }));

    mcp.resource(
      'users://{userId}/profile',
      {
        name: 'User Profile',
        mimeType: 'application/json',
        list: async () => [{ uri: 'users://42/profile', name: 'User 42' }],
      },
      async (uri, params) => ({ id: params.userId, role: 'engineer' })
    );

    mcp.prompt(
      'review',
      {
        description: 'Code review prompt',
        arguments: [{ name: 'module', required: true }],
      },
      async (args) => `Review module ${args.module} for reliability`
    );

    const transport = new AfterLinkMcpServerTransport(mcp, {
      serverOptions: { port: 0, host: '127.0.0.1', logger: false },
    });
    cleanups.push(() => transport.close({ force: true }));
    await transport.listen(0);
    const port = transport.server.transport.address().port;

    const client = new McpClient(`tcp://127.0.0.1:${port}`);
    cleanups.push(() => client.disconnect());

    const init = await client.connect();
    expect(init.serverInfo.name).toBe('prod-mcp');
    expect(init.protocolVersion).toBe('2025-03-26');

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['math/sum', 'auth/secret']);

    const progressUpdates = [];
    const sumRes = await client.callTool(
      'math/sum',
      { numbers: [10, 20, 30] },
      { onProgress: (p) => progressUpdates.push(p) }
    );
    expect(sumRes.structuredContent).toEqual({ total: 60, count: 3 });
    expect(progressUpdates.length).toBe(3);

    // Invalid params rejected via Zod
    await expect(client.callTool('math/sum', { numbers: [] })).rejects.toThrow();

    // Auth-protected tool rejects unauthenticated caller
    await expect(client.callTool('auth/secret', {})).rejects.toThrow(/Authentication required/);

    // Resources & subscriptions
    const listRes = await client.listResources();
    expect(listRes.resources.map((r) => r.uri)).toContain('config://app');
    expect(listRes.resources.map((r) => r.uri)).toContain('users://42/profile');

    const tmplRes = await client.listResourceTemplates();
    expect(tmplRes.resourceTemplates[0].uriTemplate).toBe('users://{userId}/profile');

    const readUser = await client.readResource('users://99/profile');
    expect(JSON.parse(readUser.contents[0].text)).toEqual({ id: '99', role: 'engineer' });

    const updates = [];
    await client.subscribeResource('config://app', (p) => updates.push(p));
    await mcp.notifyResourceUpdated('config://app');
    await new Promise((r) => setTimeout(r, 50));
    expect(updates).toEqual([{ uri: 'config://app' }]);

    const promptRes = await client.getPrompt('review', { module: 'router' });
    expect(promptRes.messages[0].content.text).toContain('router');
  });

  it('auto-exposes AfterLink Server routes cleanly via fromAfterLinkServer()', async () => {
    const server = new Server({ port: 0, host: '127.0.0.1', logger: false });
    cleanups.push(() => server.close({ force: true }));

    server.on('orders/get', async (req) => ({ id: req.body.id, status: 'paid' }), z.object({ id: z.number() }), {
      description: 'Fetch an order',
    });
    server.on('internal/debug', async () => ({ debug: true }), null, { mcp: false });

    const mcp = new McpServer({ name: 'exposed-server' }).fromAfterLinkServer(server, {
      readOnlyRoutes: [/^orders\//],
    });

    const listRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listRes.result.tools.map((t) => t.name)).toEqual(['orders_get']);
    expect(listRes.result.tools[0].annotations.readOnlyHint).toBe(true);

    const callRes = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'orders_get', arguments: { id: 15 } },
    });
    expect(callRes.result.structuredContent).toEqual({ id: 15, status: 'paid' });
  });

  it('supports Streamable HTTP transport and StdioToAfterLinkBridge', async () => {
    const mcp = new McpServer({ name: 'dual-mcp' });
    mcp.tool('echo', z.object({ msg: z.string() }), async ({ msg }) => ({ msg }));

    // 1) Streamable HTTP transport
    const httpTransport = new HttpMcpTransport(mcp, { port: 0 });
    await httpTransport.start();
    cleanups.push(() => httpTransport.stop());

    const httpClient = new McpClient(`http://127.0.0.1:${httpTransport.port}/mcp`);
    cleanups.push(() => httpClient.disconnect());
    const init = await httpClient.connect();
    expect(init.serverInfo.name).toBe('dual-mcp');
    const echoed = await httpClient.callTool('echo', { msg: 'via-http' });
    expect(echoed.structuredContent).toEqual({ msg: 'via-http' });

    // 2) Stdio transport directly
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdio = new StdioMcpTransport(mcp, { input: stdin, output: stdout }).start();
    cleanups.push(() => stdio.stop());

    const directReply = new Promise((resolve) => {
      stdout.once('data', (d) => resolve(JSON.parse(d.toString().trim())));
    });
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }) + '\n');
    expect(await directReply).toEqual({ jsonrpc: '2.0', id: 10, result: {} });

    // 3) StdioToAfterLinkBridge proxying stdio -> AL/2 server
    const alTransport = new AfterLinkMcpServerTransport(mcp, {
      serverOptions: { port: 0, host: '127.0.0.1', logger: false },
    });
    await alTransport.listen(0);
    cleanups.push(() => alTransport.close({ force: true }));
    const alPort = alTransport.server.transport.address().port;

    const bIn = new PassThrough();
    const bOut = new PassThrough();
    const bridge = new StdioToAfterLinkBridge(`tcp://127.0.0.1:${alPort}`, {
      input: bIn,
      output: bOut,
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());

    const bridgedReply = new Promise((resolve) => {
      bOut.once('data', (d) => resolve(JSON.parse(d.toString().trim())));
    });
    bIn.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'echo', arguments: { msg: 'bridged' } },
    }) + '\n');
    const parsedBridge = await bridgedReply;
    expect(parsedBridge.id).toBe(11);
    expect(parsedBridge.result.structuredContent).toEqual({ msg: 'bridged' });
  });

  it('provides AfterLink Developer Support MCP Server tools and resources', async () => {
    const devMcp = createDevMcpServer({ workspaceDir: process.cwd() });

    const toolsRes = await devMcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = toolsRes.result.tools.map((t) => t.name);
    expect(names).toContain('afterlink_inspect_project');
    expect(names).toContain('afterlink_probe_server');
    expect(names).toContain('afterlink_call_route');
    expect(names).toContain('afterlink_generate_snippet');
    expect(names).toContain('afterlink_diagnose_error');

    const snippetRes = await devMcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'afterlink_generate_snippet', arguments: { template: 'mcp-server', name: 'orders-mcp' } },
    });
    expect(snippetRes.result.structuredContent.code).toContain('AfterLinkMcpServerTransport');

    const diagRes = await devMcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'afterlink_diagnose_error', arguments: { code: 'ROUTE_TIMEOUT' } },
    });
    expect(diagRes.result.structuredContent.errorInfo.category).toBe('route');

    const guideRes = await devMcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'afterlink://guide/production-checklist' },
    });
    expect(guideRes.result.contents[0].text).toContain('/__health/ready');
  });
});
