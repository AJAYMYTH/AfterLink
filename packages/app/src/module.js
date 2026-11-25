const {
  errors: {
    AuthRequiredError,
    AuthInsufficientPermissionsError,
  },
} = require('@ajaymyth/core');

function normalizeRoutePath(prefix, name) {
  const parts = [];
  if (prefix) {
    const p = String(prefix).replace(/^\/+|\/+$/g, '');
    if (p) parts.push(p);
  }
  if (name) {
    const n = String(name).replace(/^\/+|\/+$/g, '');
    if (n) parts.push(n);
  }
  return parts.join('/');
}

function defineRoute(specOrHandler) {
  if (typeof specOrHandler === 'function') {
    return {
      handler: specOrHandler,
      description: '',
      tags: [],
      input: null,
      output: null,
      auth: false,
      roles: [],
      timeout: 0,
      rateLimit: null,
      streaming: false,
      ackPriority: false,
      mcp: null,
    };
  }
  if (!specOrHandler || typeof specOrHandler.handler !== 'function') {
    throw new TypeError('Route definition must provide a handler function');
  }
  return {
    description: '',
    tags: [],
    input: null,
    output: null,
    auth: false,
    roles: [],
    timeout: 0,
    rateLimit: null,
    streaming: false,
    ackPriority: false,
    mcp: null,
    ...specOrHandler,
    input: specOrHandler.input || specOrHandler.inputSchema || specOrHandler.schema || null,
    output: specOrHandler.output || specOrHandler.outputSchema || null,
  };
}

function requireAuth(message = 'Authentication required') {
  return async function authGuard(ctx, next) {
    if (!ctx.session || !ctx.session.user) {
      throw new AuthRequiredError(message, { requestId: ctx.requestId });
    }
    await next();
  };
}

function requireRoles(roles = []) {
  const required = Array.isArray(roles) ? roles : [roles];
  return async function rolesGuard(ctx, next) {
    if (!ctx.session || !ctx.session.user) {
      throw new AuthRequiredError('Authentication required', { requestId: ctx.requestId });
    }
    const userRoles = Array.isArray(ctx.session.user.roles)
      ? ctx.session.user.roles
      : ctx.session.user.role
        ? [ctx.session.user.role]
        : [];
    if (required.length > 0 && !required.some((r) => userRoles.includes(r))) {
      throw new AuthInsufficientPermissionsError(
        `Required role(s): ${required.join(', ')}`,
        { requestId: ctx.requestId }
      );
    }
    await next();
  };
}

class RouterModule {
  constructor(options = {}) {
    this.prefix = options.prefix || '';
    this.middlewares = [...(options.middlewares || [])];
    this.guards = [...(options.guards || [])];
    this.deps = { ...(options.deps || {}) };
    this._routes = [];
    this._children = [];
  }

  use(middleware) {
    if (typeof middleware !== 'function') {
      throw new TypeError('Middleware must be a function');
    }
    this.middlewares.push(middleware);
    return this;
  }

  guard(guardFn) {
    if (typeof guardFn !== 'function') {
      throw new TypeError('Guard must be a function');
    }
    this.guards.push(guardFn);
    return this;
  }

  route(name, specOrHandler) {
    const def = defineRoute(specOrHandler);
    this._routes.push({ name, def });
    return this;
  }

  stream(name, specOrHandler) {
    const def = defineRoute(specOrHandler);
    def.streaming = true;
    this._routes.push({ name, def });
    return this;
  }

  mount(prefixOrChild, maybeChild) {
    if (prefixOrChild instanceof RouterModule && !maybeChild) {
      this._children.push({ prefix: '', module: prefixOrChild });
    } else if (typeof prefixOrChild === 'string' && maybeChild instanceof RouterModule) {
      this._children.push({ prefix: prefixOrChild, module: maybeChild });
    } else {
      throw new TypeError('mount() expects (RouterModule) or (prefix, RouterModule)');
    }
    return this;
  }

  getRoutes(parentPrefix = '', parentMiddlewares = [], parentGuards = [], parentDeps = {}) {
    const fullPrefix = normalizeRoutePath(parentPrefix, this.prefix);
    const combinedMiddlewares = [...parentMiddlewares, ...this.middlewares];
    const combinedGuards = [...parentGuards, ...this.guards];
    const combinedDeps = { ...parentDeps, ...this.deps };

    const entries = [];
    for (const { name, def } of this._routes) {
      const fullRoute = normalizeRoutePath(fullPrefix, name);
      entries.push({
        route: fullRoute,
        def,
        middlewares: combinedMiddlewares,
        guards: combinedGuards,
        deps: combinedDeps,
      });
    }

    for (const child of this._children) {
      const childPrefix = normalizeRoutePath(fullPrefix, child.prefix);
      entries.push(
        ...child.module.getRoutes(childPrefix, combinedMiddlewares, combinedGuards, combinedDeps)
      );
    }

    return entries;
  }
}

function createModule(options = {}) {
  return new RouterModule(options);
}

module.exports = {
  RouterModule,
  createModule,
  defineRoute,
  requireAuth,
  requireRoles,
  normalizeRoutePath,
};
