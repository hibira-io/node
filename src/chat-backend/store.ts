import { type Kysely, type Transaction, sql } from 'kysely';
import { type ChatTables, type Dialect, chatTables, detectDialect } from './schema';
import type { ConversationRow, MemberRow, MessageRow, OutboxHint, OutboxRow, ReactionRow } from './types';

/** `undefined` = no tenant resolver (unscoped); a string or null = scope to that tenant. */
export type TenantScope = string | null | undefined;

export interface ListCursor {
  at: string;
  id: string;
}

/** Reads the chat service needs. Every method is scoped to one conversation or one user. */
export interface ChatReader {
  findConversation(id: string, tenant: TenantScope): Promise<ConversationRow | null>;
  findDirect(directKey: string): Promise<ConversationRow | null>;
  findMember(conversationId: string, userId: string): Promise<MemberRow | null>;
  listMembers(conversationIds: string[]): Promise<MemberRow[]>;
  listConversations(
    userId: string,
    tenant: TenantScope,
    options: { limit: number; cursor: ListCursor | null; archived: boolean },
  ): Promise<Array<{ conversation: ConversationRow; member: MemberRow }>>;
  unreadCounts(userId: string, conversationIds: string[]): Promise<Map<string, number>>;
  messagesAfter(conversationId: string, after: number, limit: number): Promise<MessageRow[]>;
  messagesBefore(conversationId: string, before: number, limit: number): Promise<MessageRow[]>;
  changes(conversationId: string, maxSeq: number, sinceRev: number, limit: number): Promise<MessageRow[]>;
  messageBySeq(conversationId: string, seq: number): Promise<MessageRow | null>;
  messageByClientId(conversationId: string, senderId: string, clientId: string): Promise<MessageRow | null>;
  reactions(messageIds: string[]): Promise<ReactionRow[]>;
  search(conversationId: string, query: string, limit: number): Promise<MessageRow[]>;
}

/** Writes, always inside `ChatStore.transaction()`. */
export interface ChatWriter extends ChatReader {
  /** Locks the conversation row until the transaction ends (SELECT … FOR UPDATE where the database has it). Must be the first statement. */
  lockConversation(id: string): Promise<ConversationRow | null>;
  insertConversation(row: ConversationRow): Promise<void>;
  updateConversation(id: string, patch: Partial<ConversationRow>): Promise<void>;
  insertMember(row: MemberRow): Promise<void>;
  updateMember(conversationId: string, userId: string, patch: Partial<MemberRow>): Promise<void>;
  insertMessage(row: MessageRow): Promise<void>;
  updateMessage(id: string, patch: Partial<MessageRow>): Promise<void>;
  addReaction(row: ReactionRow): Promise<void>;
  removeReaction(messageId: string, userId: string, emoji: string): Promise<number>;
  clearReactions(messageId: string): Promise<void>;
  /** Writes hints to the outbox, in the same transaction as the change. */
  enqueue(hints: OutboxHint[], now: Date): Promise<void>;
}

export interface OutboxStats {
  pending: number;
  dead: number;
  oldest_pending_at: string | null;
}

/** The outbox queue. Claims use a lease so two workers never publish a row at the same time. */
export interface OutboxStore {
  claimOutbox(now: Date, leaseUntil: Date, limit: number): Promise<OutboxRow[]>;
  completeOutbox(ids: number[], leaseUntil: Date, now: Date): Promise<void>;
  failOutbox(id: number, leaseUntil: Date, fields: { attempts: number; availableAt: Date; error: string; dead: boolean; now: Date }): Promise<void>;
  outboxStats(): Promise<OutboxStats>;
  pruneOutbox(publishedBefore: Date): Promise<number>;
  retryDead(now: Date): Promise<number>;
}

