const { Server } = require('@ajaymyth/server');
const { schema: { toJsonSchema, validateSchema } } = require('@ajaymyth/core');
const { RouterModule, defineRoute, normalizeRoutePath } = require('./module');

async function runChain(fns, ctx, finalFn) {
  let idx = 0;
  const next = async () => {
    if (idx >= fns.length) {
      return finalFn();
    }
    const fn = fns[idx++];
    if (fn.length >= 2) {
      return fn(ctx, next);
    }
    const ok = await fn(ctx);
    if (ok === false) {
      throw new Error('Guard rejected request');
    }
    return next();
  };
  return next();
}

function jsonSchemaToTs(schema) {
  if (!schema || typeof schema !== 'object') return 'unknown';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ') || 'unknown';
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map(jsonSchemaToTs).join(' | ') || 'unknown';
  }
  switch (schema.type) {
    case 'string': return 'string';
    case 'number':
    case 'integer': return 'number';
    case 'boolean': return 'boolean';
    case 'null': return 'null';
    case 'array':
      return `Array<${jsonSchemaToTs(schema.items || {})}>`;
    case 'object': {
      const props = schema.properties || {};
      const reqSet = new Set(schema.required || []);
      const keys = Object.keys(props);
      if (keys.length === 0) return 'Record<string, unknown>';
      const fields = keys.map((k) => {
        const opt = reqSet.has(k) ? '' : '?';
        return `${JSON.stringify(k)}${opt}: ${jsonSchemaToTs(props[k])}`;
      });
      return `{ ${fields.join('; ')} }`;
    }
    default:
      return 'unknown';
  }
}

class AfterLinkApp {
  constructor(options = {}) {
    this.name = options.name || 'afterlink-app';
    this.version = options.version || '1.0.0';
    this.config = options.config || {};
    this.deps = { ...(options.deps || {}) };

    const serverOptions = {
      ...(options.server || {}),
    };
    if (options.logger !== undefined && serverOptions.logger === undefined) {
      serverOptions.logger = options.logger;
    }

    this.server = options.serverInstance || new Server(serverOptions);
    this.logger = this.server.logger;
    this._rootModule = new RouterModule();
    this._registeredRoutes = [];
    this._hooks = {
      onStart: [],
      onReady: [],
      onError: [],
      onShutdown: [],
    };
    this._started = false;
    this._routesCompiled = false;

    if (options.hooks) {
      for (const hookName of Object.keys(this._hooks)) {
        if (typeof options.hooks[hookName] === 'function') {
          this._hooks[hookName].push(options.hooks[hookName]);
        }
      }
    }
  }

  provide(keyOrMap, value) {
    if (typeof keyOrMap === 'string') {
      this.deps[keyOrMap] = value;
    } else if (keyOrMap && typeof keyOrMap === 'object') {
      Object.assign(this.deps, keyOrMap);
    }
    return this;
  }

  use(middleware) {
    this._rootModule.use(middleware);
    return this;
  }

  guard(guardFn) {
    this._rootModule.guard(guardFn);
    return this;
  }

  module(prefixOrMod, maybeMod) {
    this._rootModule.mount(prefixOrMod, maybeMod);
    return this;
  }

  route(name, specOrHandler) {
    this._rootModule.route(name, specOrHandler);
    return this;
  }

  stream(name, specOrHandler) {
    this._rootModule.stream(name, specOrHandler);
    return this;
  }

  onStart(fn) {
    this._hooks.onStart.push(fn);
    return this;
  }

  onReady(fn) {
    this._hooks.onReady.push(fn);
    return this;
  }

  onError(fn) {
    this._hooks.onError.push(fn);
    return this;
  }

  onShutdown(fn) {
    this._hooks.onShutdown.push(fn);
    return this;
  }

