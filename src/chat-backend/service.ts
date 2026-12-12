import { createHash, createHmac } from 'node:crypto';
import type { ChatStore, ChatWriter, ListCursor } from './store';
import type {
  ChatContext,
  ConversationJson,
  ConversationRow,
  MemberJson,
  MemberRow,
  MessageJson,
  MessageRow,
  OutboxHint,
  ReactionRow,
  Role,
} from './types';
import { ulid } from './ulid';

/** An error with the spec's JSON shape: `{ error: { code, message, details? } }`. */
export class ChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'invalid' | 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict' | 'too_large' | 'rate_limited' | 'error',
    message: string,
    readonly details?: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ChatError';
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }
}

const notFound = () => new ChatError(404, 'not_found', 'Conversation not found.');
const invalid = (field: string, message: string) => new ChatError(422, 'invalid', message, { [field]: [message] });

export type ChatAction =
  | 'conversation.create'
  | 'conversation.view'
  | 'conversation.update'
  | 'member.add'
  | 'member.remove'
  | 'message.send'
  | 'message.edit'
  | 'message.delete'
  | 'reaction'
  | 'read'
  | 'typing'
  | 'search'
  | 'channel.join';

export interface ChatServiceOptions {
  /** Max Markdown length per message. Default 4000. */
  maxTextLength?: number;
  /** Max members of a group. Default 1000. */
  maxMembers?: number;
  /** Display names for user IDs (members list, message `name`). Default: none. */
  userNames?: (ids: string[]) => Promise<Record<string, string | undefined>> | Record<string, string | undefined>;
  /** Which of these user IDs exist in the app. Unknown IDs are refused when adding members. Default: any ID is accepted. */
  usersExist?: (ids: string[], ctx: ChatContext) => Promise<string[]> | string[];
  /** Policy hook: return false to deny an action (403). Runs after the package's own rules. */
  authorize?: (action: ChatAction, ctx: ChatContext, conversation: ConversationRow | null, extra?: Record<string, unknown>) => boolean | Promise<boolean>;
  /** Send `conversation` hints on members' `private-chat-user.{id}` channels. Default true. */
  userChannelHints?: boolean;
  /** Called after a transaction that wrote hints commits (the outbox worker's `kick`). */
  onCommitted?: () => void;
  /** Called after a member is removed, e.g. to end their `pusher:signin` connections. */
  onMemberRemoved?: (conversationId: string, userId: string) => void | Promise<void>;
  /** Ephemeral events (typing): published directly, never stored. */
  publishEphemeral?: (channel: string, event: string, data: Record<string, unknown>) => Promise<void>;
  /** Channel auth signature: app key + secret. */
  credentials?: { key: string; secret: string };
  /** For tests. */
  now?: () => Date;
}

const ROLES: Role[] = ['owner', 'admin', 'member'];
const channelOf = (id: string) => `private-chat.${id}`;
const userChannelOf = (id: string) => `private-chat-user.${id}`;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function intParam(v: unknown, field: string, min: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < min) throw invalid(field, `${field} must be an integer ≥ ${min}.`);
  return n;
}

function userId(v: unknown, field: string): string {
  const s = typeof v === 'number' ? String(v) : v;
  if (typeof s !== 'string' || !s || s.length > 64) throw invalid(field, `${field} must be a user ID (1–64 characters).`);
  return s;
}

function metadataOf(v: unknown, field = 'metadata'): Record<string, unknown> | undefined {
  if (v === undefined) return undefined;
  if (v === null) return undefined;
  if (!isObject(v)) throw invalid(field, `${field} must be an object.`);
  if (JSON.stringify(v).length > 16_384) throw invalid(field, `${field} is too large (16 KB max).`);
  return v;
}

export function encodeCursor(c: ListCursor): string {
  return Buffer.from(`${c.at}|${c.id}`).toString('base64url');
}

export function decodeCursor(s: unknown): ListCursor | null {
  if (typeof s !== 'string' || !s) return null;
  const raw = Buffer.from(s, 'base64url').toString();
  const i = raw.lastIndexOf('|');
  if (i < 1 || Number.isNaN(Date.parse(raw.slice(0, i)))) throw invalid('cursor', 'cursor is not valid.');
  return { at: raw.slice(0, i), id: raw.slice(i + 1) };
}

/**
 * Customer-managed chat rules (spec/README.md): membership, roles, seq/rev,
 * idempotent sends, hint-only outbox writes in the same transaction.
 */
