const fs = require('fs');
const path = require('path');
const http = require('http');
const { Frame, FrameTypes, Serializer, errors } = require('@ajaymyth/core');
const { Client } = require('@ajaymyth/client');
const { McpServer } = require('../McpServer');

function isLocalHostname(hostname) {
  return ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(String(hostname || '').toLowerCase());
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function findFiles(dir, maxDepth = 3, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.dart_tool') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findFiles(full, maxDepth, depth + 1, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function generateSnippet(template, opts = {}) {
  const name = opts.name || 'my-afterlink-service';
  const port = opts.port || 4000;

  switch (template) {
    case 'app-module':
      return `const { z } = require('zod');
const { createApp, createModule, defineConfig, defineRoute, requireRoles } = require('@afterlink/app');

const config = defineConfig({
  PORT: { type: 'integer', default: ${port} },
  JWT_SECRET: { type: 'string', required: true, secret: true },
});

const usersModule = createModule({ prefix: 'users' })
  .route('get', defineRoute({
    description: 'Fetch a user by ID',
    input: z.object({ id: z.number().int().positive() }),
    output: z.object({ id: z.number(), name: z.string() }),
    handler: async (ctx) => ({ id: ctx.input.id, name: 'Ada Lovelace' }),
  }))
  .route('admin/audit', defineRoute({
    roles: ['admin'],
    handler: async (ctx) => ({ actor: ctx.user.sub, ok: true }),
  }));

const app = createApp({
  name: '${name}',
  config,
  server: {
    port: config.PORT,
    auth: { type: 'jwt', secret: config.JWT_SECRET },
    metrics: { enabled: true },
    tracing: { enabled: true, exporter: { type: 'console' } },
    rateLimit: { enabled: true, requestsPerSecond: 100, burstSize: 200 },
  },
}).module(usersModule);

app.start();`;

    case 'mcp-server':
      return `const { z } = require('zod');
const { McpServer, AfterLinkMcpServerTransport, HttpMcpTransport } = require('@afterlink/mcp');

const mcp = new McpServer({
  name: '${name}',
  version: '1.0.0',
  metrics: { enabled: true },
});

mcp.tool('math/add', {
  description: 'Add two numbers',
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  annotations: { readOnlyHint: true },
}, async ({ a, b }) => ({ sum: a + b }));

// Serve over binary AfterLink AL/2 + optional HTTP Streamable MCP
const alTransport = new AfterLinkMcpServerTransport(mcp, {
  serverOptions: { port: ${port}, metrics: { enabled: true } },
});
alTransport.listen();`;

    case 'typed-client':
      return `const { createTypedClient } = require('@afterlink/app');

async function main() {
  const api = createTypedClient('afterlink://localhost:${port}', {
    clientOptions: {
      autoReconnect: true,
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: { attempts: 3, delayMs: 100 },
    },
  });
  await api.$connect();
  const user = await api.users.get({ id: 1 });
  console.log(user);
  await api.$disconnect();
}`;

    case 'tls':
      return `const { Server, generateDevCerts } = require('@afterlink/server');

async function startTls() {
  const { key, cert } = await generateDevCerts({ commonName: 'localhost' });
  const server = new Server({
    port: ${port},
    tls: { enabled: true, key, cert, rejectUnauthorized: false },
  });
  server.on('ping', async () => ({ pong: true }));
  await server.listen();
}`;

    case 'cluster':
      return `const { createCluster } = require('@afterlink/cluster');
const { Server } = require('@afterlink/server');

createCluster({
  workers: 4,
  redis: { host: '127.0.0.1', port: 6379 },
}, () => {
  const server = new Server({ port: ${port}, metrics: { enabled: true } });
  server.on('ping', async () => ({ pong: true, pid: process.pid }));
  server.handleProcessSignals().listen();
});`;

    case 'dockerfile':
      return `FROM node:20-alpine
WORKDIR /app
COPY package*.json pnpm-lock.yaml* ./
RUN corepack enable && pnpm install --frozen-lockfile --prod
COPY . .
EXPOSE ${port}
HEALTHCHECK --interval=15s --timeout=3s CMD node -e "fetch('http://127.0.0.1:${port}/__health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]`;

    case 'k8s':
      return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  replicas: 3
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
        - name: app
          image: ${name}:latest
          ports:
            - containerPort: ${port}
          readinessProbe:
            httpGet:
              path: /__health/ready
              port: ${port}
            initialDelaySeconds: 5
          livenessProbe:
            httpGet:
              path: /__health/live
              port: ${port}
            initialDelaySeconds: 10`;

    case 'server':
    default:
      return `const { z } = require('zod');
const { Server } = require('@afterlink/server');

const server = new Server({
  port: ${port},
  compression: { enabled: true, algorithm: 'zlib' },
  rateLimit: { enabled: true, requestsPerSecond: 100, burstSize: 200 },
  metrics: { enabled: true },
  logger: { level: 'info', format: 'json' },
});

server.on('greet', async (req) => ({ hello: req.body.name }), z.object({ name: z.string() }));
server.handleProcessSignals().listen();`;
  }
}

function createDevMcpServer(options = {}) {
  const defaultWorkspace = path.resolve(options.workspaceDir || process.cwd());

  const mcp = new McpServer({
    name: options.name || 'afterlink-dev-mcp',
    version: options.version || '2.0.3',
    instructions:
      'Developer support MCP server for designing, inspecting, probing, and scaffolding production AfterLink applications and MCP servers.',
    logger: options.logger ?? { level: 'silent' },
  });

  mcp.tool(
    'afterlink_inspect_project',
    {
      description: 'Inspect a project directory for AfterLink packages, entrypoints, config files, TLS certificates, Dockerfiles, and production readiness gaps.',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Directory to inspect (defaults to workspace root)' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const targetDir = path.resolve(args.dir || defaultWorkspace);
      const pkg = readJsonSafe(path.join(targetDir, 'package.json'));
      const files = findFiles(targetDir, 3).map((f) => path.relative(targetDir, f));

      const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
      const afterlinkDeps = Object.entries(deps)
        .filter(([k]) => k.includes('afterlink') || k.startsWith('@ajaymyth/'))
        .map(([name, version]) => ({ name, version }));

      const checks = {
        hasPackageJson: Boolean(pkg),
        hasEnvExample: files.some((f) => f.endsWith('.env.example')),
        hasEnv: files.some((f) => path.basename(f) === '.env'),
        hasDockerfile: files.some((f) => path.basename(f) === 'Dockerfile'),
        hasTests: files.some((f) => f.includes('test')),
        hasMemoryMd: files.some((f) => path.basename(f) === 'MEMORY.md'),
      };

      const warnings = [];
      if (!checks.hasDockerfile) warnings.push('No Dockerfile found for containerized deployment.');
      if (!checks.hasEnvExample) warnings.push('No .env.example found to document runtime variables.');
      if (afterlinkDeps.length === 0 && !pkg?.workspaces) {
        warnings.push('No AfterLink packages detected in package.json dependencies.');
      }

      return {
        directory: targetDir,
        packageName: pkg?.name || null,
        version: pkg?.version || null,
        isWorkspace: Boolean(pkg?.workspaces),
        afterlinkDependencies: afterlinkDeps,
        checks,
        sampleFiles: files.slice(0, 40),
        warnings,
      };
    }
  );

  mcp.tool(
    'afterlink_probe_server',
    {
      description: 'Probe a running AfterLink server: checks TCP/TLS connectivity, AL/2 vs AL/1.1 negotiation, PING latency, /__health, and /metrics.',
      inputSchema: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Server URL e.g. tcp://127.0.0.1:4000 or afterlinks://127.0.0.1:4443' },
          auth: { type: 'string', description: 'Optional JWT token for HELLO auth' },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 30000 },
          healthPort: { type: 'integer', minimum: 1, maximum: 65535 },
        },
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const parsed = new URL(args.url);
      const timeoutMs = args.timeoutMs || 3000;
      const client = new Client(args.url, {
        connectTimeout: timeoutMs,
        timeout: timeoutMs,
        auth: args.auth,
        tls: parsed.protocol === 'afterlinks:' ? { rejectUnauthorized: false } : undefined,
      });

      const start = Date.now();
      let ack;
      try {
        ack = await client.connect();
      } finally {
        await client.disconnect().catch(() => {});
      }
      const connectLatencyMs = Date.now() - start;

      const probePort = args.healthPort || parseInt(parsed.port, 10) || 4000;
      let health = null;
      if (parsed.protocol !== 'afterlinks:') {
        health = await new Promise((resolve) => {
          const req = http.get(
            {
              hostname: parsed.hostname,
              port: probePort,
              path: '/__health',
              timeout: 1500,
            },
            (res) => {
              let body = '';
              res.on('data', (d) => { body += d; });
              res.on('end', () => {
                try {
                  resolve({ status: res.statusCode, body: JSON.parse(body) });
                } catch {
                  resolve({ status: res.statusCode, body });
                }
              });
            }
          );
          req.on('error', () => resolve(null));
          req.on('timeout', () => { req.destroy(); resolve(null); });
        });
      }

      return {
        reachable: true,
        url: args.url,
        connectLatencyMs,
        negotiatedProtocol: client.getProtocolVersion() === 2 ? 'AL/2' : 'AL/1.1',
        serverVersion: ack?.server_version || null,
        capabilities: ack?.capabilities || [],
        compression: ack?.compression || 'none',
        health,
      };
    }
  );

  mcp.tool(
    'afterlink_call_route',
    {
      description: 'Invoke a route on a local/dev AfterLink server for testing. Non-localhost targets require allowRemote: true.',
      inputSchema: {
        type: 'object',
        required: ['url', 'route'],
        properties: {
          url: { type: 'string' },
          route: { type: 'string' },
          body: { type: 'object' },
          auth: { type: 'string' },
          priority: { type: 'integer', minimum: 0, maximum: 7 },
          routingKey: { type: 'string' },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
          allowRemote: { type: 'boolean' },
        },
      },
    },
    async (args) => {
      const parsed = new URL(args.url);
      if (!isLocalHostname(parsed.hostname) && !args.allowRemote) {
        throw new Error(`Refusing to invoke remote host '${parsed.hostname}' without allowRemote: true`);
      }

      const client = new Client(args.url, {
        connectTimeout: args.timeoutMs || 5000,
        timeout: args.timeoutMs || 5000,
        auth: args.auth,
        tls: parsed.protocol === 'afterlinks:' ? { rejectUnauthorized: false } : undefined,
      });

      const start = Date.now();
      await client.connect();
      try {
        const result = await client.request(args.route, args.body || {}, {
          priority: args.priority,
          routingKey: args.routingKey,
        });
        return {
          route: args.route,
          latencyMs: Date.now() - start,
          protocol: client.getProtocolVersion() === 2 ? 'AL/2' : 'AL/1.1',
          response: result,
        };
      } finally {
        await client.disconnect().catch(() => {});
      }
    }
  );

  mcp.tool(
    'afterlink_generate_snippet',
    {
      description: 'Generate production-ready AfterLink application, MCP server, typed client, TLS, cluster, Dockerfile, or Kubernetes manifests.',
      inputSchema: {
        type: 'object',
        required: ['template'],
        properties: {
          template: {
            type: 'string',
            enum: ['server', 'app-module', 'mcp-server', 'typed-client', 'tls', 'cluster', 'dockerfile', 'k8s'],
          },
          name: { type: 'string' },
          port: { type: 'integer' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => ({
      template: args.template,
      code: generateSnippet(args.template, args),
    })
  );

  mcp.tool(
    'afterlink_diagnose_error',
    {
      description: 'Look up an AfterLink error code or decode a raw hex frame header/packet.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Error code e.g. ROUTE_TIMEOUT, AUTH_REQUIRED, VALIDATION_ERROR' },
          frameHex: { type: 'string', description: 'Hex-encoded frame bytes to decode' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const out = {};
      if (args.code) {
        const ErrClass = errors.getErrorClassByCode(args.code);
        if (ErrClass) {
          const instance = new ErrClass('Diagnostic sample');
          out.errorInfo = {
            code: args.code,
            className: ErrClass.name,
            category: instance.category,
            httpStatus: instance.httpStatus,
          };
        } else {
          out.errorInfo = { code: args.code, known: false };
        }
      }

      if (args.frameHex) {
        const cleanHex = args.frameHex.replace(/\s+/g, '');
        const buf = Buffer.from(cleanHex, 'hex');
        const decoded = Frame.decodeAuto(buf);
        if (!decoded) {
          out.frame = { valid: false, reason: 'Incomplete or malformed AfterLink frame' };
        } else {
          let payloadPreview = null;
          try {
            payloadPreview = Serializer.decode(decoded.payload);
          } catch {
            payloadPreview = decoded.payload.toString('hex');
          }
          out.frame = {
            valid: true,
            type: FrameTypes.FRAME_TYPE_NAMES[decoded.type] || `0x${decoded.type.toString(16)}`,
            version: decoded.version || 1,
            flags: decoded.flags,
            priority: decoded.priority,
            routingKey: decoded.routingKey,
            messageId: decoded.messageId,
            payloadLength: decoded.payload.length,
            payload: payloadPreview,
          };
        }
      }

      return out;
    }
  );

  mcp.resource(
    'afterlink://guide/overview',
    {
      name: 'AfterLink Ecosystem Overview',
      description: 'Packages and capabilities in the AfterLink ecosystem',
      mimeType: 'text/markdown',
    },
    async () => `# AfterLink Ecosystem
- \`@afterlink/core\`: AL/1 (10B) & AL/2 (16B) binary frames, MessagePack serializer, compression, schema compiler, 22 typed errors, TcpClient.
- \`@afterlink/server\`: TCP/TLS server, Router, streaming (\`res.stream()\`), AL/2 priority/routingKey, JWT auth, rate-limiting, graceful shutdown, /__health, /metrics, OTel tracing, WS bridge.
- \`@afterlink/client\`: Auto-reconnect, \`client.stream()\`, retries, \`CircuitBreaker\`, \`ClientPool\`.
- \`@afterlink/app\`: \`createApp\`, \`createModule\`, \`defineRoute\`, \`defineConfig\`, \`createTypedClient\`, contract & TypeScript codegen.
- \`@afterlink/mcp\`: \`McpServer\`, \`McpClient\`, AL/2 + Stdio + Streamable HTTP transports, \`StdioToAfterLinkBridge\`, and \`createDevMcpServer\`.
`
  );

  mcp.resource(
    'afterlink://guide/production-checklist',
    {
      name: 'AfterLink Production Checklist',
      description: 'Checklist for deploying AfterLink services to production',
      mimeType: 'text/markdown',
    },
    async () => `# Production Checklist
1. Enable TLS (\`afterlinks://\`) with trusted CA/certs.
2. Enable JWT handshake auth (\`auth: { type: 'jwt', secret }\`) and route-level \`roles\`.
3. Enable token-bucket rate limiting (\`rateLimit\`) and per-route timeouts (\`timeout\`).
4. Enable \`metrics: { enabled: true }\` and \`tracing: { enabled: true, exporter: { type: 'otlp', endpoint } }\`.
5. Use \`logger: { format: 'json', level: 'info' }\` for structured redacted logs.
6. Call \`server.handleProcessSignals()\` or \`app.stop()\` for graceful connection draining.
7. Configure Kubernetes/Docker probes against \`/__health/live\` and \`/__health/ready\`.
`
  );

  return mcp;
}

module.exports = { createDevMcpServer, generateSnippet };
