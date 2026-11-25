import { ZodSchema } from 'zod';
import { Server, ServerOptions, StructuredLogger, AfterLinkStream } from '@ajaymyth/server';
import { Client, ClientOptions, ClientPool, RequestOptions, AfterLinkClientStream } from '@ajaymyth/client';

export interface ConfigFieldSpec {
  type:      'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'url' | 'json';
  default?:  unknown;
  required?: boolean;
  secret?:   boolean;
  env?:      string;
  min?:      number;
  max?:      number;
  values?:   string[];
}

export function defineConfig<T extends Record<string, unknown>>(
  schema: ZodSchema<T> | Record<string, ConfigFieldSpec | unknown>,
  env?: Record<string, string | undefined>
): Readonly<T> & { toSafeJSON(): Record<string, unknown> };

export interface RouteContext<TInput = unknown, TDeps = Record<string, unknown>> {
  route:      string;
  body:       TInput;
  input:      TInput;
  headers:    Record<string, string>;
  session:    Record<string, unknown>;
  user:       Record<string, unknown> | null;
  deps:       TDeps;
  config:     Record<string, unknown>;
  log:        StructuredLogger;
  traceId:    string | null;
  signal:     AbortSignal;
  priority:   number;
  routingKey: string;
  requestId:  number;
  streamInput: AsyncIterable<unknown> | null;
  reply(data: unknown): void;
  stream(meta?: Record<string, unknown>): AfterLinkStream;
  error(code: string, message: string, details?: unknown): void;
  publish(topic: string, data: unknown): void;
}

export interface RouteSpec<TInput = unknown, TOutput = unknown> {
  description?: string;
  tags?:        string[];
  input?:       ZodSchema<TInput> | Record<string, unknown> | null;
  output?:      ZodSchema<TOutput> | Record<string, unknown> | null;
  auth?:        boolean;
  roles?:       string[];
  timeout?:     number;
  rateLimit?:   { enabled?: boolean; requestsPerSecond: number; burstSize?: number };
  streaming?:   boolean;
  ackPriority?: boolean;
  mcp?:         Record<string, unknown> | false | null;
  handler:      (ctx: RouteContext<TInput>) => TOutput | Promise<TOutput> | void | Promise<void>;
}

export type AppMiddleware = (ctx: RouteContext, next: () => Promise<void>) => Promise<void> | void;

export function defineRoute<TInput = unknown, TOutput = unknown>(
  spec: RouteSpec<TInput, TOutput> | RouteSpec<TInput, TOutput>['handler']
): RouteSpec<TInput, TOutput>;

export function requireAuth(message?: string): AppMiddleware;
export function requireRoles(roles: string[] | string): AppMiddleware;

export class RouterModule {
  constructor(options?: { prefix?: string; middlewares?: AppMiddleware[]; guards?: AppMiddleware[]; deps?: Record<string, unknown> });
  use(middleware: AppMiddleware): this;
  guard(guardFn: AppMiddleware): this;
  route<TInput = unknown, TOutput = unknown>(name: string, spec: RouteSpec<TInput, TOutput> | RouteSpec<TInput, TOutput>['handler']): this;
  stream<TInput = unknown>(name: string, spec: RouteSpec<TInput, unknown> | RouteSpec<TInput, unknown>['handler']): this;
  mount(prefix: string, child: RouterModule): this;
  mount(child: RouterModule): this;
}

export function createModule(options?: { prefix?: string; middlewares?: AppMiddleware[]; guards?: AppMiddleware[]; deps?: Record<string, unknown> }): RouterModule;

export interface AppContractRoute {
  name:         string;
  description:  string;
  tags:         string[];
  auth:         boolean;
  roles:        string[];
  streaming:    boolean;
  timeout:      number;
  inputSchema:  Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  mcp:          Record<string, unknown> | null;
}

export interface AppContract {
  name:    string;
  version: string;
  routes:  AppContractRoute[];
}

export class AfterLinkApp {
  readonly name:   string;
  readonly version: string;
  readonly server: Server;
  readonly logger: StructuredLogger;
  readonly config: Record<string, unknown>;
  readonly deps:   Record<string, unknown>;

  constructor(options?: {
    name?:           string;
    version?:        string;
    server?:         Partial<ServerOptions>;
    serverInstance?: Server;
    config?:         Record<string, unknown>;
    deps?:           Record<string, unknown>;
    logger?:         ServerOptions['logger'];
  });

  provide(key: string | Record<string, unknown>, value?: unknown): this;
  use(middleware: AppMiddleware): this;
  guard(guardFn: AppMiddleware): this;
  module(prefix: string, mod: RouterModule): this;
  module(mod: RouterModule): this;
  route<TInput = unknown, TOutput = unknown>(name: string, spec: RouteSpec<TInput, TOutput> | RouteSpec<TInput, TOutput>['handler']): this;
  stream<TInput = unknown>(name: string, spec: RouteSpec<TInput, unknown> | RouteSpec<TInput, unknown>['handler']): this;
  onStart(fn: (app: this) => Promise<void> | void): this;
  onReady(fn: (app: this) => Promise<void> | void): this;
  onError(fn: (err: Error, ctx: RouteContext) => Promise<void> | void): this;
  onShutdown(fn: (app: this) => Promise<void> | void): this;
  start(port?: number): Promise<this>;
  stop(options?: { force?: boolean }): Promise<void>;
  getContract(): AppContract;
  generateClientTypes(interfaceName?: string): string;
}

export function createApp(options?: ConstructorParameters<typeof AfterLinkApp>[0]): AfterLinkApp;

export function createTypedClient<TRoutes = Record<string, unknown>>(
  clientOrUrl: Client | ClientPool | string,
  options?: {
    clientOptions?:  ClientOptions;
    contract?:       AppContract;
    validateInput?:  boolean;
    validateOutput?: boolean;
  }
): TRoutes & {
  $client:      Client | ClientPool;
  $connect:     () => Promise<unknown>;
  $disconnect:  () => Promise<void>;
  $call:        (route: string, body?: unknown, opts?: RequestOptions) => Promise<unknown>;
  $stream:      (route: string, body?: unknown, opts?: RequestOptions) => AfterLinkClientStream;
  $subscribe:   (topic: string, handler: (data: unknown) => void) => Promise<void>;
  $unsubscribe: (topic: string) => void;
  $publish:     (topic: string, data: unknown) => void;
  $contract:    AppContract | null;
};