export class ChatService {
  readonly maxText: number;
  readonly maxMembers: number;
  private readonly now: () => Date;

  constructor(
    readonly store: ChatStore,
    readonly options: ChatServiceOptions = {},
  ) {
    this.maxText = options.maxTextLength ?? 4000;
    this.maxMembers = options.maxMembers ?? 1000;
    this.now = options.now ?? (() => new Date());
  }

  // ---- helpers -----------------------------------------------------------

  private async allow(action: ChatAction, ctx: ChatContext, conv: ConversationRow | null, extra?: Record<string, unknown>) {
    if (this.options.authorize && !(await this.options.authorize(action, ctx, conv, extra))) {
      throw new ChatError(403, 'forbidden', 'This action is not allowed.');
    }
  }

  /** The conversation and the caller's active membership, or 404. */
  private async access(ctx: ChatContext, id: unknown): Promise<{ conv: ConversationRow; member: MemberRow }> {
    if (typeof id !== 'string' || !id || id.length > 64) throw notFound();
    const conv = await this.store.findConversation(id, ctx.tenant);
    if (!conv) throw notFound();
    const member = await this.store.findMember(id, ctx.user.id);
    if (!member || member.left_at) throw notFound();
    return { conv, member };
  }

  /** Inside a transaction: lock first, then re-check tenant + membership. */
  private async lockAccess(tx: ChatWriter, ctx: ChatContext, id: string): Promise<{ conv: ConversationRow; member: MemberRow }> {
    const conv = await tx.lockConversation(id);
    if (!conv || (ctx.tenant !== undefined && conv.tenant_id !== (ctx.tenant ?? null))) throw notFound();
    const member = await tx.findMember(id, ctx.user.id);
    if (!member || member.left_at) throw notFound();
    return { conv, member };
  }

  private async commit<T>(fn: (tx: ChatWriter) => Promise<T>): Promise<T> {
    const result = await this.store.transaction(fn);
    this.options.onCommitted?.();
    return result;
  }

  private async userHints(tx: ChatWriter, conversationId: string, rev: number, extraUsers: string[] = []): Promise<OutboxHint[]> {
    if (this.options.userChannelHints === false) return [];
    const ids = new Set((await tx.listMembers([conversationId])).map((m) => m.user_id));
    for (const u of extraUsers) ids.add(u);
    return [...ids].map((u) => ({ channel: userChannelOf(u), event: 'conversation', payload: { id: conversationId, rev } }));
  }

  private async names(ids: Array<string | null>): Promise<Record<string, string | undefined>> {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    if (!this.options.userNames || !unique.length) return {};
    return (await this.options.userNames(unique)) ?? {};
  }

  private async messagesJson(rows: MessageRow[]): Promise<MessageJson[]> {
    if (!rows.length) return [];
    const reactions = await this.store.reactions(rows.map((r) => r.id));
    const byMessage = new Map<string, ReactionRow[]>();
    for (const r of reactions) byMessage.set(r.message_id, [...(byMessage.get(r.message_id) ?? []), r]);
    const names = await this.names(rows.map((r) => r.sender_id));
    return rows.map((r) => this.messageJson(r, byMessage.get(r.id) ?? [], names));
  }

  private messageJson(r: MessageRow, reactions: ReactionRow[], names: Record<string, string | undefined> = {}): MessageJson {
    const grouped: Record<string, string[]> = {};
    for (const x of reactions) (grouped[x.emoji] ??= []).push(x.user_id);
    const name = r.sender_id ? names[r.sender_id] : undefined;
    return {
      id: r.id,
      seq: r.seq,
      rev: r.rev,
      sender: r.sender_id,
      ...(name ? { name } : {}),
      kind: r.kind,
      text: r.deleted_at ? '' : r.text,
      metadata: r.deleted_at ? null : r.metadata,
      reply_to: r.reply_to_seq,
      ...(r.forwarded_from ? { forwarded_from: r.forwarded_from } : {}),
      client_id: r.client_id,
      reactions: r.deleted_at ? {} : grouped,
      created_at: r.created_at,
      edited_at: r.edited_at,
      deleted_at: r.deleted_at,
    };
  }

  private async oneMessage(row: MessageRow): Promise<MessageJson> {
    return (await this.messagesJson([row]))[0];
  }

