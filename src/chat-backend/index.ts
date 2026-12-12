import type { Kysely } from 'kysely';
import { type HibiraOptions, resolveOptions } from '../client';
import { type ChatRequest, type ChatResponse, MemoryRateLimiter, type RateLimitOptions, errorResponse, handleChatRequest } from './http';
import { OutboxWorker, type OutboxWorkerOptions, type Publisher, hibiraPublisher, hibiraTerminator } from './outbox';
import { type Dialect, detectDialect, migrateChat } from './schema';
import { ChatError, ChatService, type ChatServiceOptions } from './service';
import { type ChatStore, KyselyChatStore } from './store';
import type { ChatContext, ChatUser } from './types';

export * from './http';
export * from './outbox';
export * from './schema';
export * from './service';
export * from './store';
export * from './types';
export { ulid } from './ulid';
export { chatDdl } from './cli';

type Awaitable<T> = T | Promise<T>;

export interface ChatBackendOptions<Req = any> extends Omit<ChatServiceOptions, 'onCommitted' | 'publishEphemeral' | 'credentials' | 'onMemberRemoved'> {
  /** The app's Kysely instance (PostgreSQL, MySQL/MariaDB or SQLite). Or pass `store`. */
  db?: Kysely<any>;
  /** Your own ChatStore implementation instead of the Kysely one. */
  store?: ChatStore;
  /** Table prefix. Default `chat_`. */
  tablePrefix?: string;
  dialect?: Dialect;
  /** The signed-in user of a request, from the app's own auth. null → 401. */
  resolveUser: (req: Req) => Awaitable<ChatUser | null | undefined>;
  /** The request's tenant, if the app has tenants. Every query is scoped by it. */
  resolveTenant?: (req: Req, user: ChatUser) => Awaitable<string | null | undefined>;
  /** Hibira app credentials. Default: HIBIRA_APP_ID, HIBIRA_KEY, HIBIRA_SECRET, HIBIRA_HOST. */
  hibira?: HibiraOptions;
  /** Publishes outbox hints. Default: the Hibira REST API with `hibira` credentials. */
  publisher?: Publisher;
  /**
   * Run the outbox worker in this process. Default true. Set false when a
   * separate `hibira-chat outbox:work` process (or several) publishes.
   */
  worker?: boolean | OutboxWorkerOptions;
  /** Per-user limits. Default 30 writes and 120 reads per minute; false turns it off. */
  rateLimit?: RateLimitOptions | false;
  /** After removing a member, end their `pusher:signin` connections. Default false. */
  terminateConnectionsOnRemove?: boolean;
  /** Unexpected errors (never with message bodies). Default console.error. */
  onError?: (error: unknown) => void;
}

/** Minimal shapes so the package does not depend on express or fastify. */
interface ExpressLikeRequest {
  method: string;
  path?: string;
  url: string;
  originalUrl?: string;
  body?: unknown;
  on?: (...args: any[]) => any;
  [k: string]: any;
}
interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  setHeader(name: string, value: string): unknown;
  json?(body: unknown): unknown;
  end(body?: string): unknown;
}

async function readBody(req: ExpressLikeRequest): Promise<unknown> {
  if (req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) return parse(req.body.toString('utf8'), req);
    if (typeof req.body === 'string') return parse(req.body, req);
    return req.body;
  }
  if (typeof (req as any)[Symbol.asyncIterator] !== 'function' || req.readableEnded) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as any) {
    size += c.length;
    if (size > 1_000_000) throw new ChatError(413, 'too_large', 'Request body is too large.');
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return parse(Buffer.concat(chunks).toString('utf8'), req);
}

function parse(text: string, req: ExpressLikeRequest): unknown {
  if (!text.trim()) return undefined;
  const type = String(req.headers?.['content-type'] ?? '');
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    throw new ChatError(400, 'invalid', 'The body is not valid JSON.');
  }
}

function queryOf(url: string): Record<string, string> {
  const i = url.indexOf('?');
  return i < 0 ? {} : Object.fromEntries(new URLSearchParams(url.slice(i + 1)));
}

function send(res: ExpressLikeResponse, r: ChatResponse) {
  for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
  res.status(r.status);
  if (r.body === undefined || r.status === 204) return res.end();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.end(JSON.stringify(r.body));
}