/** Persistence for customer-managed chat. `KyselyChatStore` is the SQL implementation; write your own for another data layer. */
export interface ChatStore extends ChatReader, OutboxStore {
  transaction<T>(fn: (tx: ChatWriter) => Promise<T>): Promise<T>;
  /** Unique-constraint violations (a duplicate direct conversation, a raced client_id). */
  isUniqueViolation(error: unknown): boolean;
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export interface KyselyChatStoreOptions {
  tablePrefix?: string;
  dialect?: Dialect;
}

/**
 * The SQL store on Kysely: PostgreSQL, MySQL/MariaDB and SQLite, on the
 * app's own database connection. Pass the app's Kysely instance.
 */
export class KyselyChatStore implements ChatStore {
  readonly t: ChatTables;
  readonly dialect: Dialect;

  constructor(
    readonly db: Kysely<any> | Transaction<any>,
    options: KyselyChatStoreOptions = {},
  ) {
    this.t = chatTables(options.tablePrefix);
    this.dialect = options.dialect ?? detectDialect(db);
  }

  // ---- value conversion -------------------------------------------------

  /** A timestamp as the driver wants it: Date for PostgreSQL/MySQL, ISO text for SQLite. */
  ts(d: Date | string | null | undefined): any {
    if (d === null || d === undefined) return null;
    const date = typeof d === 'string' ? new Date(d) : d;
    return this.dialect === 'sqlite' ? date.toISOString() : date;
  }

  private iso(v: unknown): string | null {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    const s = String(v);
    // MySQL without timezone 'Z' may hand back "2026-12-12 03:00:00.000".
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? s : d.toISOString();
  }

  private json(v: unknown): any {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') {
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    }
    return v;
  }

  private toJson(v: unknown): any {
    return v === null || v === undefined ? null : JSON.stringify(v);
  }

  private conv(r: any): ConversationRow {
    return {
      id: r.id,
      tenant_id: r.tenant_id ?? null,
      type: r.type,
      direct_key: r.direct_key ?? null,
      title: r.title ?? null,
      visibility: r.visibility,
      metadata: this.json(r.metadata),
      last_seq: num(r.last_seq),
      rev: num(r.rev),
      last_message_at: this.iso(r.last_message_at),
      created_by: r.created_by ?? null,
      created_at: this.iso(r.created_at)!,
      updated_at: this.iso(r.updated_at)!,
    };
  }

  private member(r: any): MemberRow {
    return {
      conversation_id: r.conversation_id,
      user_id: r.user_id,
      role: r.role,
      last_read_seq: num(r.last_read_seq),
      muted_until: this.iso(r.muted_until),
      archived_at: this.iso(r.archived_at),
      joined_at: this.iso(r.joined_at)!,
      left_at: this.iso(r.left_at),
    };
  }

  private message(r: any): MessageRow {
    return {
      id: r.id,
      conversation_id: r.conversation_id,
      seq: num(r.seq),
      rev: num(r.rev),
      sender_id: r.sender_id ?? null,
      kind: r.kind,
      text: r.text ?? '',
      metadata: this.json(r.metadata),
      reply_to_seq: numOrNull(r.reply_to_seq),
      forwarded_from: this.json(r.forwarded_from),
      client_id: r.client_id ?? null,
      edited_at: this.iso(r.edited_at),
      deleted_at: this.iso(r.deleted_at),
      created_at: this.iso(r.created_at)!,
    };
  }

  private outbox(r: any): OutboxRow {
    return {
      id: num(r.id),
      channel: r.channel,
      event: r.event,
      payload: this.json(r.payload) ?? {},
      attempts: num(r.attempts),
      available_at: this.iso(r.available_at)!,
      claimed_until: this.iso(r.claimed_until),
      published_at: this.iso(r.published_at),
      dead_at: this.iso(r.dead_at),
      last_error: r.last_error ?? null,
      created_at: this.iso(r.created_at)!,
    };
  }