  private conversationJson(conv: ConversationRow, member: MemberRow, unread: number, members?: MemberRow[], names: Record<string, string | undefined> = {}): ConversationJson {
    const now = this.now().getTime();
    return {
      id: conv.id,
      type: conv.type,
      title: conv.title,
      visibility: conv.visibility,
      metadata: conv.metadata,
      last_seq: conv.last_seq,
      rev: conv.rev,
      unread,
      last_read_seq: member.last_read_seq,
      last_message_at: conv.last_message_at,
      muted: !!member.muted_until && Date.parse(member.muted_until) > now,
      archived: !!member.archived_at,
      role: member.role,
      channel: channelOf(conv.id),
      ...(members ? { members: members.map((m) => this.memberJson(m, names)) } : {}),
    };
  }

  private memberJson(m: MemberRow, names: Record<string, string | undefined> = {}): MemberJson {
    const name = names[m.user_id];
    return { user_id: m.user_id, role: m.role, ...(name ? { name } : {}), last_read_seq: m.last_read_seq, joined_at: m.joined_at };
  }

  private async fullConversation(ctx: ChatContext, id: string): Promise<ConversationJson> {
    const { conv, member } = await this.access(ctx, id);
    const [members, unread] = await Promise.all([this.store.listMembers([id]), this.store.unreadCounts(ctx.user.id, [id])]);
    const names = await this.names(members.map((m) => m.user_id));
    return this.conversationJson(conv, member, unread.get(id) ?? 0, members, names);
  }

  // ---- identity ----------------------------------------------------------

  me(ctx: ChatContext) {
    return {
      user: { id: ctx.user.id, ...(ctx.user.name !== undefined ? { name: ctx.user.name } : {}), avatar_url: ctx.user.avatar_url ?? null },
      user_channel: userChannelOf(ctx.user.id),
    };
  }

  // ---- conversations -----------------------------------------------------

  async listConversations(ctx: ChatContext, query: { cursor?: unknown; limit?: unknown; archived?: unknown } = {}) {
    const limit = Math.min(intParam(query.limit, 'limit', 1) ?? 50, 100);
    const archived = query.archived === true || query.archived === 'true' || query.archived === '1';
    const rows = await this.store.listConversations(ctx.user.id, ctx.tenant, { limit: limit + 1, cursor: decodeCursor(query.cursor), archived });
    const page = rows.slice(0, limit);
    const ids = page.map((r) => r.conversation.id);
    const [unread, members] = await Promise.all([this.store.unreadCounts(ctx.user.id, ids), this.store.listMembers(ids)]);
    const names = await this.names(members.map((m) => m.user_id));
    const byConv = new Map<string, MemberRow[]>();
    for (const m of members) byConv.set(m.conversation_id, [...(byConv.get(m.conversation_id) ?? []), m]);
    const last = page[page.length - 1];
    return {
      conversations: page.map(({ conversation, member }) =>
        this.conversationJson(conversation, member, unread.get(conversation.id) ?? 0, byConv.get(conversation.id) ?? [], names),
      ),
      next_cursor:
        rows.length > limit && last
          ? encodeCursor({ at: last.conversation.last_message_at ?? last.conversation.created_at, id: last.conversation.id })
          : null,
    };
  }

