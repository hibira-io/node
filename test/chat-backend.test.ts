import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Kysely } from 'kysely';
import { ChatError, ChatService, KyselyChatStore, OutboxWorker, backoffMs, chatMigrations, createChatBackend, hibiraPublisher, migrateChat, ulid } from '../src/chat-backend';
import { hasDriver, testDb } from './chat-backend/db';
import { assertSigned, fakeApi } from './helpers';

const skip = hasDriver() ? false : `no ${process.env.CHAT_DB ?? 'sqlite'} driver (better-sqlite3 needs Node 22+)`;
const A = { user: { id: 'u-a', name: 'Aoi' } };
const B = { user: { id: 'u-b' } };
const C = { user: { id: 'u-c' } };

let db: Kysely<any>;
let store: KyselyChatStore;
let svc: ChatService;
let commits = 0;

async function outbox() {
  return (await db.selectFrom('t_outbox').selectAll().orderBy('id').execute()).map((r: any) => ({
    channel: r.channel,
    event: r.event,
    payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
  }));
}

before(async () => {
  if (skip) return;
  db = testDb();
  await migrateChat(db, { tablePrefix: 't_', direction: 'down' }).catch(() => undefined);
  for (const t of ['t_outbox', 't_reactions', 't_messages', 't_conversation_members', 't_conversations', 't_migrations']) {
    await db.schema.dropTable(t).ifExists().execute();
  }
  await migrateChat(db, { tablePrefix: 't_' });
  store = new KyselyChatStore(db, { tablePrefix: 't_' });
  svc = new ChatService(store, { onCommitted: () => commits++ });
});

after(async () => {
  if (!skip) await db.destroy();
});

test('ulid is 26 Crockford chars and sorts by time', () => {
  const a = ulid(1_700_000_000_000);
  const b = ulid(1_700_000_000_001);
  assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(a < b);
});

test('backoff doubles from 1 s, caps at 5 min and has jitter', () => {
  assert.equal(backoffMs(1, 1000, 300_000, () => 1), 1000);
  assert.equal(backoffMs(3, 1000, 300_000, () => 1), 4000);
  assert.equal(backoffMs(30, 1000, 300_000, () => 1), 300_000);
  assert.equal(backoffMs(3, 1000, 300_000, () => 0), 2000);
});

test('migrations are idempotent and expose Kysely migrations', { skip }, async () => {
  assert.deepEqual(await migrateChat(db, { tablePrefix: 't_' }), []);
  const m = chatMigrations({ tablePrefix: 'x_', dialect: 'postgres' });
  assert.deepEqual(Object.keys(m), ['2026_12_12_000001_hibira_chat_core']);
});

test('a send writes the message and hint-only outbox rows in one transaction', { skip }, async () => {
  const { conversation } = await svc.createConversation(A, { type: 'group', title: 'Ops', members: ['u-b'] });
  await db.deleteFrom('t_outbox').execute();
  const before = commits;
  const { status, message } = await svc.send(A, conversation.id, { text: 'secret plan', client_id: 'c1' });
  assert.equal(status, 201);
  assert.equal(message.seq, 1);
  assert.equal(commits, before + 1);
  const rows = await outbox();
  assert.deepEqual(rows[0], { channel: `private-chat.${conversation.id}`, event: 'message', payload: { seq: 1, from: 'u-a', rev: message.rev } });
  assert.deepEqual(
    rows.slice(1).map((r) => r.channel).sort(),
    ['private-chat-user.u-a', 'private-chat-user.u-b'],
  );
  assert.ok(!JSON.stringify(rows).includes('secret'), 'hints never carry message text');
});