export interface ChatBackend<Req = any> {
  readonly service: ChatService;
  readonly store: ChatStore;
  /** The in-process outbox worker (null when `worker: false`). */
  readonly worker: OutboxWorker | null;
  /** A worker over the same store, for a separate process (`hibira-chat outbox:work`). */
  createWorker(options?: OutboxWorkerOptions): OutboxWorker;
  /** Creates or updates the chat tables (Kysely store only). */
  migrate(): Promise<string[]>;
  /** The request's user and tenant, or null. */
  context(req: Req): Promise<ChatContext | null>;
  /** Handles one request in the framework-neutral shape. */
  handle(ctx: ChatContext | null, req: ChatRequest): Promise<ChatResponse>;
  /** Express (4/5) router-style middleware: `app.use('/api/chat', chat.express())`. */
  express(): (req: ExpressLikeRequest, res: ExpressLikeResponse, next: (err?: unknown) => void) => void;
  /** Express middleware for channel auth: `app.post('/broadcasting/auth', chat.expressChannelAuth())`. Answers 403 for chat channels the user may not join and calls `next()` for other channels. */
  expressChannelAuth(): (req: ExpressLikeRequest, res: ExpressLikeResponse, next: (err?: unknown) => void) => void;
  /** Fastify plugin: `app.register(chat.fastify(), { prefix: '/api/chat' })`. */
  fastify(): (instance: any, opts?: unknown) => Promise<void>;
  /** Fastify route handler for channel auth: `app.post('/broadcasting/auth', chat.fastifyChannelAuth())`. */
  fastifyChannelAuth(): (request: any, reply: any) => Promise<unknown>;
  /** Stops the worker. */
  close(): Promise<void>;
}

/**
 * Customer-managed Hibira Chat on the app's own database: messages,
 * conversations and members live in your tables; Hibira carries only hints
 * (`seq`, `rev`, user IDs) on private channels.
 */