  async createConversation(ctx: ChatContext, body: unknown): Promise<{ status: 200 | 201; conversation: ConversationJson }> {
    if (!isObject(body)) throw invalid('type', 'A JSON body is required.');
    const type = body.type;
    if (type !== 'direct' && type !== 'group') throw invalid('type', 'type must be direct or group.');
    if (!Array.isArray(body.members)) throw invalid('members', 'members must be a list of user IDs.');
    const others = [...new Set(body.members.map((m, i) => userId(m, `members.${i}`)))].filter((m) => m !== ctx.user.id);
    const title = body.title === undefined || body.title === null ? null : String(body.title).slice(0, 255);
    const visibility = body.visibility === 'public' ? 'public' : body.visibility === undefined || body.visibility === 'private' ? 'private' : null;
    if (!visibility) throw invalid('visibility', 'visibility must be private or public.');
    const metadata = metadataOf(body.metadata) ?? null;
    if (type === 'direct' && others.length !== 1) throw invalid('members', 'A direct conversation has exactly one other member.');
    if (type === 'group' && others.length + 1 > this.maxMembers) throw invalid('members', `A group has at most ${this.maxMembers} members.`);
    if (this.options.usersExist && others.length) {
      const known = new Set(await this.options.usersExist(others, ctx));
      const unknown = others.filter((o) => !known.has(o));
      if (unknown.length) throw invalid('members', `Unknown users: ${unknown.join(', ')}`);
    }
    await this.allow('conversation.create', ctx, null, { type, members: others });

    const tenant = ctx.tenant ?? null;
    const directKey =
      type === 'direct' ? createHash('sha256').update(JSON.stringify([tenant, [ctx.user.id, others[0]].sort()])).digest('hex') : null;
    if (directKey) {
      const existing = await this.store.findDirect(directKey);
      if (existing) return { status: 200, conversation: await this.reopenDirect(ctx, existing) };
    }
    const now = this.now();
    const iso = now.toISOString();
    const id = ulid(now.getTime());
    const row: ConversationRow = {
      id,
      tenant_id: tenant,
      type,
      direct_key: directKey,
      title,
      visibility,
      metadata,
      last_seq: 0,
      rev: 1,
      last_message_at: null,
      created_by: ctx.user.id,
      created_at: iso,
      updated_at: iso,
    };
    try {
      await this.commit(async (tx) => {
        await tx.insertConversation(row);
        const members = [ctx.user.id, ...others];
        for (const u of members) {
          await tx.insertMember({
            conversation_id: id,
            user_id: u,
            role: u === ctx.user.id ? (type === 'direct' ? 'member' : 'owner') : 'member',
            last_read_seq: 0,
            muted_until: null,
            archived_at: null,
            joined_at: iso,
            left_at: null,
          });
        }
        await tx.enqueue(
          this.options.userChannelHints === false
            ? []
            : members.map((u) => ({ channel: userChannelOf(u), event: 'conversation', payload: { id, rev: 1 } })),
          now,
        );
      });
    } catch (e) {
      if (directKey && this.store.isUniqueViolation(e)) {
        const existing = await this.store.findDirect(directKey);
        if (existing) return { status: 200, conversation: await this.reopenDirect(ctx, existing) };
      }
      throw e;
    }
    return { status: 201, conversation: await this.fullConversation(ctx, id) };
  }

  /** A direct conversation started again: unarchive it for the caller. */
  private async reopenDirect(ctx: ChatContext, conv: ConversationRow): Promise<ConversationJson> {
    const member = await this.store.findMember(conv.id, ctx.user.id);
    if (!member) throw notFound();
    if (member.left_at || member.archived_at) {
      await this.store.transaction((tx) => tx.updateMember(conv.id, ctx.user.id, { left_at: null, archived_at: null }));
    }
    return this.fullConversation(ctx, conv.id);
  }

  async getConversation(ctx: ChatContext, id: string): Promise<ConversationJson> {
    const { conv } = await this.access(ctx, id);
    await this.allow('conversation.view', ctx, conv);
    return this.fullConversation(ctx, id);
  }

  async updateConversation(ctx: ChatContext, id: string, body: unknown): Promise<ConversationJson> {
    const { conv } = await this.access(ctx, id);
    if (!isObject(body)) throw invalid('title', 'A JSON body is required.');
    const shared = body.title !== undefined || body.metadata !== undefined;
    const metadata = metadataOf(body.metadata);
    let mutedUntil: string | null | undefined;
    if (body.muted_until !== undefined) {
      if (body.muted_until === null) mutedUntil = null;
      else if (typeof body.muted_until === 'string' && !Number.isNaN(Date.parse(body.muted_until))) mutedUntil = new Date(body.muted_until).toISOString();
      else throw invalid('muted_until', 'muted_until must be a date-time or null.');
    }
    if (body.archived !== undefined && typeof body.archived !== 'boolean') throw invalid('archived', 'archived must be true or false.');
    await this.allow('conversation.update', ctx, conv, { fields: Object.keys(body) });
    const now = this.now();
    await this.commit(async (tx) => {
      const { member } = await this.lockAccess(tx, ctx, id);
      if (shared) {
        if (member.role === 'member' || conv.type === 'direct') throw new ChatError(403, 'forbidden', 'Only an owner or admin can change this conversation.');
        const fresh = (await tx.findConversation(id, undefined))!;
        const rev = fresh.rev + 1;
        await tx.updateConversation(id, {
          ...(body.title !== undefined ? { title: body.title === null ? null : String(body.title).slice(0, 255) } : {}),
          ...(metadata !== undefined || body.metadata === null ? { metadata: metadata ?? null } : {}),
          rev,
          updated_at: now.toISOString(),
        });
        await tx.enqueue(await this.userHints(tx, id, rev), now);
      }
      if (mutedUntil !== undefined || body.archived !== undefined) {
        await tx.updateMember(id, ctx.user.id, {
          ...(mutedUntil !== undefined ? { muted_until: mutedUntil } : {}),
          ...(body.archived !== undefined ? { archived_at: body.archived ? now.toISOString() : null } : {}),
        });
      }
    });
    return this.fullConversation(ctx, id);
  }

