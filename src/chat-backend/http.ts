import { ChatError, type ChatService } from './service';
import type { ChatContext } from './types';

export interface ChatRequest {
  method: string;
  /** Path below the package prefix, e.g. `/conversations/01J…/messages`. */
  path: string;
  query: Record<string, string | undefined>;
  body: unknown;
}

export interface ChatResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface RateLimitOptions {
  /** Sends (and other writes) per minute per user. Default 30. */
  sendsPerMinute?: number;
  /** Reads per minute per user. Default 120. */
  readsPerMinute?: number;
}

/** A fixed-window limiter kept in memory (one process). Pass `rateLimit: false` and use your own for several processes. */
export class MemoryRateLimiter {
  private hits = new Map<string, { window: number; n: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Seconds to wait, or 0 when allowed. */
  hit(key: string, perMinute: number): number {
    const t = this.now();
    const window = Math.floor(t / 60_000);
    const cur = this.hits.get(key);
    if (!cur || cur.window !== window) {
      if (this.hits.size > 50_000) this.hits.clear();
      this.hits.set(key, { window, n: 1 });
      return 0;
    }
    cur.n++;
    return cur.n > perMinute ? Math.ceil(((window + 1) * 60_000 - t) / 1000) : 0;
  }
}

type Handler = (svc: ChatService, ctx: ChatContext, p: string[], req: ChatRequest) => Promise<ChatResponse>;

const ok = (body: unknown, status = 200): ChatResponse => ({ status, body });
const SEG = '([^/]+)';

const ROUTES: Array<{ method: string; re: RegExp; write: boolean; run: Handler }> = [
  { method: 'GET', re: /^\/me$/, write: false, run: async (s, c) => ok(s.me(c)) },
  { method: 'GET', re: /^\/conversations$/, write: false, run: async (s, c, _p, r) => ok(await s.listConversations(c, r.query)) },
  {
    method: 'POST',
    re: /^\/conversations$/,
    write: true,
    run: async (s, c, _p, r) => {
      const { status, conversation } = await s.createConversation(c, r.body);
      return ok({ conversation }, status);
    },
  },
  { method: 'GET', re: new RegExp(`^/conversations/${SEG}$`), write: false, run: async (s, c, [id]) => ok({ conversation: await s.getConversation(c, id) }) },
  { method: 'PATCH', re: new RegExp(`^/conversations/${SEG}$`), write: true, run: async (s, c, [id], r) => ok({ conversation: await s.updateConversation(c, id, r.body) }) },
  { method: 'GET', re: new RegExp(`^/conversations/${SEG}/members$`), write: false, run: async (s, c, [id]) => ok(await s.listMembers(c, id)) },
  { method: 'POST', re: new RegExp(`^/conversations/${SEG}/members$`), write: true, run: async (s, c, [id], r) => ok(await s.addMember(c, id, r.body), 201) },
  {
    method: 'DELETE',
    re: new RegExp(`^/conversations/${SEG}/members/${SEG}$`),
    write: true,
    run: async (s, c, [id, user]) => {
      await s.removeMember(c, id, user);
      return { status: 204 };
    },
  },
  { method: 'GET', re: new RegExp(`^/conversations/${SEG}/messages$`), write: false, run: async (s, c, [id], r) => ok(await s.messages(c, id, r.query)) },
  {
    method: 'POST',
    re: new RegExp(`^/conversations/${SEG}/messages$`),
    write: true,
    run: async (s, c, [id], r) => {
      const { status, message } = await s.send(c, id, r.body);
      return ok({ message }, status);
    },
  },
  { method: 'PATCH', re: new RegExp(`^/conversations/${SEG}/messages/${SEG}$`), write: true, run: async (s, c, [id, seq], r) => ok({ message: await s.edit(c, id, seq, r.body) }) },
  { method: 'DELETE', re: new RegExp(`^/conversations/${SEG}/messages/${SEG}$`), write: true, run: async (s, c, [id, seq]) => ok({ message: await s.remove(c, id, seq) }) },
  {
    method: 'POST',
    re: new RegExp(`^/conversations/${SEG}/messages/${SEG}/reactions$`),
    write: true,
    run: async (s, c, [id, seq], r) => ok({ message: await s.react(c, id, seq, (r.body as { emoji?: unknown } | null)?.emoji, true) }),
  },
  {
    method: 'DELETE',
    re: new RegExp(`^/conversations/${SEG}/messages/${SEG}/reactions$`),
    write: true,
    run: async (s, c, [id, seq], r) => ok({ message: await s.react(c, id, seq, r.query.emoji ?? (r.body as { emoji?: unknown } | null)?.emoji, false) }),
  },
  { method: 'POST', re: new RegExp(`^/conversations/${SEG}/read$`), write: false, run: async (s, c, [id], r) => ok(await s.read(c, id, r.body)) },
  {
    method: 'POST',
    re: new RegExp(`^/conversations/${SEG}/typing$`),
    write: false,
    run: async (s, c, [id], r) => {
      await s.typing(c, id, r.body);
      return { status: 204 };
    },
  },
  { method: 'GET', re: new RegExp(`^/conversations/${SEG}/search$`), write: false, run: async (s, c, [id], r) => ok(await s.search(c, id, r.query.q)) },
];

/** Strips leading and trailing slashes without a regex (linear on any input). */
export function trimSlashes(p: string): string {
  let start = 0;
  let end = p.length;
  while (start < end && p.charCodeAt(start) === 47) start++;
  while (end > start && p.charCodeAt(end - 1) === 47) end--;
  return p.slice(start, end);
}

export function errorResponse(e: unknown): ChatResponse {
  if (e instanceof ChatError) return { status: e.status, body: e.toJSON(), headers: e.headers };
  return { status: 500, body: { error: { code: 'error', message: 'Something went wrong.' } } };
}

/** Routes one request (spec/openapi.yaml). `ctx` null → 401. */
export async function handleChatRequest(
  svc: ChatService,
  ctx: ChatContext | null,
  req: ChatRequest,
  options: { rateLimit?: RateLimitOptions | false; limiter?: MemoryRateLimiter; onError?: (e: unknown) => void } = {},
): Promise<ChatResponse> {
  const headers = { 'X-Hibira-Chat-Spec': '1.1' };
  const path = '/' + trimSlashes(req.path);
  const method = req.method.toUpperCase();
  const candidates = ROUTES.filter((r) => r.re.test(path));
  try {
    if (!candidates.length) throw new ChatError(404, 'not_found', 'No such route.');
    const route = candidates.find((r) => r.method === method);
    if (!route) throw new ChatError(405, 'invalid', 'Method not allowed.');
    if (!ctx) throw new ChatError(401, 'unauthenticated', 'Sign in first.');
    if (options.rateLimit !== false && options.limiter) {
      // Typing and read receipts are frequent: they count as reads.
      const per = route.write ? (options.rateLimit?.sendsPerMinute ?? 30) : (options.rateLimit?.readsPerMinute ?? 120);
      const wait = options.limiter.hit(`${ctx.tenant ?? ''}\u0000${ctx.user.id}\u0000${route.write ? 'w' : 'r'}`, per);
      if (wait > 0) throw new ChatError(429, 'rate_limited', 'Too many requests.', undefined, { 'Retry-After': String(wait) });
    }
    const params = path.match(route.re)!.slice(1).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
    const res = await route.run(svc, ctx, params, req);
    return { ...res, headers: { ...headers, ...(res.headers ?? {}) } };
  } catch (e) {
    if (!(e instanceof ChatError)) options.onError?.(e);
    const res = errorResponse(e);
    return { ...res, headers: { ...headers, ...(res.headers ?? {}) } };
  }
}
