# @hibira-io/node

The [Hibira](https://hibira.io) server SDK for Node.js. It has no
dependencies and covers the products that the
[`pusher`](https://www.npmjs.com/package/pusher) package does not:

- **Chat API**: conversations with stored history, read receipts and offline push.
- **Live Chat**: verified visitors for the Hibira Live Chat widget, with Express, Koa and Fastify middleware.
- **Approvals**: ask a person for a decision from your app, an agent or a job, and read the answer.
- **Customer-managed chat** (`@hibira-io/node/chat-backend`): a full chat backend on your own database, with Hibira carrying only realtime hints.

For realtime events and channel auth, use `pusher` pointed at your Hibira
host. For waiting rooms, use
[`@hibira-io/waiting-room`](https://github.com/hibira-io/waiting-room).

## Using an AI coding assistant?

Add the [Hibira MCP server](https://hibira.io/guides) to Claude Code, Cursor
or Codex and ask it to "add Hibira Chat to this app": `setup_project` creates
the app and env values, and `get_integration_guide` hands the assistant these
steps.

## Install

```sh
npm install @hibira-io/node
```

Node 18 or newer. Set the app's credentials from the Hibira console:

```sh
HIBIRA_APP_ID=123
HIBIRA_KEY=...
HIBIRA_SECRET=...            # server only, never in browser code
HIBIRA_HOST=ws.hibira.io     # as shown on the app page
HIBIRA_LIVECHAT_WORKSPACE=ws_...          # Live Chat
HIBIRA_LIVECHAT_IDENTITY_SECRET=...       # Live Chat › Settings › Widget › Verified visitors
```

```ts
import { createHibira } from '@hibira-io/node';

const hibira = createHibira(); // or createHibira({ appId, key, secret, host })
```

## Chat API

The [Chat API](https://hibira.io/chat-api) is in beta per account.

```ts
await hibira.chat.putConversation('order-1042', { name: 'Order #1042', members: ['buyer-7', 'seller-3'] });
await hibira.chat.sendMessage('order-1042', 'seller-3', 'Shipped today!', { push: 'offline' });
await hibira.chat.systemMessage('order-1042', 'Tracking number added');

const page = await hibira.chat.listMessages('order-1042', { after: 0, limit: 50 });
await hibira.chat.markRead('order-1042', 'buyer-7', 12);
const inbox = await hibira.chat.userConversations('buyer-7', { limit: 20 });
```

`getConversation`, `deleteConversation`, `addMembers` and `removeMember`
cover the rest, and `hibira.chat.request('POST', '/conversations/order-1042/typing')`
reaches any other route, signed. Clients receive `chat.*` events on
`#server-to-user-<user_id>` after pusher-js `signin()`. See the
[reference](https://hibira.io/chat-api/reference).

## Customer-managed chat (your database)

`@hibira-io/node/chat-backend` is a complete chat backend that keeps every
conversation, member, message, read receipt and reaction **in your own
database**, through your app's own [Kysely](https://kysely.dev) connection
(PostgreSQL, MySQL/MariaDB or SQLite). Hibira only carries realtime hints
(`seq`, `rev`, user IDs) on private channels, so message text never leaves
your infrastructure. It needs Hibira Realtime (Channels) only: no Chat API
subscription, no Hibira database.

It serves the routes of the shared
[customer-managed chat spec](https://github.com/hibira-io/chat-ui/tree/main/spec)
(PROTOCOL v1.1), so [`@hibira-io/chat-ui`](https://github.com/hibira-io/chat-ui)
and the other Hibira chat clients work against it, and it passes the spec's
conformance suite on all three databases.

| | Managed Chat (`hibira.chat`) | Customer-managed (`chat-backend`) |
|---|---|---|
| Messages stored in | Hibira | Your database |
| Users | Hibira user tokens | Your app's auth (`resolveUser`) |
| Crosses Hibira | Message content | Hints only |
| Needs | Chat API plan | Realtime plan |

```sh
npm install @hibira-io/node kysely pg   # or mysql2, better-sqlite3
```

```ts
import express from 'express';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { createChatBackend } from '@hibira-io/node/chat-backend';

const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.DATABASE_URL }) }) });

const chat = createChatBackend({
  db,                                                   // your app's connection
  resolveUser: (req) => req.user && { id: String(req.user.id), name: req.user.name },
  // resolveTenant: (req) => req.user.teamId,           // optional: scope every query
  // userNames: async (ids) => ...,                      // optional: names in member lists
});
await chat.migrate();                                   // or `npx hibira-chat sql` for your own migration tool

const app = express();
app.use(express.json(), express.urlencoded({ extended: false }));
app.use('/api/chat', yourAuth, chat.express());
app.post('/broadcasting/auth', yourAuth, chat.expressChannelAuth(), yourOtherChannels);
```

Fastify: `await app.register(chat.fastify(), { prefix: '/api/chat' })` and
`app.post('/broadcasting/auth', chat.fastifyChannelAuth())` (register
`@fastify/formbody` so pusher-js's form body is parsed). NestJS:
[`@hibira-io/nestjs`](https://github.com/hibira-io/nestjs) `HibiraChatModule`.

**Routes** (below your prefix): `GET /me`, `GET|POST /conversations`,
`GET|PATCH /conversations/:id`, `GET|POST /conversations/:id/members`,
`DELETE /conversations/:id/members/:user`, `GET|POST /conversations/:id/messages`
(sync with `after` + `since_rev`, history with `before`),
`PATCH|DELETE /conversations/:id/messages/:seq`,
`POST|DELETE …/messages/:seq/reactions`, `POST …/read`, `POST …/typing`,
`GET …/search?q=`. Errors are `{ "error": { "code", "message" } }`; non-members
get 404.

**Channels.** Each conversation is `private-chat.{id}`; each user also gets
`private-chat-user.{id}` for their conversation list. `chat.expressChannelAuth()`
signs them only for current members (and only for the user themselves), and
calls `next()` for any other channel so your own authorizer handles those.
Point pusher-js at your Hibira host with `channelAuthorization.endpoint =
'/broadcasting/auth'`.

**Delivery.** Every change writes its hint to `chat_outbox` in the same
transaction as the change, so nothing is published for a rolled-back write.
An outbox worker publishes at least once (lease-based claims, exponential
backoff 1 s → 5 min with jitter, dead letter after 12 attempts). It runs in
your app process by default; for several processes set `worker: false` and
run `npx hibira-chat outbox:work` (or `chat.createWorker().start()`) where
you want it. `npx hibira-chat outbox:status` shows pending and dead rows,
`outbox:retry-dead` requeues them. Typing is ephemeral and published directly.
A database error is an error: nothing ever falls back to Managed Chat.

**Security.** Membership is checked on every route and channel; the
conversation row is locked for each write (seq is gap-free); `client_id`
makes sends idempotent; tenants are isolated; default limits are 30 writes and
120 reads per user per minute (`rateLimit`). The package never logs message
bodies or tokens. A policy hook (`authorize: (action, ctx, conversation) =>
boolean`) can deny anything. `terminateConnectionsOnRemove: true` also ends a
removed member's `pusher:signin` connections.

**Tables** (prefix `chat_` by default, `tablePrefix` to change):
`chat_conversations`, `chat_conversation_members`, `chat_messages`,
`chat_reactions`, `chat_outbox`, plus `chat_migrations` for its own history.
User IDs are strings, so integer, UUID and ULID keys all work; the package
never creates a user table. Use Prisma, TypeORM or Drizzle for the rest of
your app? `npx hibira-chat sql --dialect postgres` prints the DDL for your
own migration, and the store works on any Kysely connection to the same
database (Prisma users: `prisma-extension-kysely`). For another data layer,
implement the `ChatStore` interface.

**Features.** Core: direct (one per pair) and group conversations, roles
(owner/admin/member), send, history, sync with edits/deletes/reactions,
read receipts, unread counts, typing, idempotent send, outbox. Extended:
replies (`reply_to`), reactions, search, metadata, mute, archive, system
messages (`chat.service.systemMessage()`). Not yet: attachments, mentions,
pins, forwarding, moderation reports, blocking, retention pruning of messages.
Push previews, AI replies and translation are not part of this package;
anything that would send content to an external service must stay opt-in.

| | PostgreSQL 16–17 | MySQL 8.0–8.4 | MariaDB 10.11–11 | SQLite 3 |
|---|---|---|---|---|
| Kysely 0.28, 0.29 | ✓ | ✓ | ✓ | ✓ (better-sqlite3) |
| Row lock per write | `FOR UPDATE` | `FOR UPDATE` | `FOR UPDATE` | single writer |

Node 20 or newer for the chat backend (Kysely 0.29 and better-sqlite3 need 22).
MySQL: create the pool with `timezone: 'Z'`.

## Live Chat

Put the widget on your pages and let signed-in users chat as themselves. Their
ID is signed with the identity secret, so the inbox shows their name and email
and nobody can pretend to be them.

**Express**

```ts
app.use(hibira.liveChat.express({ getUser: (req) => req.user && { id: req.user.id, name: req.user.name, email: req.user.email } }));
// in a template: <%- hibiraLiveChat.scriptTag %>
```

**Koa**: `app.use(hibira.liveChat.koa({ getUser: (ctx) => ctx.state.user }))` sets `ctx.state.hibiraLiveChat`.

**Fastify**: `fastify.addHook('preHandler', hibira.liveChat.fastify({ getUser: (req) => req.user }))` sets `request.hibiraLiveChat`.

Each sets `{ identity, scriptTag }`. For a single-page app, return
`hibira.liveChat.identity(user)` from an endpoint and call
`HibiraLiveChat.identify(identity)` in the browser. `liveChatUserHash(secret, userId)`
and `liveChatScriptTag({ workspace, user, identitySecret, color, lang, launcher, nonce })`
work without a client.

## Approvals

```ts
let approval = await hibira.approvals.request({
  title: 'Refund order #1042 for $89?',
  details: 'Customer says the parcel arrived damaged.',
  options: ['Refund', 'Decline'], // the first option approves
  expiresInMinutes: 120,
});
// share approval.url with whoever decides, then
approval = await hibira.approvals.wait(approval.approval_id, { timeout: 600 });
if (approval.status === 'approved') await refund(order);
```

`get(id, { wait: 25 })` reads one status, holding the request up to 25
seconds. When an approver asks a question (`approval.awaiting_reply`), answer
with `reply(id, '...')`. `channel`, `approvers`, `quorum` and `callbackUrl`
are passed through. With `callbackUrl` set, Hibira POSTs `approval.decided`
or `approval.expired`, signed with the app secret. Check it with the raw body:

```ts
app.post('/hooks/approvals', express.raw({ type: 'application/json' }), (req, res) => {
  const event = hibira.approvals.verifyCallback(req.get('Hibira-Signature'), req.body);
  if (!event) return res.sendStatus(401);
  // event.data.approval.status
  res.sendStatus(204);
});
```

`verifyApprovalCallback(secret, header, body)` does the same without a client.
API errors throw `HibiraApiError` (`status` and `body`).

## Development

```sh
npm install
npm test                                   # SQLite in memory
CHAT_DB=postgres CHAT_DB_URL=postgres://… node --test build/test/chat-backend.test.js
CHAT_CONFORMANCE=../chat-ui/spec/conformance/conformance.test.mjs node build/test/chat-backend/conformance.js
```

## 中文摘要

`@hibira-io/node` 是 [Hibira](https://hibira.io) 的 Node.js 伺服器端 SDK，沒有任何相依套件，補足 `pusher` 套件沒有涵蓋的產品：

- **Chat API**：`hibira.chat` 建立對話、以成員身分發訊息、讀取歷史、標記已讀、系統訊息與使用者的對話列表。
- **Live Chat**：`liveChatUserHash()`、`liveChatIdentity()`、`liveChatScriptTag()` 讓登入使用者以驗證過的身分聊天；提供 Express、Koa、Fastify middleware。
- **Approvals**：`hibira.approvals.request()` 發出需要人決定的請求，`wait()` 等待結果，`verifyApprovalCallback()` 驗證 `callback_url` 的簽名。
- 安裝：`npm install @hibira-io/node`，設定 `HIBIRA_APP_ID` / `HIBIRA_KEY` / `HIBIRA_SECRET`，需要 Node 18 以上。即時事件請用 `pusher` 套件，等候室請用 `@hibira-io/waiting-room`。
- **客戶自管聊天**（`@hibira-io/node/chat-backend`）：完整的聊天後端，對話、成員、訊息、已讀、表情全部存在你自己的資料庫（透過你 App 的 Kysely 連線，支援 PostgreSQL、MySQL/MariaDB、SQLite）。Hibira 只在私有頻道上傳送「有變更」的提示（seq、rev、使用者 ID），不傳訊息內容，也不需要 Chat API 方案。使用者驗證沿用你 App 既有的登入（`resolveUser`）。每次變更都在同一個交易裡寫入 outbox，由 worker 至少送達一次（租約、指數退避、dead letter），`npx hibira-chat outbox:status` 可查看。資料庫出錯就回報錯誤，絕不退回 Managed Chat。提供 Express、Fastify 路由，NestJS 請用 `@hibira-io/nestjs` 的 `HibiraChatModule`。通過 chat-ui 規格的相容性測試。
