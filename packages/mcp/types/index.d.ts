import { ZodSchema } from 'zod';
import { Server, ServerOptions, StructuredLogger, MetricsRegistry, TracingManager } from '@ajaymyth/server';
import { Client, ClientOptions, RequestOptions } from '@ajaymyth/client';

export interface McpToolAnnotations {
  title?:           string;
  readOnlyHint?:    boolean;
  destructiveHint?: boolean;
  idempotentHint?:  boolean;
  openWorldHint?:   boolean;
}

export interface McpToolContext {
  toolName:   string;
  requestId:  string | number;
  sessionId:  string;
  session:    Record<string, unknown>;
  user:       Record<string, unknown> | null;
  signal:     AbortSignal;
  traceId:    string | null;
  log:        StructuredLogger;
  sendNotification(method: string, params?: Record<string, unknown>): void;
  progress(progress: number, total?: number, message?: string): void;
  notifyLog(level: string, data: unknown, loggerName?: string): void;
}

export interface McpToolSpec<TArgs = Record<string, unknown>, TOut = unknown> {
  description?:  string;
  inputSchema?:  ZodSchema<TArgs> | Record<string, unknown>;
  outputSchema?: ZodSchema<TOut> | Record<string, unknown>;
  annotations?:  McpToolAnnotations;
  timeout?:      number;
  auth?:         boolean;
  roles?:        string[];
  rateLimit?:    { requestsPerSecond: number; burstSize?: number };
  handler?:      (args: TArgs, ctx: McpToolContext) => Promise<TOut> | TOut;
}

export class McpServer {
  readonly name: string;
  readonly version: string;

  constructor(options?: {
    name?:                 string;
    version?:              string;
    instructions?:         string;
    defaultToolTimeoutMs?: number;
    logger?:               ServerOptions['logger'];
    metrics?:              MetricsRegistry | { enabled?: boolean; labels?: Record<string, string> };
    tracing?:              TracingManager | { enabled?: boolean; serviceName?: string };
    rateLimit?:            { enabled?: boolean; requestsPerSecond?: number; burstSize?: number };
    onToolCall?:           (info: Record<string, unknown>) => void;
  });

  tool<TArgs = Record<string, unknown>, TOut = unknown>(
    name: string,
    specOrSchemaOrHandler: McpToolSpec<TArgs, TOut> | ZodSchema<TArgs> | ((args: TArgs, ctx: McpToolContext) => Promise<TOut> | TOut),
    handler?: (args: TArgs, ctx: McpToolContext) => Promise<TOut> | TOut
  ): this;

  removeTool(name: string): boolean;

  resource(
    uriOrTemplate: string,
    specOrReader: Record<string, unknown> | ((uri: string, params: Record<string, string>, ctx: Record<string, unknown>) => Promise<unknown> | unknown),
    reader?: (uri: string, params: Record<string, string>, ctx: Record<string, unknown>) => Promise<unknown> | unknown
  ): this;

  notifyResourceUpdated(uri: string): Promise<void>;

  prompt(
    name: string,
    specOrHandler: Record<string, unknown> | ((args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown),
    handler?: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown
  ): this;

  fromAfterLinkServer(afterlinkServer: Server, options?: {
    prefix?:            string;
    include?:           Array<string | RegExp> | RegExp | ((route: string) => boolean);
    exclude?:           Array<string | RegExp> | RegExp | ((route: string) => boolean);
    readOnlyRoutes?:    Array<string | RegExp> | RegExp;
    destructiveRoutes?: Array<string | RegExp> | RegExp;
    mapName?:           (route: string) => string;
  }): this;

  handleJsonRpc(message: unknown, sessionContext?: Record<string, unknown>): Promise<unknown>;
  emitNotification(method: string, params?: Record<string, unknown>, targetSessionId?: string | null): Record<string, unknown>;
}

export class McpClient {
  constructor(urlOrClient: string | Client, options?: {
    prefix?:        string;
    clientOptions?: ClientOptions;
    headers?:       Record<string, string>;
  });

  connect(): Promise<Record<string, unknown>>;
  disconnect(): Promise<void>;
  initialize(clientInfo?: { name: string; version: string }): Promise<Record<string, unknown>>;
  ping(options?: RequestOptions): Promise<Record<string, unknown>>;
  listTools(options?: RequestOptions): Promise<{ tools: Array<Record<string, unknown>> }>;
  callTool(name: string, args?: Record<string, unknown>, options?: RequestOptions & { onProgress?: (p: Record<string, unknown>) => void }): Promise<Record<string, unknown>>;
  callToolStream(name: string, args?: Record<string, unknown>, options?: RequestOptions & { onProgress?: (p: Record<string, unknown>) => void }): Promise<Record<string, unknown>>;
  listResources(options?: RequestOptions): Promise<{ resources: Array<Record<string, unknown>> }>;
  listResourceTemplates(options?: RequestOptions): Promise<{ resourceTemplates: Array<Record<string, unknown>> }>;
  readResource(uri: string, options?: RequestOptions): Promise<{ contents: Array<Record<string, unknown>> }>;
  subscribeResource(uri: string, handler?: (params: Record<string, unknown>) => void): Promise<Record<string, unknown>>;
  unsubscribeResource(uri: string): Promise<Record<string, unknown>>;
  listPrompts(options?: RequestOptions): Promise<{ prompts: Array<Record<string, unknown>> }>;
  getPrompt(name: string, args?: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>>;
  onNotification(handler: (notification: Record<string, unknown>) => void): () => void;
}

export class StdioMcpTransport {
  constructor(mcpServer: McpServer, options?: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream; sessionId?: string });
  start(): this;
  stop(): void;
}

export class HttpMcpTransport {
  readonly port: number;
  constructor(mcpServer: McpServer, options?: { port?: number; host?: string; path?: string; healthPath?: string; auth?: (req: unknown) => Promise<unknown> | unknown; corsOrigin?: string });
  start(): Promise<this>;
  stop(): Promise<void>;
}

export class AfterLinkMcpServerTransport {
  readonly server: Server;
  constructor(mcpServer: McpServer, options?: { server?: Server; serverOptions?: Partial<ServerOptions>; prefix?: string });
  attach(): this;
  listen(port?: number): Promise<Server>;
  close(options?: { force?: boolean }): Promise<void>;
}

export class StdioToAfterLinkBridge {
  constructor(url: string, options?: { prefix?: string; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream; client?: Client; clientOptions?: ClientOptions });
  start(): Promise<this>;
  stop(): Promise<void>;
}

export function createDevMcpServer(options?: { workspaceDir?: string; name?: string; version?: string; logger?: ServerOptions['logger'] }): McpServer;
export function generateSnippet(template: string, opts?: { name?: string; port?: number }): string;