  // ---- members -----------------------------------------------------------

  async listMembers(ctx: ChatContext, id: string) {
    await this.access(ctx, id);
    const members = await this.store.listMembers([id]);
    const names = await this.names(members.map((m) => m.user_id));
    return { members: members.map((m) => this.memberJson(m, names)) };
  }

  async addMember(ctx: ChatContext, id: string, body: unknown) {
    const { conv } = await this.access(ctx, id);
    if (!isObject(body)) throw invalid('user_id', 'A JSON body is required.');
    const target = userId(body.user_id, 'user_id');
    const role = body.role === undefined ? 'member' : body.role;
    if (role !== 'member' && role !== 'admin') throw invalid('role', 'role must be admin or member.');
    if (this.options.usersExist) {
      const known = await this.options.usersExist([target], ctx);
      if (!known.includes(target)) throw invalid('user_id', 'Unknown user.');
    }
    await this.allow('member.add', ctx, conv, { user_id: target, role });
    const now = this.now();
    const iso = now.toISOString();
    await this.commit(async (tx) => {
      const { conv: locked, member } = await this.lockAccess(tx, ctx, id);
      if (locked.type === 'direct') throw new ChatError(403, 'forbidden', 'A direct conversation cannot get more members.');
      if (member.role === 'member') throw new ChatError(403, 'forbidden', 'Only an owner or admin can add members.');
      if (role === 'admin' && member.role !== 'owner') throw new ChatError(403, 'forbidden', 'Only an owner can add an admin.');
      const existing = await tx.findMember(id, target);
      if (existing && !existing.left_at) return;
      const active = await tx.listMembers([id]);
      if (active.length + 1 > this.maxMembers) throw invalid('user_id', `A group has at most ${this.maxMembers} members.`);
      if (existing) {
        await tx.updateMember(id, target, { left_at: null, role, joined_at: iso, archived_at: null, last_read_seq: locked.last_seq });
      } else {
        await tx.insertMember({ conversation_id: id, user_id: target, role, last_read_seq: 0, muted_until: null, archived_at: null, joined_at: iso, left_at: null });
      }
      const rev = locked.rev + 1;
      await tx.updateConversation(id, { rev, updated_at: iso });
      await tx.enqueue(await this.userHints(tx, id, rev), now);
    });
    return this.listMembers(ctx, id);
  }

  async removeMember(ctx: ChatContext, id: string, target: string): Promise<void> {
    const { conv } = await this.access(ctx, id);
    await this.allow('member.remove', ctx, conv, { user_id: target });
    const now = this.now();
    const iso = now.toISOString();
    let removed = false;
    await this.commit(async (tx) => {
      const { conv: locked, member } = await this.lockAccess(tx, ctx, id);
      const self = target === ctx.user.id;
      const victim = self ? member : await tx.findMember(id, target);
      if (!victim || victim.left_at) {
        if (self) throw notFound();
        return; // already gone: idempotent
      }
      if (locked.type === 'direct') throw new ChatError(403, 'forbidden', 'Archive a direct conversation instead of leaving it.');
      if (!self) {
        const allowed = member.role === 'owner' || (member.role === 'admin' && victim.role === 'member');
        if (!allowed) throw new ChatError(403, 'forbidden', 'You cannot remove this member.');
      }
      await tx.updateMember(id, target, { left_at: iso });
      const rev = locked.rev + 1;
      await tx.updateConversation(id, { rev, updated_at: iso });
      await tx.enqueue(
        [
          { channel: channelOf(id), event: 'member.removed', payload: { user: target } },
          { channel: userChannelOf(target), event: 'conversation.removed', payload: { id } },
          ...(await this.userHints(tx, id, rev)),
        ],
        now,
      );
      removed = true;
    });
    if (removed && this.options.onMemberRemoved) await this.options.onMemberRemoved(id, target);
  }

  // ---- messages ----------------------------------------------------------

