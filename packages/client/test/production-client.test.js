import { describe, it, expect, afterEach } from 'vitest';
import { Server } from '@ajaymyth/server';
import { Client, ClientPool, CircuitBreaker } from '../src/index.js';

describe('Client Production Resilience, Streaming, and AL/2 Metadata', () => {
  const servers = [];
  const pools = [];
  const clients = [];

  afterEach(async () => {
    for (const p of pools.splice(0)) {
      try { await p.disconnect(); } catch {}
    }
    for (const c of clients.splice(0)) {
      try { await c.disconnect(); } catch {}
    }
    for (const s of servers.splice(0)) {
      try { await s.close({ force: true }); } catch {}
    }
  });

  it('sends AL/2 priority, routingKey, headers, and handles PRIORITY_ACK + client-to-server openStream', async () => {
    const server = new Server({ port: 0, host: '127.0.0.1', logger: false });
    servers.push(server);

    server.on('jobs/dispatch', async (req) => ({
      priority: req.priority,
      routingKey: req.routingKey,
      tenant: req.headers['x-tenant'],
      payload: req.body,
    }));

    server.onStream('upload/chunks', async (req) => {
      const received = [];
      for await (const chunk of req.stream) {
        received.push(chunk);
      }
      return { count: received.length, items: received };
    });

    await server.listen(0);
    const port = server.transport.address().port;

    const client = new Client(`tcp://127.0.0.1:${port}`);
    clients.push(client);
    await client.connect();

    const acks = [];
    client.on('priority-ack', (ack) => acks.push(ack));

    const res = await client.request(
      'jobs/dispatch',
      { id: 9 },
      { priority: 6, routingKey: 'jobs.critical', headers: { 'x-tenant': 'acme' }, routeRequest: true }
    );

    expect(res).toEqual({
      priority: 6,
      routingKey: 'jobs.critical',
      tenant: 'acme',
      payload: { id: 9 },
    });
    expect(acks.length).toBe(1);
    expect(acks[0].routingKey).toBe('jobs.critical');

    const up = client.openStream('upload/chunks', { name: 'batch' });
    up.write('a');
    up.write('b');
    up.end();
    const uploadRes = await up.waitForResponse();
    expect(uploadRes).toEqual({ count: 2, items: ['a', 'b'] });
  });

  it('supports CircuitBreaker, retries, AbortSignal, and ClientPool', async () => {
    const server = new Server({ port: 0, host: '127.0.0.1', logger: false });
    servers.push(server);

    let flakyCalls = 0;
    server.on('flaky', async () => {
      flakyCalls++;
      if (flakyCalls === 1) {
        throw new Error('transient');
      }
      return { attempt: flakyCalls };
    });

    server.on('ping', async (req) => ({ ok: true, n: req.body.n }));

    await server.listen(0);
    const port = server.transport.address().port;

    const pool = new ClientPool(`tcp://127.0.0.1:${port}`, { size: 3, strategy: 'least-inflight' });
    pools.push(pool);
    await pool.connect();

    expect(pool.getStats().connected).toBe(3);

    const results = await Promise.all([
      pool.request('ping', { n: 1 }),
      pool.request('ping', { n: 2 }),
      pool.request('ping', { n: 3 }),
    ]);
    expect(results.map((r) => r.n)).toEqual([1, 2, 3]);

    // Retry with custom retryOn
    const client = new Client(`tcp://127.0.0.1:${port}`);
    clients.push(client);
    await client.connect();
    const retried = await client.request('flaky', {}, {
      retry: {
        attempts: 3,
        delayMs: 10,
        retryOn: () => true,
      },
    });
    expect(retried).toEqual({ attempt: 2 });

    // AbortSignal cancellation
    const controller = new AbortController();
    controller.abort();
    await expect(client.request('ping', {}, { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Standalone CircuitBreaker
    const breaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 50, shouldTrip: () => true });
    await expect(breaker.execute(() => Promise.reject(new Error('fail1')))).rejects.toThrow('fail1');
    await expect(breaker.execute(() => Promise.reject(new Error('fail2')))).rejects.toThrow('fail2');
    expect(breaker.getState().state).toBe('OPEN');
    await expect(breaker.execute(() => Promise.resolve('blocked'))).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
    await new Promise((r) => setTimeout(r, 60));
    expect(await breaker.execute(() => Promise.resolve('recovered'))).toBe('recovered');
    expect(breaker.getState().state).toBe('CLOSED');
  });
});
