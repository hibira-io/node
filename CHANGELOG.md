# Changelog

## Unreleased

- **Customer-managed chat**: `@hibira-io/node/chat-backend` (new subpath, optional peer `kysely` ≥ 0.27.4 < 0.30). A chat backend on the app's own PostgreSQL, MySQL/MariaDB or SQLite database: conversations, members, messages, read receipts, reactions, search, mute/archive and system messages, served as the routes of the shared spec (chat-ui PROTOCOL v1.1) through Express and Fastify, with channel auth for `private-chat.*` and `private-chat-user.*`. Hint-only realtime payloads through a transactional outbox (lease claims, backoff, dead letter). `hibira-chat` CLI: `migrate`, `sql`, `outbox:work`, `outbox:status`, `outbox:retry-dead`, `outbox:prune`. Passes the shared conformance suite on all three databases.
- Live Chat's widget script now loads from `https://api.hibira.io/live-chat/w/v1.js`, Live Chat's new address. The old `https://chat.hibira.io/w/v1.js` keeps working; sites with a Content Security Policy should allow `https://api.hibira.io`.

## 0.1.0

- First release.
- Chat API: `hibira.chat` for conversations, members, messages, read receipts, system messages and a user's conversations.
- Live Chat: `liveChatUserHash()`, `liveChatIdentity()` and `liveChatScriptTag()` for verified visitors, with Express, Koa and Fastify middleware.
- Approvals: `hibira.approvals` (`request`, `get`, `wait`, `reply`) and `verifyApprovalCallback()` for signed `callback_url` deliveries.