  async messages(ctx: ChatContext, id: string, query: { after?: unknown; since_rev?: unknown; before?: unknown; limit?: unknown } = {}) {
    const { conv } = await this.access(ctx, id); // conv.rev is read before the messages
    const limit = Math.min(intParam(query.limit, 'limit', 1) ?? 50, 100);
    const before = intParam(query.before, 'before', 1);
    if (before !== undefined) {
      const rows = await this.store.messagesBefore(id, before, limit + 1);
      const more = rows.length > limit;
      const page = more ? rows.slice(1) : rows;
      return { messages: await this.messagesJson(page), rev: conv.rev, last_seq: conv.last_seq, has_more: more };
    }
    const after = intParam(query.after, 'after', 0) ?? 0;
    const sinceRev = intParam(query.since_rev, 'since_rev', 0);
    const rows = await this.store.messagesAfter(id, after, limit + 1);
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    let rev = conv.rev;
    let changes: MessageRow[] = [];
    if (sinceRev !== undefined && after > 0) {
      changes = await this.store.changes(id, after, sinceRev, limit + 1);
      if (changes.length > limit) {
        changes = changes.slice(0, limit);
        rev = changes[changes.length - 1].rev; // continue from here next time
      }
    }
    return {
      messages: await this.messagesJson(page),
      changes: await this.messagesJson(changes),
      rev,
      last_seq: conv.last_seq,
      has_more: more || rev < conv.rev,
    };
  }