  /** Converts a row patch to column values. */
  private write(patch: Record<string, unknown>, timestamps: string[], jsons: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      out[k] = timestamps.includes(k) ? this.ts(v as any) : jsons.includes(k) ? this.toJson(v) : v;
    }
    return out;
  }

  // ---- transactions ------------------------------------------------------

  async transaction<T>(fn: (tx: ChatWriter) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return fn(this);
    return (this.db as Kysely<any>).transaction().execute((trx) => fn(new KyselyChatStore(trx, { tablePrefix: this.prefix, dialect: this.dialect })));
  }

  private get prefix(): string {
    return this.t.conversations.slice(0, -'conversations'.length);
  }

  isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string; errno?: number; message?: string } | null;
    if (!e) return false;
    return e.code === '23505' || e.code === 'ER_DUP_ENTRY' || e.errno === 1062 || e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || /UNIQUE constraint failed/.test(e.message ?? '');
  }

  // ---- reads -------------------------------------------------------------

  async findConversation(id: string, tenant: TenantScope): Promise<ConversationRow | null> {
    let q = this.db.selectFrom(this.t.conversations).selectAll().where('id', '=', id);
    if (tenant !== undefined) q = tenant === null ? q.where('tenant_id', 'is', null) : q.where('tenant_id', '=', tenant);
    const r = await q.executeTakeFirst();
    return r ? this.conv(r) : null;
  }

  async findDirect(directKey: string): Promise<ConversationRow | null> {
    const r = await this.db.selectFrom(this.t.conversations).selectAll().where('direct_key', '=', directKey).executeTakeFirst();
    return r ? this.conv(r) : null;
  }

  async findMember(conversationId: string, userId: string): Promise<MemberRow | null> {
    const r = await this.db
      .selectFrom(this.t.members)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return r ? this.member(r) : null;
  }

  async listMembers(conversationIds: string[]): Promise<MemberRow[]> {
    if (!conversationIds.length) return [];
    const rows = await this.db
      .selectFrom(this.t.members)
      .selectAll()
      .where('conversation_id', 'in', conversationIds)
      .where('left_at', 'is', null)
      .orderBy('id')
      .execute();
    return rows.map((r) => this.member(r));
  }

  async listConversations(
    userId: string,
    tenant: TenantScope,
    options: { limit: number; cursor: ListCursor | null; archived: boolean },
  ): Promise<Array<{ conversation: ConversationRow; member: MemberRow }>> {
    const c = this.t.conversations;
    const m = this.t.members;
    const activity = sql<string>`coalesce(${sql.ref(`${c}.last_message_at`)}, ${sql.ref(`${c}.created_at`)})`;
    let q = this.db
      .selectFrom(c)
      .innerJoin(m, `${m}.conversation_id`, `${c}.id`)
      .select([
        `${c}.id as id`,
        `${c}.tenant_id as tenant_id`,
        `${c}.type as type`,
        `${c}.direct_key as direct_key`,
        `${c}.title as title`,
        `${c}.visibility as visibility`,
        `${c}.metadata as metadata`,
        `${c}.last_seq as last_seq`,
        `${c}.rev as rev`,
        `${c}.last_message_at as last_message_at`,
        `${c}.created_by as created_by`,
        `${c}.created_at as created_at`,
        `${c}.updated_at as updated_at`,
        `${m}.user_id as m_user_id`,
        `${m}.role as m_role`,
        `${m}.last_read_seq as m_last_read_seq`,
        `${m}.muted_until as m_muted_until`,
        `${m}.archived_at as m_archived_at`,
        `${m}.joined_at as m_joined_at`,
      ])
      .select(activity.as('activity'))
      .where(`${m}.user_id`, '=', userId)
      .where(`${m}.left_at`, 'is', null)
      .where(`${m}.archived_at`, options.archived ? 'is not' : 'is', null);
    if (tenant !== undefined) q = tenant === null ? q.where(`${c}.tenant_id`, 'is', null) : q.where(`${c}.tenant_id`, '=', tenant);
    if (options.cursor) {
      const at = this.ts(options.cursor.at);
      const id = options.cursor.id;
      q = q.where((eb) => eb.or([eb(activity, '<', at), eb.and([eb(activity, '=', at), eb(`${c}.id`, '<', id)])]));
    }
    const rows = await q.orderBy(activity, 'desc').orderBy(`${c}.id`, 'desc').limit(options.limit).execute();
    return rows.map((r: any) => ({
      conversation: this.conv(r),
      member: this.member({
        conversation_id: r.id,
        user_id: r.m_user_id,
        role: r.m_role,
        last_read_seq: r.m_last_read_seq,
        muted_until: r.m_muted_until,
        archived_at: r.m_archived_at,
        joined_at: r.m_joined_at,
        left_at: null,
      }),
    }));
  }

  async unreadCounts(userId: string, conversationIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!conversationIds.length) return out;
    const msg = this.t.messages;
    const m = this.t.members;
    const rows = await this.db
      .selectFrom(msg)
      .innerJoin(m, (j) => j.onRef(`${m}.conversation_id`, '=', `${msg}.conversation_id`).on(`${m}.user_id`, '=', userId))
      .select([`${msg}.conversation_id as conversation_id`, (eb) => eb.fn.countAll().as('n')])
      .where(`${msg}.conversation_id`, 'in', conversationIds)
      .whereRef(`${msg}.seq`, '>', `${m}.last_read_seq`)
      .where(`${msg}.deleted_at`, 'is', null)
      .where(`${msg}.kind`, '=', 'text')
      .where(`${msg}.sender_id`, '<>', userId)
      .groupBy(`${msg}.conversation_id`)
      .execute();
    for (const r of rows as any[]) out.set(r.conversation_id, num(r.n));
    return out;
  }

  async messagesAfter(conversationId: string, after: number, limit: number): Promise<MessageRow[]> {
    const rows = await this.db
      .selectFrom(this.t.messages)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('seq', '>', after)
      .orderBy('seq', 'asc')
      .limit(limit)
      .execute();
    return rows.map((r) => this.message(r));
  }

  async messagesBefore(conversationId: string, before: number, limit: number): Promise<MessageRow[]> {
    const rows = await this.db
      .selectFrom(this.t.messages)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('seq', '<', before)
      .orderBy('seq', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => this.message(r)).reverse();
  }

  async changes(conversationId: string, maxSeq: number, sinceRev: number, limit: number): Promise<MessageRow[]> {
    const rows = await this.db
      .selectFrom(this.t.messages)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('seq', '<=', maxSeq)
      .where('rev', '>', sinceRev)
      .orderBy('rev', 'asc')
      .limit(limit)
      .execute();
    return rows.map((r) => this.message(r));
  }

  async messageBySeq(conversationId: string, seq: number): Promise<MessageRow | null> {
    const r = await this.db.selectFrom(this.t.messages).selectAll().where('conversation_id', '=', conversationId).where('seq', '=', seq).executeTakeFirst();
    return r ? this.message(r) : null;
  }

  async messageByClientId(conversationId: string, senderId: string, clientId: string): Promise<MessageRow | null> {
    const r = await this.db
      .selectFrom(this.t.messages)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('sender_id', '=', senderId)
      .where('client_id', '=', clientId)
      .executeTakeFirst();
    return r ? this.message(r) : null;
  }

  async reactions(messageIds: string[]): Promise<ReactionRow[]> {
    if (!messageIds.length) return [];
    const rows = await this.db
      .selectFrom(this.t.reactions)
      .selectAll()
      .where('message_id', 'in', messageIds)
      .orderBy('created_at', 'asc')
      .execute();
    return rows.map((r: any) => ({ message_id: r.message_id, user_id: r.user_id, emoji: r.emoji, created_at: this.iso(r.created_at)! }));
  }

  async search(conversationId: string, query: string, limit: number): Promise<MessageRow[]> {
    // '!' as the LIKE escape: a backslash means different things in MySQL and PostgreSQL literals.
    const pattern = '%' + query.replace(/[!%_]/g, (ch) => '!' + ch) + '%';
    const like = this.dialect === 'postgres' ? sql`${sql.ref('text')} ilike ${pattern} escape '!'` : sql`lower(${sql.ref('text')}) like lower(${pattern}) escape '!'`;
    const rows = await this.db
      .selectFrom(this.t.messages)
      .selectAll()
      .where('conversation_id', '=', conversationId)
      .where('deleted_at', 'is', null)
      .where(like as any)
      .orderBy('seq', 'desc')
      .limit(limit)
      .execute();
    return rows.map((r) => this.message(r));
  }

  // ---- writes ------------------------------------------------------------

  async lockConversation(id: string): Promise<ConversationRow | null> {
    let q = this.db.selectFrom(this.t.conversations).selectAll().where('id', '=', id);
    if (this.dialect !== 'sqlite') q = q.forUpdate();
    const r = await q.executeTakeFirst();
    return r ? this.conv(r) : null;
  }

  private static TS_CONV = ['last_message_at', 'created_at', 'updated_at'];
  private static TS_MEMBER = ['muted_until', 'archived_at', 'joined_at', 'left_at'];
  private static TS_MSG = ['edited_at', 'deleted_at', 'created_at'];

  async insertConversation(row: ConversationRow): Promise<void> {
    await this.db.insertInto(this.t.conversations).values(this.write(row as any, KyselyChatStore.TS_CONV, ['metadata'])).execute();
  }

  async updateConversation(id: string, patch: Partial<ConversationRow>): Promise<void> {
    const values = this.write(patch as any, KyselyChatStore.TS_CONV, ['metadata']);
    if (Object.keys(values).length) await this.db.updateTable(this.t.conversations).set(values).where('id', '=', id).execute();
  }

  async insertMember(row: MemberRow): Promise<void> {
    await this.db.insertInto(this.t.members).values(this.write(row as any, KyselyChatStore.TS_MEMBER, [])).execute();
  }

  async updateMember(conversationId: string, userId: string, patch: Partial<MemberRow>): Promise<void> {
    const values = this.write(patch as any, KyselyChatStore.TS_MEMBER, []);
    if (Object.keys(values).length) {
      await this.db.updateTable(this.t.members).set(values).where('conversation_id', '=', conversationId).where('user_id', '=', userId).execute();
    }
  }

  async insertMessage(row: MessageRow): Promise<void> {
    await this.db.insertInto(this.t.messages).values(this.write(row as any, KyselyChatStore.TS_MSG, ['metadata', 'forwarded_from'])).execute();
  }

  async updateMessage(id: string, patch: Partial<MessageRow>): Promise<void> {
    const values = this.write(patch as any, KyselyChatStore.TS_MSG, ['metadata', 'forwarded_from']);
    if (Object.keys(values).length) await this.db.updateTable(this.t.messages).set(values).where('id', '=', id).execute();
  }

  async addReaction(row: ReactionRow): Promise<void> {
    await this.db.insertInto(this.t.reactions).values(this.write(row as any, ['created_at'], [])).execute();
  }

  async removeReaction(messageId: string, userId: string, emoji: string): Promise<number> {
    const r = await this.db
      .deleteFrom(this.t.reactions)
      .where('message_id', '=', messageId)
      .where('user_id', '=', userId)
      .where('emoji', '=', emoji)
      .executeTakeFirst();
    return Number(r.numDeletedRows ?? 0);
  }

  async clearReactions(messageId: string): Promise<void> {
    await this.db.deleteFrom(this.t.reactions).where('message_id', '=', messageId).execute();
  }

  async enqueue(hints: OutboxHint[], now: Date): Promise<void> {
    if (!hints.length) return;
    await this.db
      .insertInto(this.t.outbox)
      .values(
        hints.map((h) => ({
          channel: h.channel,
          event: h.event,
          payload: JSON.stringify(h.payload),
          attempts: 0,
          available_at: this.ts(now),
          created_at: this.ts(now),
        })),
      )
      .execute();
  }

  // ---- outbox ------------------------------------------------------------

  async claimOutbox(now: Date, leaseUntil: Date, limit: number): Promise<OutboxRow[]> {
    const nowV = this.ts(now);
    const candidates = await this.db
      .selectFrom(this.t.outbox)
      .select('id')
      .where('published_at', 'is', null)
      .where('dead_at', 'is', null)
      .where('available_at', '<=', nowV)
      .where((eb) => eb.or([eb('claimed_until', 'is', null), eb('claimed_until', '<', nowV)]))
      .orderBy('id')
      .limit(limit)
      .execute();
    const claimed: number[] = [];
    for (const { id } of candidates as any[]) {
      // Conditional update: only one worker wins each row.
      const r = await this.db
        .updateTable(this.t.outbox)
        .set({ claimed_until: this.ts(leaseUntil) })
        .where('id', '=', id)
        .where('published_at', 'is', null)
        .where('dead_at', 'is', null)
        .where((eb) => eb.or([eb('claimed_until', 'is', null), eb('claimed_until', '<', nowV)]))
        .executeTakeFirst();
      if (Number(r.numUpdatedRows ?? 0) === 1) claimed.push(num(id));
    }
    if (!claimed.length) return [];
    const rows = await this.db.selectFrom(this.t.outbox).selectAll().where('id', 'in', claimed).orderBy('id').execute();
    return rows.map((r) => this.outbox(r));
  }

  async completeOutbox(ids: number[], leaseUntil: Date, now: Date): Promise<void> {
    if (!ids.length) return;
    await this.db
      .updateTable(this.t.outbox)
      .set({ published_at: this.ts(now), claimed_until: null })
      .where('id', 'in', ids)
      .where('claimed_until', '=', this.ts(leaseUntil))
      .execute();
  }

  async failOutbox(id: number, leaseUntil: Date, f: { attempts: number; availableAt: Date; error: string; dead: boolean; now: Date }): Promise<void> {
    await this.db
      .updateTable(this.t.outbox)
      .set({
        attempts: f.attempts,
        available_at: this.ts(f.availableAt),
        claimed_until: null,
        last_error: f.error.slice(0, 500),
        dead_at: f.dead ? this.ts(f.now) : null,
      })
      .where('id', '=', id)
      .where('claimed_until', '=', this.ts(leaseUntil))
      .execute();
  }

  async outboxStats(): Promise<OutboxStats> {
    const pending = await this.db
      .selectFrom(this.t.outbox)
      .select([(eb) => eb.fn.countAll().as('n'), (eb) => eb.fn.min('created_at').as('oldest')])
      .where('published_at', 'is', null)
      .where('dead_at', 'is', null)
      .executeTakeFirst();
    const dead = await this.db.selectFrom(this.t.outbox).select((eb) => eb.fn.countAll().as('n')).where('dead_at', 'is not', null).executeTakeFirst();
    return { pending: num((pending as any)?.n), dead: num((dead as any)?.n), oldest_pending_at: this.iso((pending as any)?.oldest) };
  }

  async pruneOutbox(publishedBefore: Date): Promise<number> {
    const r = await this.db.deleteFrom(this.t.outbox).where('published_at', '<', this.ts(publishedBefore)).executeTakeFirst();
    return Number(r.numDeletedRows ?? 0);
  }

  async retryDead(now: Date): Promise<number> {
    const r = await this.db
      .updateTable(this.t.outbox)
      .set({ dead_at: null, attempts: 0, available_at: this.ts(now), last_error: null })
      .where('dead_at', 'is not', null)
      .executeTakeFirst();
    return Number(r.numUpdatedRows ?? 0);
  }
}