export function createChatBackend<Req = any>(options: ChatBackendOptions<Req>): ChatBackend<Req> {
  if (!options.store && !options.db) throw new TypeError('createChatBackend: pass `db` (a Kysely instance) or `store`');
  const store = options.store ?? new KyselyChatStore(options.db!, { tablePrefix: options.tablePrefix, dialect: options.dialect });
  const hibira = resolveOptions(options.hibira ?? {});
  const publisher = options.publisher ?? hibiraPublisher(options.hibira ?? {});
  const terminate = options.terminateConnectionsOnRemove ? hibiraTerminator(options.hibira ?? {}) : null;
  const onError = options.onError ?? ((e: unknown) => console.error('[hibira-chat]', e instanceof Error ? `${e.name}: ${e.message}` : e));
  const workerOptions = typeof options.worker === 'object' ? options.worker : {};
  const worker = options.worker === false ? null : new OutboxWorker(store, publisher, workerOptions);
  // Started on the first request (not at construction, so it never polls before the tables exist).
  let started = false;
  const ensureWorker = () => {
    if (worker && !started) {
      started = true;
      worker.start();
    }
  };
  const limiter = options.rateLimit === false ? undefined : new MemoryRateLimiter();

  const service = new ChatService(store, {
    ...options,
    credentials: { key: hibira.key, secret: hibira.secret },
    onCommitted: () => {
      ensureWorker();
      worker?.kick();
    },
    publishEphemeral: async (channel, event, data) => {
      try {
        await publisher([channel], event, data);
      } catch (e) {
        onError(e); // typing is ephemeral: never retried, never stored
      }
    },
    onMemberRemoved: terminate
      ? async (_c, user) => {
          try {
            await terminate(user);
          } catch (e) {
            onError(e);
          }
        }
      : undefined,
  });

  const context = async (req: Req): Promise<ChatContext | null> => {
    const user = await options.resolveUser(req);
    if (!user || user.id === undefined || user.id === null || user.id === '') return null;
    const u: ChatUser = { ...user, id: String(user.id) };
    if (u.id.length > 64) throw new ChatError(500, 'error', 'User IDs must be at most 64 characters.');
    if (!options.resolveTenant) return { user: u };
    return { user: u, tenant: (await options.resolveTenant(req, u)) ?? null };
  };

  const handle = (ctx: ChatContext | null, req: ChatRequest) => {
    ensureWorker();
    return handleChatRequest(service, ctx, req, { rateLimit: options.rateLimit, limiter, onError });
  };

  const channelAuth = async (req: Req, fields: Record<string, unknown>): Promise<ChatResponse | null> => {
    const channel = String(fields.channel_name ?? '');
    if (!channel.startsWith('private-chat.') && !channel.startsWith('private-chat-user.')) return null;
    try {
      const ctx = await context(req);
      if (!ctx) throw new ChatError(403, 'forbidden', 'Sign in first.');
      if (limiter && options.rateLimit !== false) {
        const wait = limiter.hit(`${ctx.tenant ?? ''}\u0000${ctx.user.id}\u0000r`, options.rateLimit?.readsPerMinute ?? 120);
        if (wait > 0) throw new ChatError(429, 'rate_limited', 'Too many requests.', undefined, { 'Retry-After': String(wait) });
      }
      return { status: 200, body: await service.authorizeChannel(ctx, String(fields.socket_id ?? ''), channel) };
    } catch (e) {
      if (!(e instanceof ChatError)) onError(e);
      return errorResponse(e);
    }
  };

  return {
    service,
    store,
    worker,
    createWorker: (o) => new OutboxWorker(store, publisher, o),
    migrate: () => {
      if (!options.db) throw new Error('migrate() needs the Kysely `db`');
      return migrateChat(options.db, { tablePrefix: options.tablePrefix, dialect: options.dialect ?? detectDialect(options.db) }).then((r) => {
        ensureWorker();
        return r;
      });
    },
    context,
    handle,
    express() {
      return (req, res, next) => {
        (async () => {
          const url = req.url ?? '/';
          const path = req.path ?? url.split('?')[0];
          let body: unknown;
          try {
            body = ['GET', 'HEAD'].includes(req.method.toUpperCase()) ? undefined : await readBody(req);
          } catch (e) {
            return send(res, errorResponse(e));
          }
          let ctx: ChatContext | null;
          try {
            ctx = await context(req as Req);
          } catch (e) {
            onError(e);
            return send(res, errorResponse(e));
          }
          send(res, await handle(ctx, { method: req.method, path, query: queryOf(url), body }));
        })().catch(next);
      };
    },
    expressChannelAuth() {
      return (req, res, next) => {
        (async () => {
          const body = (await readBody(req)) as Record<string, unknown> | undefined;
          const r = await channelAuth(req as Req, body ?? {});
          if (!r) {
            if (req.body === undefined && body !== undefined) req.body = body;
            return next();
          }
          send(res, r);
        })().catch(next);
      };
    },
    fastify() {
      const plugin = async (instance: any) => {
        const route = async (request: any, reply: any) => {
          const url: string = request.url ?? '/';
          const prefix: string = instance.prefix ?? '';
          let path = url.split('?')[0];
          if (prefix && path.startsWith(prefix)) path = path.slice(prefix.length);
          let ctx: ChatContext | null;
          try {
            ctx = await context(request as Req);
          } catch (e) {
            onError(e);
            const r = errorResponse(e);
            return reply.code(r.status).send(r.body);
          }
          let body = request.body;
          if (typeof body === 'string' || Buffer.isBuffer(body)) {
            try {
              body = parse(body.toString(), request);
            } catch (e) {
              const r = errorResponse(e);
              return reply.code(r.status).send(r.body);
            }
          }
          const r = await handle(ctx, { method: request.method, path, query: queryOf(url), body });
          reply.code(r.status);
          for (const [k, v] of Object.entries(r.headers ?? {})) reply.header(k, v);
          return r.status === 204 || r.body === undefined ? reply.send() : reply.send(r.body);
        };
        instance.route({ method: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT'], url: '/*', handler: route });
      };
      // Keep the prefix (no fastify-plugin encapsulation skip needed).
      return plugin;
    },
    fastifyChannelAuth() {
      return async (request: any, reply: any) => {
        let fields = request.body;
        if (typeof fields === 'string') fields = Object.fromEntries(new URLSearchParams(fields));
        const r = await channelAuth(request as Req, fields ?? {});
        if (!r) return reply.code(403).send({ error: { code: 'forbidden', message: 'Not a chat channel.' } });
        return reply.code(r.status).send(r.body);
      };
    },
    close: async () => {
      await worker?.stop();
    },
  };
}
