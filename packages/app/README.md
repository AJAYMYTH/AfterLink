# `@afterlink/app`

Production application framework for AfterLink — modular routes, typed environment configuration, RBAC guards, dependency injection, API contract introspection, TypeScript client codegen, and typed RPC client proxies.

## Quick Start

```js
const { z } = require('zod');
const { createApp, createModule, defineConfig, defineRoute, createTypedClient } = require('@afterlink/app');

const config = defineConfig({
  PORT: { type: 'integer', default: 4000 },
  JWT_SECRET: { type: 'string', required: true, secret: true },
});

const usersModule = createModule({ prefix: 'users' }).route(
  'get',
  defineRoute({
    description: 'Fetch a user by ID',
    input: z.object({ id: z.number().int().positive() }),
    output: z.object({ id: z.number(), name: z.string() }),
    handler: async (ctx) => ctx.deps.db.getUser(ctx.input.id),
  })
);

const app = createApp({
  name: 'users-service',
  config,
  deps: { db: { getUser: (id) => ({ id, name: `User-${id}` }) } },
  server: {
    port: config.PORT,
    metrics: { enabled: true },
    tracing: { enabled: true, exporter: { type: 'console' } },
  },
}).module(usersModule);

await app.start();

const api = createTypedClient(`tcp://127.0.0.1:${config.PORT}`, {
  contract: app.getContract(),
  validateInput: true,
});
await api.$connect();
const user = await api.users.get({ id: 1 });
```
