import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import net from 'net';
import { Frame, FrameTypes, Serializer, TcpClient } from '@ajaymyth/core';
import { Server, StructuredLogger } from '../src/index.js';

function streamViaRawSocket(port, route, body) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    let meta = null;
    const chunks = [];
    let summary = null;

    socket.on('connect', () => {
      const helloPayload = Serializer.encode({ version: 'AL/2', capabilities: ['streaming'] });
      socket.write(Frame.encode(FrameTypes.HELLO, 0, 1, helloPayload));
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        const frame = Frame.decodeAuto(buffer);
        if (!frame) break;
        buffer = buffer.slice(frame.totalSize);

        if (frame.type === FrameTypes.HELLO_ACK) {
          const reqPayload = Serializer.encode({ route, body });
          socket.write(Frame.encode(FrameTypes.REQUEST, 0, 2, reqPayload, {
            version: 2,
            priority: 6,
            routingKey: 'ai.tokens',
          }));
        } else if (frame.type === FrameTypes.STREAM_START) {
          meta = Serializer.decode(frame.payload);
        } else if (frame.type === FrameTypes.STREAM_DATA) {
          chunks.push(Serializer.decode(frame.payload).chunk);
        } else if (frame.type === FrameTypes.STREAM_END) {
          summary = Serializer.decode(frame.payload);
          socket.destroy();
          resolve({ meta, chunks, summary });
        } else if (frame.type === FrameTypes.ERROR) {
          socket.destroy();
          reject(Serializer.decode(frame.payload));
        }
      }
    });

    socket.on('error', reject);
  });
}

describe('Server Production Runtime Features', () => {
  const servers = [];
  const clients = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      try { c.disconnect(); } catch {}
    }
    for (const s of servers.splice(0)) {
      try { await s.close({ force: true }); } catch {}
    }
  });

  it('wires MetricsRegistry, TracingManager (OTLP), and StructuredLogger into Server', async () => {
    const otlpRequests = [];
    const otlpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        otlpRequests.push(JSON.parse(body));
        res.writeHead(200);
        res.end('{}');
      });
    });
    await new Promise((r) => otlpServer.listen(0, '127.0.0.1', r));
    const otlpPort = otlpServer.address().port;

    const logs = [];
    const logger = new StructuredLogger({
      level: 'debug',
      format: 'json',
      service: 'test-svc',
      sink: (_, line) => logs.push(JSON.parse(line)),
    });

    const server = new Server({
      port: 0,
      host: '127.0.0.1',
      logger,
      metrics: { enabled: true },
      tracing: {
        enabled: true,
        serviceName: 'test-svc',
        exporter: { type: 'otlp', endpoint: `http://127.0.0.1:${otlpPort}/v1/traces` },
      },
    });
    servers.push(server);

    server.on('echo', async (req) => {
      req.log.info('handling echo', { token: 'super-secret-jwt' });
      return { ok: true, traceId: req.traceId, message: req.body.msg };
    }, { description: 'Echo route' });

    await server.listen(0);
    const port = server.transport.address().port;

    const client = new TcpClient({ host: '127.0.0.1', port });
    clients.push(client);
    await client.connect();

    const rawRes = await client.request('echo', { msg: 'hello' });
    const res = rawRes.body || rawRes;
    expect(res.ok).toBe(true);
    expect(res.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(res.message).toBe('hello');

    const echoLog = logs.find((l) => l.message === 'handling echo');
    expect(echoLog).toBeDefined();
    expect(echoLog.token).toBe('[REDACTED]');
    expect(echoLog.traceId).toBe(res.traceId);

    const metricsRes = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/metrics`, (r) => {
        let data = '';
        r.on('data', (d) => { data += d; });
        r.on('end', () => resolve({ status: r.statusCode, data }));
      }).on('error', reject);
    });
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.data).toContain('afterlink_requests_total');
    expect(metricsRes.data).toContain('route="echo"');

    await new Promise((r) => setTimeout(r, 100));
    expect(otlpRequests.length).toBeGreaterThan(0);
    expect(otlpRequests[0].resourceSpans[0].scopeSpans[0].spans[0].traceId).toBe(res.traceId);

    await new Promise((r) => otlpServer.close(r));
  });

  it('enforces route auth, roles, timeouts, and streaming via res.stream()', async () => {
    const server = new Server({
      port: 0,
      host: '127.0.0.1',
      logger: false,
    });
    servers.push(server);

    server.on('admin/stats', async () => ({ secret: 42 }), null, {
      roles: ['admin'],
    });

    server.on('slow', async (req) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!req.signal.aborted) {
        return { done: true };
      }
    }, null, { timeout: 30 });

    server.onStream('tokens/generate', async (req, res) => {
      const stream = res.stream({ model: 'al-test' });
      stream.write({ token: 'Hello' });
      stream.write({ token: ' AfterLink' });
      stream.end({ count: 2 });
    });

    await server.listen(0);
    const port = server.transport.address().port;

    const client = new TcpClient({ host: '127.0.0.1', port });
    clients.push(client);
    await client.connect();

    await expect(client.request('admin/stats', {})).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });

    await expect(client.request('slow', {})).rejects.toMatchObject({
      code: 'ROUTE_TIMEOUT',
    });

    const collected = await streamViaRawSocket(port, 'tokens/generate', { prompt: 'hi' });
    expect(collected.meta.model).toBe('al-test');
    expect(collected.chunks).toEqual([{ token: 'Hello' }, { token: ' AfterLink' }]);
    expect(collected.summary.totalChunks).toBe(2);
  });
});