  _compileRoutes() {
    if (this._routesCompiled) return;
    this._routesCompiled = true;

    const entries = this._rootModule.getRoutes('', [], [], this.deps);
    this._registeredRoutes = entries;

    for (const entry of entries) {
      const { route, def, middlewares, guards, deps } = entry;
      const chain = [...middlewares, ...guards];

      const wrappedHandler = async (req, res) => {
        const ctx = {
          route,
          body: req.body,
          input: req.body,
          headers: req.headers || {},
          session: req.session,
          user: req.session?.user || null,
          deps,
          config: this.config,
          log: req.log || this.logger,
          traceId: req.traceId || null,
          signal: req.signal,
          priority: req.priority,
          routingKey: req.routingKey,
          requestId: req.messageId,
          streamInput: req.stream || null,
          reply: (data) => res.send(data),
          stream: (meta) => res.stream(meta),
          error: (code, msg, details) => res.error(code, msg, details),
          publish: (topic, data) => this.server.publish(topic, data),
          req,
          res,
        };

        try {
          await runChain(chain, ctx, async () => {
            const result = await def.handler(ctx, res);
            if (result !== undefined) {
              const validatedOut = def.output
                ? validateSchema(def.output, result, req.messageId)
                : result;
              res.send(validatedOut);
            }
          });
        } catch (err) {
          for (const errHook of this._hooks.onError) {
            try {
              await errHook(err, ctx);
            } catch {
              // Never fail inside error hook
            }
          }
          throw err;
        }
      };

      const routeOpts = {
        description: def.description,
        tags: def.tags,
        auth: def.auth,
        roles: def.roles,
        timeout: def.timeout,
        rateLimit: def.rateLimit,
        streaming: def.streaming,
        ackPriority: def.ackPriority,
        outputSchema: def.output,
        mcp: def.mcp,
      };

      if (def.streaming) {
        this.server.onStream(route, wrappedHandler, def.input, routeOpts);
      } else {
        this.server.on(route, wrappedHandler, def.input, routeOpts);
      }
    }
  }

  async start(port) {
    this._compileRoutes();

    for (const fn of this._hooks.onStart) {
      await fn(this);
    }

    await this.server.listen(port);
    this._started = true;

    for (const fn of this._hooks.onReady) {
      await fn(this);
    }

    return this;
  }

  async stop(options = {}) {
    for (const fn of this._hooks.onShutdown) {
      try {
        await fn(this);
      } catch (err) {
        this.logger.error(`Shutdown hook error: ${err.message}`);
      }
    }
    await this.server.close(options);
    this._started = false;
  }

  getContract() {
    this._compileRoutes();
    return {
      name: this.name,
      version: this.version,
      routes: this._registeredRoutes.map(({ route, def }) => ({
        name: route,
        description: def.description || '',
        tags: def.tags || [],
        auth: Boolean(def.auth || (def.roles && def.roles.length > 0)),
        roles: def.roles || [],
        streaming: Boolean(def.streaming),
        timeout: def.timeout || 0,
        inputSchema: def.input ? toJsonSchema(def.input) : { type: 'object', properties: {} },
        outputSchema: def.output ? toJsonSchema(def.output) : null,
        mcp: def.mcp || null,
      })),
    };
  }

  generateClientTypes(interfaceName = 'AppRoutes') {
    const contract = this.getContract();
    const lines = [
      `// Generated by @ajaymyth/app`,
      `export interface ${interfaceName} {`,
    ];
    for (const r of contract.routes) {
      const inTs = jsonSchemaToTs(r.inputSchema);
      const outTs = r.outputSchema ? jsonSchemaToTs(r.outputSchema) : 'unknown';
      lines.push(`  ${JSON.stringify(r.name)}: { input: ${inTs}; output: ${outTs} };`);
    }
    lines.push(`}`);
    return lines.join('\n');
  }

  exposeMcp(mcpServerOrOptions) {
    this._compileRoutes();
    if (mcpServerOrOptions && typeof mcpServerOrOptions.fromAfterLinkServer === 'function') {
      return mcpServerOrOptions.fromAfterLinkServer(this.server);
    }
    const { McpServer } = require('@ajaymyth/mcp');
    const mcp = new McpServer({
      name: this.name,
      version: this.version,
      ...(mcpServerOrOptions || {}),
    });
    mcp.fromAfterLinkServer(this.server, mcpServerOrOptions);
    return mcp;
  }
}

function createApp(options = {}) {
  return new AfterLinkApp(options);
}

module.exports = {
  AfterLinkApp,
  createApp,
  normalizeRoutePath,
  defineRoute,
};
