import { CompressionOptions, CompressionAlgorithm } from '@ajaymyth/core';
import { AfterLinkError } from '@ajaymyth/core/types/errors';

// ─── Server Config ─────────────────────────────────────────────────────────

export interface TLSOptions {
  enabled:              boolean;
  key:                  Buffer | string;
  cert:                 Buffer | string;
  ca?:                  Buffer | string;
  rejectUnauthorized?:  boolean;
  minVersion?:          'TLSv1.2' | 'TLSv1.3';
}

export interface RateLimitOptions {
  enabled:                boolean;
  requestsPerSecond:      number;
  burstSize?:             number;
  closeAfterViolations?:  number;
  errorMessage?:          string;
  onLimited?:             (connection: ConnectionInfo) => void;
  perIP?: {
    enabled:            boolean;
    requestsPerSecond:  number;
    burstSize?:         number;
  };
}

export interface ShutdownOptions {
  drainTimeout?:    number;
  reason?:          string;
  notifyClients?:   boolean;
}

export interface BrowserBridgeOptions {
  enabled:   boolean;
  port:      number;
  path?:     string;
  cors?: {
    origins: string[] | '*';
  };
}

export interface HealthOptions {
  enabled?:    boolean;
  port?:       number;
  path?:       string;
  token?:      string;
  include?: {
    connections?:  boolean;
    memory?:       boolean;
    uptime?:       boolean;
    routes?:       boolean;
    rateLimit?:    boolean;
  };
}

export interface MetricsOptions {
  enabled?:  boolean;
  port?:     number | null;
  path?:     string;
  token?:    string | null;
  labels?:   Record<string, string>;
}

export interface TracingOptions {
  enabled?:         boolean;
  serviceName?:     string;
  serviceVersion?:  string;
  sampleRate?:      number;
  propagateContext?: boolean;
  exporter?: {
    type?:     'console' | 'otlp' | 'memory' | 'none';
    endpoint?: string;
    headers?:  Record<string, string>;
  };
}

export interface LoggerOptions {
  level?:   'debug' | 'info' | 'warn' | 'error' | 'silent';
  format?:  'pretty' | 'json';
  service?: string;
  redact?:  string[];
  sink?:    (level: string, line: string) => void;
}

export interface PrivateDeploymentOptions {
  /** Exact topic names and the service roles allowed to subscribe. */
  topics: Record<string, readonly string[]>;
}

export type RouteSchema<T = unknown> = { parse(value: unknown): T } |
  ((value: unknown) => T) | Record<string, unknown>;

export interface ServerOptions {
  port:            number;
  host?:           string;
  maxConnections?: number;
  requestTimeout?: number;
  tls?:            TLSOptions;
  compression?:    CompressionOptions;
  rateLimit?:      RateLimitOptions;
  shutdown?:       ShutdownOptions;
  browser?:        BrowserBridgeOptions;
  health?:         HealthOptions;
  metrics?:        MetricsOptions;
  tracing?:        TracingOptions;
  logger?:         boolean | LoggerOptions | StructuredLogger;
  privateDeployment?: PrivateDeploymentOptions;
  auth?: {
    type:    'jwt';
    secret:  string;
    issuer?: string;
    audience?: string;
  };
}

// ─── Request / Response ────────────────────────────────────────────────────

export interface SessionInfo {
  id:           string;
  userId?:      string;
  user?:        Record<string, unknown> | null;
  connectedAt:  string;
  compression:  CompressionAlgorithm;
  capabilities: string[];
}

export interface ConnectionInfo {
  remoteAddress: string;
  remotePort:    number;
  transport:     'tcp' | 'tls' | 'websocket';
  sessionId:     string;
}

export interface AfterLinkRequest<TBody = unknown> {
  route:      string;
  body:       TBody;
  messageId:  number;
  priority:   number;
  routingKey: string;
  session:    SessionInfo;
  connection: ConnectionInfo;
  headers:    Record<string, string>;
  signal:     AbortSignal;
  traceId:    string | null;
  log:        StructuredLogger | null;
  stream?:    AsyncIterable<unknown>;
}

export interface AfterLinkStream {
  write(chunk: unknown): void;
  end(summary?: unknown): void;
  error(code: string, message: string, details?: unknown): void;
  isEnded(): boolean;
  readonly seq: number;
}

export interface AfterLinkResponse {
  send(data: unknown): void;
  error(code: string, message: string, details?: unknown): void;
  stream(meta?: Record<string, unknown>): AfterLinkStream;
}

// ─── Route Options ─────────────────────────────────────────────────────────

export interface RouteOptions {
  compression?:  CompressionAlgorithm | false;
  rateLimit?:    Partial<RateLimitOptions> | false;
  timeout?:      number;
  auth?:         boolean;
  roles?:        string[];
  outputSchema?: RouteSchema | null;
  description?:  string;
  tags?:         string[];
  streaming?:    boolean;
  ackPriority?:  boolean;
  mcp?:          Record<string, unknown>;
}

export interface RouteDefinition {
  name:         string;
  schema:       RouteSchema | null;
  outputSchema: RouteSchema | null;
  description:  string;
  tags:         string[];
  auth:         boolean;
  roles:        string[];
  timeout:      number;
  streaming:    boolean;
  mcp:          Record<string, unknown> | null;
}

// ─── Middleware ─────────────────────────────────────────────────────────────

export type MiddlewareFunction<TBody = unknown> = (
  req:  AfterLinkRequest<TBody>,
  next: () => Promise<void>
) => Promise<void>;

// ─── Route Handler ─────────────────────────────────────────────────────────

