import { CompressionOptions, AfterLinkError } from '@ajaymyth/core/types/errors';

export interface RetryOptions {
  attempts?:    number;
  delayMs?:     number;
  maxDelayMs?:  number;
  retryOn?:     (err: Error, attempt: number) => boolean;
}

export interface CircuitBreakerOptions {
  enabled?:                   boolean;
  failureThreshold?:          number;
  resetTimeoutMs?:            number;
  halfOpenSuccessThreshold?:  number;
  shouldTrip?:                (err: Error) => boolean;
  onStateChange?:             (info: { from: string; to: string; failures: number }) => void;
}

export interface ClientOptions {
  autoReconnect?:         boolean;
  autoResubscribe?:       boolean;
  maxReconnectAttempts?:  number;
  reconnectDelay?:        number;
  reconnectMaxDelay?:     number;
  timeout?:               number;
  pingInterval?:          number;
  connectTimeout?:        number;
  protocolVersion?:       1 | 2;
  autoThrottle?:          boolean;
  auth?:                  string;
  retry?:                 RetryOptions;
  circuitBreaker?:        CircuitBreakerOptions | CircuitBreaker;
  tls?: {
    ca?:                  Buffer | string;
    rejectUnauthorized?:  boolean;
    minVersion?:          string;
  };
  compression?: CompressionOptions;
}

export interface RequestOptions {
  timeout?:      number;
  headers?:      Record<string, string>;
  priority?:     number;
  routingKey?:   string;
  routeRequest?: boolean;
  signal?:       AbortSignal;
  retry?:        RetryOptions;
}

export interface ReconnectInfo {
  attempt:  number;
  delay:    number;
}

export interface DisconnectInfo {
  graceful: boolean;
  reason?:  string;
  code?:    number;
}

export interface ClosingInfo {
  drainTimeout:  number;
  reason:        string;
}

export class AfterLinkClientStream<TChunk = unknown> implements AsyncIterable<TChunk> {
  readonly id: number;
  readonly meta: Record<string, unknown> | null;
  readonly summary: Record<string, unknown> | null;
  cancel(reason?: Error): void;
  collect(): Promise<{ meta: Record<string, unknown> | null; chunks: TChunk[]; summary: Record<string, unknown> | null }>;
  on(event: 'start', handler: (meta: Record<string, unknown>) => void): this;
  on(event: 'data', handler: (chunk: TChunk, envelope: Record<string, unknown>) => void): this;
  on(event: 'end', handler: (summary: Record<string, unknown> | null) => void): this;
  on(event: 'error', handler: (err: Error) => void): this;
  [Symbol.asyncIterator](): AsyncIterator<TChunk>;
}

export class CircuitBreaker {
  constructor(options?: CircuitBreakerOptions);
  execute<T>(fn: () => Promise<T>): Promise<T>;
  getState(): { state: string; failures: number; nextAttemptAt: number };
  reset(): void;
}

export class Client {
  constructor(url: string, options?: ClientOptions);

  connect():    Promise<Record<string, unknown>>;
  disconnect(): Promise<void>;
  isConnected(): boolean;

  request<TResponse = unknown>(route: string, payload?: unknown, options?: RequestOptions): Promise<TResponse>;
  stream<TChunk = unknown>(route: string, payload?: unknown, options?: RequestOptions): AfterLinkClientStream<TChunk>;
  openStream(route: string, payload?: unknown, options?: RequestOptions): {
    write(chunk: unknown): void;
    end(): void;
    waitForResponse(): Promise<unknown>;
  };

  subscribe(topic: string, handler: (data: unknown) => void):   Promise<void>;
  unsubscribe(topic: string):                                    void;
  publish(topic: string, data: unknown):                         void;

  on(event: 'connected',       handler: (ack: Record<string, unknown>) => void): this;
  on(event: 'disconnected',    handler: (info: DisconnectInfo) => void): this;
  on(event: 'reconnecting',    handler: (info: ReconnectInfo) => void): this;
  on(event: 'reconnected',     handler: () => void): this;
  on(event: 'server-closing',  handler: (info: ClosingInfo) => void): this;
  on(event: 'priority-ack',    handler: (ack: { messageId: number; priority: number; routingKey: string }) => void): this;
  on(event: 'error',           handler: (err: AfterLinkError) => void): this;
  on(event: 'message',         handler: (data: { topic: string; data: unknown }) => void): this;

  off(event: string, listener: (...args: unknown[]) => void): this;

  getInflightCount(): number;
  getSessionId(): string | null;
  isTLS(): boolean;
  getProtocolVersion(): 1 | 2;
  getCircuitBreakerState(): { state: string; failures: number; nextAttemptAt: number } | null;
}

export class ClientPool {
  constructor(url: string, options?: {
    size?: number;
    strategy?: 'round-robin' | 'least-inflight';
    clientOptions?: ClientOptions;
  });
  connect(): Promise<this>;
  disconnect(): Promise<void>;
  request<TResponse = unknown>(route: string, payload?: unknown, options?: RequestOptions): Promise<TResponse>;
  stream<TChunk = unknown>(route: string, payload?: unknown, options?: RequestOptions): AfterLinkClientStream<TChunk>;
  isConnected(): boolean;
  getStats(): { size: number; connected: number; inflight: number };
}

export function withRetry<T>(fn: (attempt: number) => Promise<T>, options?: RetryOptions & { signal?: AbortSignal }): Promise<T>;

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