test('a failed transaction writes no outbox row (persist before publish)', { skip }, async () => {
  const { conversation } = await svc.createConversation(A, { type: 'direct', members: ['u-c'] });
  await db.deleteFrom('t_outbox').execute();
  await assert.rejects(
    store.transaction(async (tx) => {
      await tx.lockConversation(conversation.id);
      await tx.enqueue([{ channel: 'private-chat.x', event: 'message', payload: { seq: 1 } }], new Date());
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal((await outbox()).length, 0);
});

test('local failures are errors, never a fallback', { skip }, async () => {
  const broken = new ChatService({
    ...store,
    findConversation: store.findConversation.bind(store),
    findMember: store.findMember.bind(store),
    transaction: async () => {
      throw new Error('database is down');
    },
  } as any);
  const { conversation } = await svc.createConversation(A, { type: 'direct', members: ['u-b'] });
  await assert.rejects(broken.send(A, conversation.id, { text: 'hi' }), /database is down/);
});

test('direct conversations: concurrent creates give one conversation', { skip }, async () => {
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => svc.createConversation(i % 2 ? A : { user: { id: 'u-z' } }, { type: 'direct', members: [i % 2 ? 'u-z' : 'u-a'] })));
  assert.equal(new Set(results.map((r) => r.conversation.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
});

test('tenants are isolated even for the same user ID', { skip }, async () => {
  const t1 = { user: { id: 'same' }, tenant: 'one' };
  const t2 = { user: { id: 'same' }, tenant: 'two' };
  const { conversation } = await svc.createConversation(t1, { type: 'direct', members: ['other'] });
  await assert.rejects(svc.getConversation(t2, conversation.id), (e: ChatError) => e.status === 404);
  assert.equal(await svc.canJoin(t2, `private-chat.${conversation.id}`), false);
  const other = await svc.createConversation(t2, { type: 'direct', members: ['other'] });
  assert.notEqual(other.conversation.id, conversation.id, 'direct_key includes the tenant');
});

test('member removal sends member.removed + conversation.removed and blocks channel auth', { skip }, async () => {
  const removed: string[] = [];
  const s = new ChatService(store, { credentials: { key: 'k', secret: 's' }, onMemberRemoved: (_c, u) => void removed.push(u) });
  const { conversation } = await s.createConversation(A, { type: 'group', members: ['u-b', 'u-c'] });
  assert.match((await s.authorizeChannel(B, '1.2', conversation.channel)).auth, /^k:[0-9a-f]{64}$/);
  await db.deleteFrom('t_outbox').execute();
  await s.removeMember(A, conversation.id, 'u-b');
  const rows = await outbox();
  assert.ok(rows.some((r) => r.event === 'member.removed' && r.channel === conversation.channel && (r.payload as any).user === 'u-b'));
  assert.ok(rows.some((r) => r.event === 'conversation.removed' && r.channel === 'private-chat-user.u-b'));
  assert.deepEqual(removed, ['u-b']);
  await assert.rejects(s.authorizeChannel(B, '1.2', conversation.channel), (e: ChatError) => e.status === 403);
  await assert.rejects(s.authorizeChannel(B, '1.2', 'private-chat-user.u-a'), (e: ChatError) => e.status === 403);
  assert.equal(await s.canJoin(B, 'presence-other'), null, 'other channels are not ours');
  // Re-adding restores access without old unread messages.
  await s.send(A, conversation.id, { text: 'while away' });
  await s.addMember(A, conversation.id, { user_id: 'u-b' });
  assert.equal((await s.getConversation(B, conversation.id)).unread, 0);
});

test('roles: admins remove members, members cannot; only owners add admins', { skip }, async () => {
  const { conversation } = await svc.createConversation(A, { type: 'group', members: ['u-b', 'u-c'] });
  await assert.rejects(svc.addMember(B, conversation.id, { user_id: 'u-d' }), (e: ChatError) => e.status === 403);
  await svc.addMember(A, conversation.id, { user_id: 'u-d', role: 'admin' });
  await assert.rejects(svc.addMember({ user: { id: 'u-d' } }, conversation.id, { user_id: 'u-e', role: 'admin' }), (e: ChatError) => e.status === 403);
  await svc.removeMember({ user: { id: 'u-d' } }, conversation.id, 'u-c');
  await assert.rejects(svc.removeMember({ user: { id: 'u-d' } }, conversation.id, 'u-a'), (e: ChatError) => e.status === 403);
  await svc.removeMember(B, conversation.id, 'u-b'); // leave
  assert.deepEqual((await svc.listMembers(A, conversation.id)).members.map((m) => m.user_id).sort(), ['u-a', 'u-d']);
});

test('policy hook can deny any action with 403', { skip }, async () => {
  const s = new ChatService(store, { authorize: (action) => action !== 'message.send' });
  const { conversation } = await s.createConversation(A, { type: 'direct', members: ['u-q'] });
  await assert.rejects(s.send(A, conversation.id, { text: 'x' }), (e: ChatError) => e.status === 403 && e.code === 'forbidden');
});

test('system messages have no sender and do not count as unread', { skip }, async () => {
  const { conversation } = await svc.createConversation(A, { type: 'group', members: ['u-b'] });
  const m = await svc.systemMessage(conversation.id, 'Order shipped');
  assert.equal(m.sender, null);
  assert.equal(m.kind, 'system');
  assert.equal((await svc.getConversation(B, conversation.id)).unread, 0);
});

test('search, replies, mute and archive', { skip }, async () => {
  const { conversation } = await svc.createConversation(A, { type: 'group', members: ['u-b'] });
  await svc.send(A, conversation.id, { text: 'Invoice 100% paid_now' });
  const reply = await svc.send(B, conversation.id, { text: 'thanks', reply_to: 1 });
  assert.equal(reply.message.reply_to, 1);
  await assert.rejects(svc.send(B, conversation.id, { text: 'x', reply_to: 99 }), (e: ChatError) => e.status === 422);
  assert.equal((await svc.search(A, conversation.id, '100%')).messages.length, 1);
  assert.equal((await svc.search(A, conversation.id, 'invoice')).messages.length, 1);
  assert.equal((await svc.search(A, conversation.id, 'i_v')).messages.length, 0, 'LIKE wildcards are escaped');
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const muted = await svc.updateConversation(B, conversation.id, { muted_until: until, archived: true });
  assert.equal(muted.muted, true);
  assert.equal(muted.archived, true);
  const list = await svc.listConversations(B, { archived: 'true' });
  assert.ok(list.conversations.some((c) => c.id === conversation.id));
  await assert.rejects(svc.updateConversation(B, conversation.id, { title: 'x' }), (e: ChatError) => e.status === 403);
});

test('conversation list pages with a cursor, latest activity first', { skip }, async () => {
  const me = { user: { id: 'u-pager' } };
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const { conversation } = await svc.createConversation(me, { type: 'group', title: `g${i}`, members: [] });
    await svc.send(me, conversation.id, { text: `m${i}` });
    ids.push(conversation.id);
    await new Promise((r) => setTimeout(r, 5));
  }
  const p1 = await svc.listConversations(me, { limit: 2 });
  const p2 = await svc.listConversations(me, { limit: 2, cursor: p1.next_cursor });
  const p3 = await svc.listConversations(me, { limit: 2, cursor: p2.next_cursor });
  assert.deepEqual([...p1.conversations, ...p2.conversations, ...p3.conversations].map((c) => c.id), [...ids].reverse());
  assert.equal(p3.next_cursor, null);
});

test('outbox worker: groups channels, retries with backoff, dead-letters', { skip }, async () => {
  await db.deleteFrom('t_outbox').execute();
  const { conversation } = await svc.createConversation(A, { type: 'group', members: ['u-b'] });
  await svc.send(A, conversation.id, { text: 'hello' });
  let t = Date.now();
  const calls: Array<{ channels: string[]; event: string }> = [];
  let fail = true;
  const errors: unknown[] = [];
  const w = new OutboxWorker(
    store,
    async (channels, event) => {
      if (fail) throw new Error('down');
      calls.push({ channels, event });
    },
    { maxAttempts: 3, now: () => new Date(t), onError: (e) => errors.push(e), pruneAfterMs: 0 },
  );
  const first = await w.runOnce();
  assert.equal(first.published, 0);
  assert.ok(first.failed > 0);
  assert.equal((await w.runOnce()).failed, 0, 'not retried before its backoff');
  fail = false;
  t += 2_000;
  const second = await w.runOnce();
  assert.equal(second.failed, 0);
  assert.ok(second.published > 0);
  const conversationHints = calls.find((c) => c.event === 'conversation' && c.channels.length === 2);
  assert.ok(conversationHints, 'identical user-channel hints go out as one multi-channel publish');
  const stats = await store.outboxStats();
  assert.equal(stats.pending, 0);

  await svc.send(A, conversation.id, { text: 'again' });
  fail = true;
  for (let i = 0; i < 3; i++) {
    t += 400_000;
    await w.runOnce();
  }
  assert.ok((await store.outboxStats()).dead > 0, 'dead-lettered after maxAttempts');
  const last = await db.selectFrom('t_outbox').select('last_error').where('dead_at', 'is not', null).executeTakeFirst();
  assert.equal(last?.last_error, 'Error', 'only the error class is stored');
  assert.ok((await store.retryDead(new Date(t))) > 0);
  fail = false;
  await w.drain();
  assert.deepEqual(await store.outboxStats().then((s) => [s.pending, s.dead]), [0, 0]);
});

test('two workers never claim the same row while a lease holds', { skip }, async () => {
  await db.deleteFrom('t_outbox').execute();
  await store.transaction((tx) => tx.enqueue(Array.from({ length: 10 }, (_, i) => ({ channel: `private-chat.c${i}`, event: 'message', payload: { seq: i } })), new Date()));
  const now = new Date();
  const lease = new Date(now.getTime() + 30_000);
  const [a, b] = await Promise.all([store.claimOutbox(now, lease, 10), store.claimOutbox(now, lease, 10)]);
  const ids = [...a, ...b].map((r) => r.id);
  assert.equal(ids.length, 10);
  assert.equal(new Set(ids).size, 10);
  assert.equal((await store.claimOutbox(now, lease, 10)).length, 0);
  // An expired lease (crashed worker) is claimed again.
  assert.equal((await store.claimOutbox(new Date(lease.getTime() + 1), new Date(lease.getTime() + 30_000), 10)).length, 10);
});

test('hibiraPublisher signs POST /apps/{id}/events with the hint as data', async () => {
  const api = await fakeApi([{ body: {} }]);
  const publish = hibiraPublisher(api.hibira.options);
  await publish(['private-chat.1', 'private-chat-user.2'], 'message', { seq: 1, rev: 2 });
  const [req] = api.seen;
  assert.equal(req.method, 'POST');
  assert.equal(req.path, '/apps/1/events');
  assertSigned(req);
  assert.deepEqual(JSON.parse(req.body), { name: 'message', channels: ['private-chat.1', 'private-chat-user.2'], data: '{"seq":1,"rev":2}' });
  await api.close();
});

test('rate limits answer 429 with Retry-After', { skip }, async () => {
  const backend = createChatBackend({ db, tablePrefix: 't_', resolveUser: () => null, worker: false, publisher: async () => {}, rateLimit: { sendsPerMinute: 2 } });
  const { conversation } = await backend.service.createConversation(A, { type: 'direct', members: ['u-rl'] });
  const sendOnce = () => backend.handle(A, { method: 'POST', path: `/conversations/${conversation.id}/messages`, query: {}, body: { text: 'x' } });
  assert.equal((await sendOnce()).status, 201);
  assert.equal((await sendOnce()).status, 201);
  const third = await sendOnce();
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers?.['Retry-After']) > 0);
  assert.equal((third.body as any).error.code, 'rate_limited');
});
