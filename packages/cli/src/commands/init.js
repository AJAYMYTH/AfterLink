const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const { version } = require('../../package.json');
const { buildPrivateServiceFiles } = require('./private-service-starter');

function buildTemplateFiles(template, opts) {
  if (template === 'private-service') return buildPrivateServiceFiles(opts);

  const { name, port, ts, docker } = opts;
  const ext = ts ? 'ts' : 'js';
  const files = {};
  const afterLinkVersion = `^${version}`;

  const deps = {
    '@afterlink/core': afterLinkVersion,
    '@afterlink/server': afterLinkVersion,
    '@afterlink/client': afterLinkVersion,
    zod: '^3.23.0',
  };
  if (template === 'mcp-server') {
    deps['@afterlink/mcp'] = afterLinkVersion;
  }
  deps['@afterlink/app'] = afterLinkVersion;
  if (template === 'clustered') {
    deps['@afterlink/cluster'] = afterLinkVersion;
  }

  const pkg = {
    name,
    version: '0.1.0',
    private: true,
    main: `src/index.${ext}`,
    scripts: {
      start: ts ? 'tsx src/index.ts' : 'node src/index.js',
      dev: ts ? 'tsx watch src/index.ts' : 'afterlink dev src/index.js',
      test: 'vitest run',
      doctor: `afterlink doctor tcp://127.0.0.1:${port}`,
    },
    dependencies: deps,
    devDependencies: {
      '@afterlink/cli': afterLinkVersion,
      vitest: '^2.1.0',
      ...(ts ? { typescript: '^5.6.0', tsx: '^4.19.0', '@types/node': '^22.0.0' } : {}),
    },
  };
  files['package.json'] = JSON.stringify(pkg, null, 2) + '\n';

  files['.env.example'] = [
    `PORT=${port}`,
    `HOST=0.0.0.0`,
    `NODE_ENV=development`,
    `JWT_SECRET=replace-with-32-char-random-secret`,
    ...(template === 'clustered' ? ['REDIS_HOST=127.0.0.1', 'REDIS_PORT=6379'] : []),
  ].join('\n') + '\n';

  files['.gitignore'] = ['node_modules/', '.env', 'dist/', '*.log'].join('\n') + '\n';

  if (ts) {
    files['tsconfig.json'] = JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'CommonJS',
          moduleResolution: 'node',
          strict: true,
          esModuleInterop: true,
          skipLibCheck: true,
          outDir: 'dist',
        },
        include: ['src/**/*.ts'],
      },
      null,
      2
    ) + '\n';
  }

  if (template === 'mcp-server') {
    files[`src/index.${ext}`] = `${ts ? "import { z } from 'zod';\nimport { McpServer, AfterLinkMcpServerTransport, HttpMcpTransport } from '@afterlink/mcp';\nimport { defineConfig } from '@afterlink/app';\n" : "const { z } = require('zod');\nconst { McpServer, AfterLinkMcpServerTransport, HttpMcpTransport } = require('@afterlink/mcp');\nconst { defineConfig } = require('@afterlink/app');\n"}
const config = defineConfig({
  PORT: { type: 'integer', default: ${port} },
  HTTP_PORT: { type: 'integer', default: ${port + 1} },
  HOST: { type: 'string', default: '0.0.0.0' },
});

const mcp = new McpServer({
  name: '${name}',
  version: '0.1.0',
  metrics: { enabled: true },
  logger: { level: 'info', format: process.env.NODE_ENV === 'production' ? 'json' : 'pretty' },
});

mcp.tool(
  'echo',
  {
    description: 'Echo a message back with timestamp',
    inputSchema: z.object({ message: z.string().min(1) }),
    annotations: { readOnlyHint: true },
  },
  async ({ message }) => ({
    echoed: message,
    timestamp: new Date().toISOString(),
  })
);

mcp.resource(
  'service://info',
  { name: 'Service Info', mimeType: 'application/json' },
  async () => ({ name: '${name}', protocol: 'AL/2+MCP' })
);

async function main() {
  const alTransport = new AfterLinkMcpServerTransport(mcp, {
    serverOptions: {
      port: config.PORT,
      host: config.HOST,
      metrics: { enabled: true },
    },
  });
  await alTransport.listen();

  const httpTransport = new HttpMcpTransport(mcp, {
    port: config.HTTP_PORT,
    host: config.HOST,
  });
  await httpTransport.start();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
  } else if (template === 'realtime') {
    files[`src/index.${ext}`] = `${ts ? "import { z } from 'zod';\nimport { createApp, createModule, defineConfig, defineRoute } from '@afterlink/app';\n" : "const { z } = require('zod');\nconst { createApp, createModule, defineConfig, defineRoute } = require('@afterlink/app');\n"}
const config = defineConfig({
  PORT: { type: 'integer', default: ${port} },
  WS_PORT: { type: 'integer', default: ${port + 1} },
  HOST: { type: 'string', default: '0.0.0.0' },
});

const chatModule = createModule({ prefix: 'chat' })
  .route('send', defineRoute({
    description: 'Publish a chat message to a room topic',
    input: z.object({ room: z.string().min(1), text: z.string().min(1), sender: z.string().default('anon') }),
    handler: async (ctx) => {
      const event = { room: ctx.input.room, text: ctx.input.text, sender: ctx.input.sender, ts: Date.now() };
      ctx.publish(\`room:\${ctx.input.room}\`, event);
      return { delivered: true, event };
    },
  }))
  .stream('events', defineRoute({
    handler: async (ctx) => {
      const stream = ctx.stream({ channel: 'live' });
      stream.write({ hello: 'connected' });
      stream.end({ ok: true });
    },
  }));

const app = createApp({
  name: '${name}',
  config,
  server: {
    port: config.PORT,
    host: config.HOST,
    browser: { enabled: true, port: config.WS_PORT, path: '/ws', cors: { origins: '*' } },
    metrics: { enabled: true },
  },
}).module(chatModule);

app.server.handleProcessSignals();
app.start();
`;
  } else if (template === 'clustered') {
    files[`src/index.${ext}`] = `${ts ? "import { createCluster } from '@afterlink/cluster';\nimport { createApp, defineConfig, defineRoute } from '@afterlink/app';\nimport { z } from 'zod';\n" : "const { createCluster } = require('@afterlink/cluster');\nconst { createApp, defineConfig, defineRoute } = require('@afterlink/app');\nconst { z } = require('zod');\n"}
const config = defineConfig({
  PORT: { type: 'integer', default: ${port} },
  REDIS_HOST: { type: 'string', default: '127.0.0.1' },
  REDIS_PORT: { type: 'integer', default: 6379 },
});

createCluster(
  {
    workers: 2,
    redis: { host: config.REDIS_HOST, port: config.REDIS_PORT },
  },
  () => {
    const app = createApp({
      name: '${name}',
      server: { port: config.PORT, metrics: { enabled: true } },
    }).route(
      'ping',
      defineRoute({
        input: z.object({}).optional(),
        handler: async () => ({ pong: true, pid: process.pid }),
      })
    );
    app.server.handleProcessSignals();
    app.start();
  }
);
`;
  } else {
    files[`src/index.${ext}`] = `${ts ? "import { z } from 'zod';\nimport { createApp, createModule, defineConfig, defineRoute } from '@afterlink/app';\n" : "const { z } = require('zod');\nconst { createApp, createModule, defineConfig, defineRoute } = require('@afterlink/app');\n"}
const config = defineConfig({
  PORT: { type: 'integer', default: ${port} },
  HOST: { type: 'string', default: '0.0.0.0' },
  NODE_ENV: { type: 'enum', values: ['development', 'test', 'production'], default: 'development' },
});

const healthModule = createModule({ prefix: 'system' })
  .route('ping', defineRoute({
    description: 'Health ping route',
    input: z.object({ echo: z.string().optional() }),
    output: z.object({ pong: z.boolean(), echo: z.string().optional() }),
    handler: async (ctx) => ({ pong: true, ...(ctx.input.echo ? { echo: ctx.input.echo } : {}) }),
  }));

const app = createApp({
  name: '${name}',
  version: '0.1.0',
  config,
  server: {
    port: config.PORT,
    host: config.HOST,
    compression: { enabled: true, algorithm: 'zlib' },
    rateLimit: { enabled: true, requestsPerSecond: 100, burstSize: 200 },
    metrics: { enabled: true },
    logger: { level: 'info', format: config.NODE_ENV === 'production' ? 'json' : 'pretty' },
  },
}).module(healthModule);

if (require.main === module) {
  app.server.handleProcessSignals();
  app.start();
}

module.exports = { app };
`;
  }

  files[`test/app.test.${ext}`] = `import { describe, it, expect } from 'vitest';
import { Server } from '@afterlink/server';
import { Client } from '@afterlink/client';

describe('${name}', () => {
  it('starts server and answers ping over AL/2', async () => {
    const server = new Server({ port: 0, host: '127.0.0.1', logger: false });
    server.on('ping', async () => ({ pong: true }));
    await server.listen(0);
    const port = server.transport.address().port;

    const client = new Client(\`tcp://127.0.0.1:\${port}\`);
    await client.connect();
    const res = await client.request('ping');
    expect(res).toEqual({ pong: true });
    expect(client.getProtocolVersion()).toBe(2);

    await client.disconnect();
    await server.close({ force: true });
  });
});
`;

  if (docker) {
    files['Dockerfile'] = `FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE ${port}
HEALTHCHECK --interval=15s --timeout=3s CMD node -e "fetch('http://127.0.0.1:${port}/__health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
`;
  }

  return files;
}

function scaffoldProject(targetDir, options = {}) {
  const absDir = path.resolve(targetDir || '.');
  const template = options.template || 'microservice';
  const name = options.name || path.basename(absDir) || 'afterlink-app';
  const port = parseInt(options.port, 10) || 4000;
  const ts = Boolean(options.ts);
  const docker = options.docker !== false;

  const files = buildTemplateFiles(template, { name, port, ts, docker });
  const written = [];

  for (const [relPath, content] of Object.entries(files)) {
    const dest = path.join(absDir, relPath);
    if (fs.existsSync(dest) && !options.force) {
      throw new Error(`Refusing to overwrite existing file '${relPath}' (pass --force to overwrite)`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
    written.push(relPath);
  }

  return { directory: absDir, template, name, port, files: written };
}

const initCommand = new Command('init')
  .description('Scaffold a production-ready AfterLink application or MCP server')
  .argument('[dir]', 'Target directory', '.')
  .option('-t, --template <type>', 'Template: private-service | microservice | realtime | mcp-server | clustered', 'microservice')
  .option('--name <name>', 'Package/service name')
  .option('-p, --port <port>', 'Default server port', '4000')
  .option('--ts', 'Generate TypeScript project files', false)
  .option('--no-docker', 'Skip generating Dockerfile')
  .option('--force', 'Overwrite existing files', false)
  .action((dir, options) => {
    try {
      const result = scaffoldProject(dir, options);
      process.stdout.write(`\nScaffolded AfterLink (${result.template}) project in ${result.directory}\n`);
      for (const f of result.files) {
        process.stdout.write(`  + ${f}\n`);
      }
      const startScript = result.template === 'private-service' ? 'demo' : 'dev';
      process.stdout.write(`\nNext steps:\n  npm install\n  npm run ${startScript}\n\n`);
    } catch (err) {
      console.error(`Init failed: ${err.message}`);
      process.exit(1);
    }
  });

module.exports = { initCommand, scaffoldProject, buildTemplateFiles };