  async send(ctx: ChatContext, id: string, body: unknown): Promise<{ status: 200 | 201; message: MessageJson }> {
    const { conv } = await this.access(ctx, id);
    if (!isObject(body)) throw invalid('text', 'A JSON body is required.');
    const text = typeof body.text === 'string' ? body.text : body.text === undefined ? '' : null;
    if (text === null) throw invalid('text', 'text must be a string.');
    if (!text.trim()) throw invalid('text', 'text is required.');
    if ([...text].length > this.maxText) throw invalid('text', `text is longer than ${this.maxText} characters.`);
    let clientId: string | null = null;
    if (body.client_id !== undefined && body.client_id !== null) {
      if (typeof body.client_id !== 'string' || !body.client_id || body.client_id.length > 64) throw invalid('client_id', 'client_id must be 1–64 characters.');
      clientId = body.client_id;
    }
    const replyTo = intParam(body.reply_to, 'reply_to', 1) ?? null;
    const metadata = metadataOf(body.metadata) ?? null;
    if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length)) {
      throw invalid('attachments', 'Attachments are not enabled on this backend.');
    }
    await this.allow('message.send', ctx, conv, { text_length: text.length });
    const now = this.now();
    const result = await this.commit(async (tx) => {
      const { conv: locked } = await this.lockAccess(tx, ctx, id);
      if (clientId) {
        const existing = await tx.messageByClientId(id, ctx.user.id, clientId);
        if (existing) return { status: 200 as const, row: existing };
      }
      if (replyTo !== null && replyTo > locked.last_seq) throw invalid('reply_to', 'reply_to is not a message of this conversation.');
      const seq = locked.last_seq + 1;
      const rev = locked.rev + 1;
      const row: MessageRow = {
        id: ulid(now.getTime()),
        conversation_id: id,
        seq,
        rev,
        sender_id: ctx.user.id,
        kind: 'text',
        text,
        metadata,
        reply_to_seq: replyTo,
        forwarded_from: null,
        client_id: clientId,
        edited_at: null,
        deleted_at: null,
        created_at: now.toISOString(),
      };
      await tx.insertMessage(row);
      await tx.updateConversation(id, { last_seq: seq, rev, last_message_at: row.created_at, updated_at: row.created_at });
      // The sender has read their own message.
      await tx.updateMember(id, ctx.user.id, { last_read_seq: seq, archived_at: null });
      await tx.enqueue([{ channel: channelOf(id), event: 'message', payload: { seq, from: ctx.user.id, rev } }, ...(await this.userHints(tx, id, rev))], now);
      return { status: 201 as const, row };
    });
    return { status: result.status, message: await this.oneMessage(result.row) };
  }

  /** A system message (no sender), e.g. "Order shipped". Server-side only; members are not checked. */
  async systemMessage(conversationId: string, text: string, metadata?: Record<string, unknown>): Promise<MessageJson> {
    if (!text.trim()) throw invalid('text', 'text is required.');
    const now = this.now();
    const row = await this.commit(async (tx) => {
      const conv = await tx.lockConversation(conversationId);
      if (!conv) throw notFound();
      const seq = conv.last_seq + 1;
      const rev = conv.rev + 1;
      const r: MessageRow = {
        id: ulid(now.getTime()),
        conversation_id: conversationId,
        seq,
        rev,
        sender_id: null,
        kind: 'system',
        text,
        metadata: metadata ?? null,
        reply_to_seq: null,
        forwarded_from: null,
        client_id: null,
        edited_at: null,
        deleted_at: null,
        created_at: now.toISOString(),
      };
      await tx.insertMessage(r);
      await tx.updateConversation(conversationId, { last_seq: seq, rev, last_message_at: r.created_at, updated_at: r.created_at });
      await tx.enqueue([{ channel: channelOf(conversationId), event: 'message', payload: { seq, from: null, rev } }, ...(await this.userHints(tx, conversationId, rev))], now);
      return r;
    });
    return this.oneMessage(row);
  }

  private seqOf(v: unknown): number {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ChatError(404, 'not_found', 'Message not found.');
    return n;
  }

  async edit(ctx: ChatContext, id: string, seqParam: unknown, body: unknown): Promise<MessageJson> {
    const { conv } = await this.access(ctx, id);
    if (!isObject(body)) throw invalid('text', 'A JSON body is required.');
    const seq = this.seqOf(seqParam);
    const text = body.text;
    if (typeof text !== 'string' || !text.trim()) throw invalid('text', 'text is required.');
    if ([...text].length > this.maxText) throw invalid('text', `text is longer than ${this.maxText} characters.`);
    const metadata = metadataOf(body.metadata);
    await this.allow('message.edit', ctx, conv, { seq });
    const now = this.now();
    const row = await this.commit(async (tx) => {
      const { conv: locked } = await this.lockAccess(tx, ctx, id);
      const msg = await tx.messageBySeq(id, seq);
      if (!msg) throw new ChatError(404, 'not_found', 'Message not found.');
      if (msg.sender_id !== ctx.user.id || msg.kind !== 'text') throw new ChatError(403, 'forbidden', 'Only the sender can edit a message.');
      if (msg.deleted_at) throw new ChatError(409, 'conflict', 'This message was deleted.');
      const rev = locked.rev + 1;
      const patch: Partial<MessageRow> = { text, rev, edited_at: now.toISOString(), ...(metadata !== undefined ? { metadata } : {}) };
      await tx.updateMessage(msg.id, patch);
      await tx.updateConversation(id, { rev, updated_at: now.toISOString() });
      await tx.enqueue([{ channel: channelOf(id), event: 'message.updated', payload: { seq, rev } }, ...(await this.userHints(tx, id, rev))], now);
      return { ...msg, ...patch } as MessageRow;
    });
    return this.oneMessage(row);
  }

  async remove(ctx: ChatContext, id: string, seqParam: unknown): Promise<MessageJson> {
    const { conv } = await this.access(ctx, id);
    const seq = this.seqOf(seqParam);
    await this.allow('message.delete', ctx, conv, { seq });
    const now = this.now();
    const row = await this.commit(async (tx) => {
      const { conv: locked, member } = await this.lockAccess(tx, ctx, id);
      const msg = await tx.messageBySeq(id, seq);
      if (!msg) throw new ChatError(404, 'not_found', 'Message not found.');
      const moderator = member.role === 'owner' || member.role === 'admin';
      if (msg.sender_id !== ctx.user.id && !moderator) throw new ChatError(403, 'forbidden', 'Only the sender or an owner/admin can delete a message.');
      if (msg.deleted_at) return msg;
      const rev = locked.rev + 1;
      const patch: Partial<MessageRow> = { text: '', metadata: null, rev, deleted_at: now.toISOString() };
      await tx.updateMessage(msg.id, patch);
      await tx.clearReactions(msg.id);
      await tx.updateConversation(id, { rev, updated_at: now.toISOString() });
      await tx.enqueue([{ channel: channelOf(id), event: 'message.deleted', payload: { seq, rev } }, ...(await this.userHints(tx, id, rev))], now);
      return { ...msg, ...patch } as MessageRow;
    });
    return this.oneMessage(row);
  }

  async react(ctx: ChatContext, id: string, seqParam: unknown, emojiParam: unknown, add: boolean): Promise<MessageJson> {
    const { conv } = await this.access(ctx, id);
    const seq = this.seqOf(seqParam);
    const emoji = typeof emojiParam === 'string' ? emojiParam : '';
    if (!emoji || emoji.length > 32) throw invalid('emoji', 'emoji must be 1–32 characters.');
    await this.allow('reaction', ctx, conv, { seq, emoji, add });
    const now = this.now();
    const row = await this.commit(async (tx) => {
      const { conv: locked } = await this.lockAccess(tx, ctx, id);
      const msg = await tx.messageBySeq(id, seq);
      if (!msg) throw new ChatError(404, 'not_found', 'Message not found.');
      if (msg.deleted_at) throw new ChatError(409, 'conflict', 'This message was deleted.');
      let changed: boolean;
      if (add) {
        const has = (await tx.reactions([msg.id])).some((r) => r.user_id === ctx.user.id && r.emoji === emoji);
        if (!has) await tx.addReaction({ message_id: msg.id, user_id: ctx.user.id, emoji, created_at: now.toISOString() });
        changed = !has;
      } else {
        changed = (await tx.removeReaction(msg.id, ctx.user.id, emoji)) > 0;
      }
      if (!changed) return msg;
      const rev = locked.rev + 1;
      await tx.updateMessage(msg.id, { rev });
      await tx.updateConversation(id, { rev, updated_at: now.toISOString() });
      await tx.enqueue([{ channel: channelOf(id), event: 'reaction', payload: { seq, rev } }], now);
      return { ...msg, rev };
    });
    return this.oneMessage(row);
  }

  async read(ctx: ChatContext, id: string, body: unknown) {
    const { conv } = await this.access(ctx, id);
    const seq = intParam(isObject(body) ? body.seq : undefined, 'seq', 0);
    if (seq === undefined) throw invalid('seq', 'seq is required.');
    await this.allow('read', ctx, conv, { seq });
    const now = this.now();
    const last = await this.commit(async (tx) => {
      const { conv: locked, member } = await this.lockAccess(tx, ctx, id);
      const next = Math.max(member.last_read_seq, Math.min(seq, locked.last_seq));
      if (next !== member.last_read_seq) {
        await tx.updateMember(id, ctx.user.id, { last_read_seq: next });
        await tx.enqueue([{ channel: channelOf(id), event: 'read', payload: { user: ctx.user.id, seq: next } }], now);
      }
      return next;
    });
    const unread = (await this.store.unreadCounts(ctx.user.id, [id])).get(id) ?? 0;
    return { last_read_seq: last, unread };
  }

  async typing(ctx: ChatContext, id: string, body: unknown): Promise<void> {
    const { conv } = await this.access(ctx, id);
    await this.allow('typing', ctx, conv);
    const step = isObject(body) && typeof body.step === 'string' && /^[a-z_]{1,32}$/.test(body.step) ? body.step : undefined;
    if (this.options.publishEphemeral) {
      await this.options.publishEphemeral(channelOf(id), 'typing', { from: ctx.user.id, ...(step ? { step } : {}) });
    }
  }

  async search(ctx: ChatContext, id: string, q: unknown) {
    const { conv } = await this.access(ctx, id);
    const query = typeof q === 'string' ? q.trim() : '';
    if ([...query].length < 2) throw invalid('q', 'q needs at least 2 characters.');
    await this.allow('search', ctx, conv, { q: query });
    return { messages: await this.messagesJson(await this.store.search(id, query.slice(0, 200), 50)) };
  }

  // ---- channels ----------------------------------------------------------

  /** Whether the user may subscribe to a chat channel. Other channel names answer `null` (not ours). */
  async canJoin(ctx: ChatContext, channel: string): Promise<boolean | null> {
    if (channel.startsWith('private-chat-user.')) return channel.slice('private-chat-user.'.length) === ctx.user.id;
    if (!channel.startsWith('private-chat.')) return null;
    const id = channel.slice('private-chat.'.length);
    try {
      const { conv } = await this.access(ctx, id);
      await this.allow('channel.join', ctx, conv, { channel });
      return true;
    } catch (e) {
      if (e instanceof ChatError) return false;
      throw e;
    }
  }

  /** Channel auth for `private-chat.*` / `private-chat-user.*`: `{ auth }`, or a 403 ChatError. */
  async authorizeChannel(ctx: ChatContext, socketId: string, channel: string): Promise<{ auth: string }> {
    if (!/^\d+\.\d+$/.test(socketId)) throw invalid('socket_id', 'socket_id is missing or malformed.');
    const ok = await this.canJoin(ctx, channel);
    if (!ok) throw new ChatError(403, 'forbidden', 'Not allowed on this channel.');
    const creds = this.options.credentials;
    if (!creds?.key || !creds.secret) throw new ChatError(500, 'error', 'Hibira credentials are not configured (HIBIRA_KEY, HIBIRA_SECRET).');
    const signature = createHmac('sha256', creds.secret).update(`${socketId}:${channel}`).digest('hex');
    return { auth: `${creds.key}:${signature}` };
  }
}

export { ROLES };