export type RouteHandler<TBody = unknown> = (
  req:  AfterLinkRequest<TBody>,
  res:  AfterLinkResponse
) => unknown | Promise<unknown>;

// ─── Stats ─────────────────────────────────────────────────────────────────

export interface RouteStats {
  name:          string;
  totalCalls:    number;
  avgLatencyMs:  number;
  errorRate:     number;
}

export interface ServerStats {
  uptime:           number;
  connections:      number;
  maxConnections:   number;
  totalRequests:    number;
  requestsPerSec:   number;
  avgLatencyMs:     number;
  errorRate:        number;
  routes:           RouteStats[];
  rateLimit: {
    enabled:            boolean;
    requestsPerSecond?: number;
    burstSize?:         number;
  };
}

export interface ClosingInfo {
  activeConnections: number;
  activeRequests:    number;
  reason:            string;
}

// ─── Observability & Logging ───────────────────────────────────────────────

export class StructuredLogger {
  constructor(options?: LoggerOptions);
  child(bindings?: Record<string, unknown>): StructuredLogger;
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createLogger(options?: boolean | LoggerOptions | StructuredLogger): StructuredLogger;

export class MetricsRegistry {
  constructor(customLabels?: Record<string, string>);
  getMetricsText(): string;
  startServer(port?: number, path?: string, authToken?: string | null): Promise<void>;
  close(): Promise<void>;
  recordRequest(route: string, durationSec: number, status: 'success' | 'error', errorCode?: string): void;
  recordConnection(transport: string, delta: number): void;
  recordRefusedConnection(reason: string): void;
  recordPubSubMessage(topic: string): void;
  recordPriority(priority: number, label: string): void;
  recordRoutingKey(routingKey: string): void;
}

export class Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  name: string;
  kind: string;
  attributes: Record<string, unknown>;
  status: 'OK' | 'ERROR';
  setAttribute(key: string, value: unknown): this;
  setStatus(status: 'OK' | 'ERROR'): this;
  end(): void;
}

export class TracingManager {
  constructor(config?: TracingOptions);
  startSpan(name: string, attributes?: Record<string, unknown>, kind?: string): Span;
  runWithSpan<T>(span: Span, fn: () => T): T;
  getActiveSpan(): Span | null;
  getActiveTraceId(): string | null;
}

export function createTracingMiddleware(tracingManager: TracingManager): MiddlewareFunction;

// ─── Router & Server Classes ───────────────────────────────────────────────

export class Router {
  constructor(options?: { logger?: StructuredLogger; metrics?: MetricsRegistry; tracing?: TracingManager; defaultTimeout?: number });
  register<TBody = unknown>(route: string, handler: RouteHandler<TBody>, schema?: RouteSchema<TBody> | null, options?: RouteOptions): void;
  getRouteDefinitions(): RouteDefinition[];
  addMiddleware(middleware: MiddlewareFunction): void;
  publish(topic: string, data: unknown): void;
}

export class Server {
  readonly router: Router;
  readonly logger: StructuredLogger;
  readonly metrics: MetricsRegistry | null;
  readonly tracing: TracingManager | null;

  constructor(options: ServerOptions);

  on<TBody = unknown>(
    route:    string,
    handler:  RouteHandler<TBody>,
    schema?:  RouteSchema<TBody> | null,
    options?: RouteOptions
  ): this;

  onStream<TBody = unknown>(
    route:    string,
    handler:  RouteHandler<TBody>,
    schema?:  RouteSchema<TBody> | null,
    options?: RouteOptions
  ): this;

  use(middleware: MiddlewareFunction): this;

  publish(topic: string, data: unknown): this;

  listen(port?: number): Promise<this>;
  close(options?: { force?: boolean }): Promise<void>;

  handleProcessSignals(): this;

  getConnectionCount(): number;
  getRouteCount():      number;
  getRoutes():          RouteDefinition[];
  getMetricsText():     string;
  getStats():           ServerStats;
  isListening():        boolean;
  isTLS():              boolean;

  on(event: 'listening',  handler: () => void): this;
  on(event: 'connection', handler: (info: ConnectionInfo) => void): this;
  on(event: 'closing',    handler: (info: ClosingInfo) => void): this;
  on(event: 'drained',    handler: (info: { timedOut: boolean }) => void): this;
  on(event: 'closed',     handler: () => void): this;
  on(event: 'error',      handler: (err: AfterLinkError) => void): this;

  off(event: string, listener: (...args: unknown[]) => void): this;
}

// ─── TLS Utilities ─────────────────────────────────────────────────────────

export function generateDevCerts(options?: {
  commonName?: string;
}): Promise<{ key: Buffer; cert: Buffer }>;

// ─── Error Re-exports ──────────────────────────────────────────────────────

export {
  AfterLinkError,
  ProtocolError,
  InvalidFrameError,
  UnsupportedVersionError,
  MalformedPayloadError,
  UnknownFrameTypeError,
  AuthError,
  AuthRequiredError,
  AuthFailedError,
  AuthExpiredError,
  AuthInsufficientPermissionsError,
  RouteError,
  RouteNotFoundError,
  RouteHandlerError,
  RouteTimeoutError,
  ValidationError,
  RateLimitError,
  ConnectionError,
  ConnectionRefusedError,
  ConnectionTimeoutError,
  ConnectionResetError,
  TLSHandshakeFailedError,
  TLSCertInvalidError,
  ServerError,
  InternalServerErrorError,
  ServerShuttingDownError,
  CompressionError,
  DecompressionFailedError,
  CompressionAlgorithmUnsupportedError,
} from '@ajaymyth/core/types/errors';
