import { type HibiraOptions, HibiraApiError, SignedClient, resolveOptions } from '../client';
import type { OutboxStore } from './store';
import type { OutboxRow } from './types';

/** Publishes one event to up to 100 channels. Throw to make the outbox retry. */
export type Publisher = (channels: string[], event: string, data: Record<string, unknown>) => Promise<void>;

/** Publishes through the Hibira Channels REST API (`POST /apps/{id}/events`). */
export function hibiraPublisher(options: HibiraOptions = {}): Publisher {
  const client = new SignedClient(resolveOptions(options));
  return async (channels, event, data) => {
    await client.request('POST', '/events', {}, { name: event, channels, data: JSON.stringify(data) });
  };
}

/** Ends a user's `pusher:signin` connections (`POST /apps/{id}/users/{user}/terminate_connections`). */
export function hibiraTerminator(options: HibiraOptions = {}): (userId: string) => Promise<void> {
  const client = new SignedClient(resolveOptions(options));
  return async (userId) => {
    await client.request('POST', `/users/${encodeURIComponent(userId)}/terminate_connections`, {}, {});
  };
}

export interface OutboxWorkerOptions {
  /** Rows per claim. Default 100. */
  batchSize?: number;
  /** Lease per claim, ms. Default 30 s. */
  leaseMs?: number;
  /** Attempts before a row is dead-lettered. Default 12. */
  maxAttempts?: number;
  /** Backoff base and cap, ms. Default 1 s ×2 up to 5 min, with jitter. */
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** Poll interval while idle, ms. Default 1000. */
  pollMs?: number;
  /** Published rows older than this are pruned by the worker, ms. Default 24 h; 0 turns pruning off. */
  pruneAfterMs?: number;
  /** Errors from publishing (no message content in them). Default: console.warn. */
  onError?: (error: unknown, row: Pick<OutboxRow, 'id' | 'channel' | 'event' | 'attempts'>) => void;
  now?: () => Date;
}

export function backoffMs(attempts: number, base = 1000, cap = 300_000, random: () => number = Math.random): number {
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempts - 1));
  return Math.round(exp / 2 + (exp / 2) * random());
}

function describeError(e: unknown): string {
  if (e instanceof HibiraApiError) return `HTTP ${e.status}`;
  if (e instanceof Error) return `${e.name}${(e as { code?: string }).code ? ` ${(e as { code?: string }).code}` : ''}`;
  return 'error';
}

/**
 * Publishes outbox hints at least once. Claims rows with a lease, groups rows
 * with the same event + payload into one multi-channel publish, retries with
 * exponential backoff and dead-letters after `maxAttempts`.
 */
export class OutboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = true;
  private again = false;
  private lastPrune = 0;
  private readonly o: Required<Omit<OutboxWorkerOptions, 'onError' | 'now'>> & Pick<OutboxWorkerOptions, 'onError'>;
  private readonly now: () => Date;

  constructor(
    readonly store: OutboxStore,
    readonly publish: Publisher,
    options: OutboxWorkerOptions = {},
  ) {
    this.o = {
      batchSize: options.batchSize ?? 100,
      leaseMs: options.leaseMs ?? 30_000,
      maxAttempts: options.maxAttempts ?? 12,
      backoffBaseMs: options.backoffBaseMs ?? 1000,
      backoffCapMs: options.backoffCapMs ?? 300_000,
      pollMs: options.pollMs ?? 1000,
      pruneAfterMs: options.pruneAfterMs ?? 86_400_000,
      onError: options.onError,
    };
    this.now = options.now ?? (() => new Date());
  }

  /** Claims and publishes one batch. */
  async runOnce(): Promise<{ published: number; failed: number }> {
    const now = this.now();
    const lease = new Date(now.getTime() + this.o.leaseMs);
    const rows = await this.store.claimOutbox(now, lease, this.o.batchSize);
    let published = 0;
    let failed = 0;
    const groups = new Map<string, OutboxRow[]>();
    for (const r of rows) {
      const key = r.event + '\u0000' + JSON.stringify(r.payload);
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += 100) {
        const chunk = group.slice(i, i + 100);
        try {
          await this.publish(
            chunk.map((r) => r.channel),
            chunk[0].event,
            chunk[0].payload,
          );
          await this.store.completeOutbox(
            chunk.map((r) => r.id),
            lease,
            this.now(),
          );
          published += chunk.length;
        } catch (e) {
          for (const r of chunk) {
            const attempts = r.attempts + 1;
            const dead = attempts >= this.o.maxAttempts;
            const at = new Date(this.now().getTime() + backoffMs(attempts, this.o.backoffBaseMs, this.o.backoffCapMs));
            await this.store.failOutbox(r.id, lease, { attempts, availableAt: at, error: describeError(e), dead, now: this.now() });
            failed++;
            (this.o.onError ?? ((err, row) => console.warn(`[hibira-chat] outbox #${row.id} ${row.event} on ${row.channel} failed (attempt ${row.attempts}): ${describeError(err)}`)))(e, {
              id: r.id,
              channel: r.channel,
              event: r.event,
              attempts,
            });
          }
        }
      }
    }
    if (this.o.pruneAfterMs > 0 && now.getTime() - this.lastPrune > 3_600_000) {
      this.lastPrune = now.getTime();
      await this.store.pruneOutbox(new Date(now.getTime() - this.o.pruneAfterMs));
    }
    return { published, failed };
  }

  /** Runs batches until the queue is empty. */
  async drain(): Promise<number> {
    let total = 0;
    for (;;) {
      const { published, failed } = await this.runOnce();
      total += published;
      if (published + failed < this.o.batchSize) return total;
    }
  }

  /** Polls in the background until `stop()`. */
  start(): this {
    if (!this.stopped) return this;
    this.stopped = false;
    this.schedule(0);
    return this;
  }

  /** Publishes soon (call after a commit). No-op when the worker is stopped. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), ms);
    this.timer.unref?.();
  }

  private tick() {
    this.timer = null;
    this.running = this.drain()
      .catch((e) => (this.o.onError ?? ((err) => console.warn(`[hibira-chat] outbox worker: ${describeError(err)}`)))(e, { id: 0, channel: '', event: '', attempts: 0 }))
      .finally(() => {
        this.running = null;
        const again = this.again;
        this.again = false;
        this.schedule(again ? 0 : this.o.pollMs);
      });
  }

  /** Stops polling and waits for the current batch. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }
}
