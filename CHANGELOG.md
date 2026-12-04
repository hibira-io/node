# Changelog

## Unreleased

- Live Chat's widget script now loads from `https://api.hibira.io/live-chat/w/v1.js`, Live Chat's new address. The old `https://chat.hibira.io/w/v1.js` keeps working; sites with a Content Security Policy should allow `https://api.hibira.io`.

## 0.1.0

- First release.
- Chat API: `hibira.chat` for conversations, members, messages, read receipts, system messages and a user's conversations.
- Live Chat: `liveChatUserHash()`, `liveChatIdentity()` and `liveChatScriptTag()` for verified visitors, with Express, Koa and Fastify middleware.
- Approvals: `hibira.approvals` (`request`, `get`, `wait`, `reply`) and `verifyApprovalCallback()` for signed `callback_url` deliveries.
