import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import {
  createApp,
  createModule,
  defineConfig,
  defineRoute,
  createTypedClient,
  requireRoles,
} from '../src/index.js';

describe('@ajaymyth/app Production Application Framework', () => {
  const apps = [];
  const clients = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      try { await c.$disconnect(); } catch {}
    }
    for (const a of apps.splice(0)) {
      try { await a.stop({ force: true }); } catch {}
    }
  });

  it('validates config and redacts secrets in toSafeJSON()', () => {
    const cfg = defineConfig(
      {
        PORT: { type: 'integer', default: 4000, min: 1, max: 65535 },
        TLS: { type: 'boolean', default: false },
        JWT_SECRET: { type: 'string', required: true, secret: true },
        CORS: { type: 'json', default: ['http://localhost:3000'] },
      },
      { PORT: '4500', TLS: 'true', JWT_SECRET: 'top-secret' }
    );

    expect(cfg.PORT).toBe(4500);
    expect(cfg.TLS).toBe(true);
    expect(cfg.JWT_SECRET).toBe('top-secret');
    expect(cfg.CORS).toEqual(['http://localhost:3000']);
    expect(cfg.toSafeJSON().JWT_SECRET).toBe('[REDACTED]');

    expect(() => defineConfig({ JWT_SECRET: { type: 'string', required: true } }, {})).toThrow(
      /Missing required configuration key/
    );
  });

  it('mounts modular routes, validates Zod input/output, generates contracts/types, and connects via createTypedClient', async () => {
    const lifecycle = [];
    const usersModule = createModule({ prefix: 'users' })
      .route('get', defineRoute({
        description: 'Fetch user by ID',
        tags: ['users'],
        input: z.object({ id: z.number().int().positive() }),
        output: z.object({ id: z.number(), name: z.string(), role: z.string() }),
        handler: async (ctx) => ctx.deps.db.findUser(ctx.input.id),
      }))
      .route('adminOnly', defineRoute({
        guards: [],
        handler: async () => ({ ok: true }),
      }));

    const adminModule = createModule({ prefix: 'admin' })
      .guard(requireRoles('admin'))
      .route('metrics', async () => ({ ok: true }));

    const app = createApp({
      name: 'users-service',
      version: '1.2.0',
      server: { port: 0, host: '127.0.0.1', logger: false },
      deps: {
        db: {
          findUser: (id) => ({ id, name: `User-${id}`, role: 'member' }),
        },
      },
    });
    apps.push(app);

    app.module(usersModule);
    app.module(adminModule);
    app.stream('ai/tokens', defineRoute({
      input: z.object({ count: z.number().int().min(1).max(5) }),
      handler: async (ctx) => {
        const s = ctx.stream({ source: 'app' });
        for (let i = 0; i < ctx.input.count; i++) {
          s.write({ idx: i });
        }
        s.end({ done: true });
      },
    }));

    app.onStart(() => lifecycle.push('start'));
    app.onReady(() => lifecycle.push('ready'));
    app.onShutdown(() => lifecycle.push('shutdown'));

    const contract = app.getContract();
    expect(contract.name).toBe('users-service');
    expect(contract.routes.map((r) => r.name)).toContain('users/get');
    const getRoute = contract.routes.find((r) => r.name === 'users/get');
    expect(getRoute.inputSchema.properties.id.type).toBe('integer');
    expect(getRoute.outputSchema.required).toEqual(['id', 'name', 'role']);

    const dts = app.generateClientTypes();
    expect(dts).toContain('"users/get": { input: { "id": number }; output: { "id": number; "name": string; "role": string } }');

    await app.start(0);
    expect(lifecycle).toEqual(['start', 'ready']);
    const port = app.server.transport.address().port;

    const api = createTypedClient(`tcp://127.0.0.1:${port}`, {
      contract,
      validateInput: true,
      validateOutput: true,
    });
    clients.push(api);
    await api.$connect();

    const user = await api.users.get({ id: 7 });
    expect(user).toEqual({ id: 7, name: 'User-7', role: 'member' });

    // Contract validation rejects invalid input before sending over socket
    await expect(api.users.get({ id: 'bad' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    // Guard blocks unauthenticated admin route
    await expect(api.admin.metrics({})).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });

    // Streaming route works through typed client proxy
    const streamRes = await api.ai.tokens({ count: 3 }).collect();
    expect(streamRes.chunks).toEqual([{ idx: 0 }, { idx: 1 }, { idx: 2 }]);

    await app.stop({ force: true });
    expect(lifecycle).toEqual(['start', 'ready', 'shutdown']);
  });
});
