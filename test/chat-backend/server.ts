// A dev server for the conformance suite: seeded users A/B/C (and T in
// another tenant) with bearer tokens, a fake Hibira publisher, Express or
// Fastify (CHAT_FRAMEWORK). Prints the env for spec/conformance.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createChatBackend } from '../../src/chat-backend';
import { testDb } from './db';

export const USERS: Record<string, { id: string; name: string; tenant: string }> = {
  'token-a': { id: '1001', name: 'Aoi', tenant: 't1' },
  'token-b': { id: 'b-uuid-7f3e', name: 'Ben', tenant: 't1' },
  'token-c': { id: '1003', name: 'Chie', tenant: 't1' },
  'token-t': { id: '1001', name: 'Other tenant', tenant: 't2' },
};

export const published: Array<{ channels: string[]; event: string; data: Record<string, unknown> }> = [];

function userOf(req: any) {
  const h = String(req.headers?.authorization ?? '');
  return h.startsWith('Bearer ') ? USERS[h.slice(7)] : undefined;
}

export async function startServer(framework = process.env.CHAT_FRAMEWORK ?? 'express') {
  const db = testDb();
  const chat = createChatBackend({
    db,
    hibira: { appId: '1', key: 'app-key', secret: 'app-secret' },
    publisher: async (channels, event, data) => {
      published.push({ channels, event, data });
    },
    resolveUser: (req) => {
      const u = userOf(req);
      return u ? { id: u.id, name: u.name } : null;
    },
    resolveTenant: (req) => userOf(req)?.tenant,
    userNames: (ids) => Object.fromEntries(Object.values(USERS).filter((u) => ids.includes(u.id)).map((u) => [u.id, u.name])),
    rateLimit: { sendsPerMinute: 1000, readsPerMinute: 1000 },
    worker: { pollMs: 50 },
  });
  await chat.migrate();
  let url: string;
  let close: () => Promise<void>;
  if (framework === 'fastify') {
    const Fastify = require('fastify');
    const app = Fastify();
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r: any, body: string, done: any) =>
      done(null, Object.fromEntries(new URLSearchParams(body))),
    );
    await app.register(require('@fastify/rate-limit'), { max: 5000, timeWindow: 60_000 });
    await app.register(chat.fastify(), { prefix: '/api/chat' });
    app.post('/broadcasting/auth', { config: { rateLimit: { max: 1000, timeWindow: 60_000 } } }, chat.fastifyChannelAuth());
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    close = async () => {
      await app.close();
    };
  } else {
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use('/api/chat', require('express-rate-limit').rateLimit({ windowMs: 60_000, limit: 5000 }), chat.express());
    const { rateLimit } = require('express-rate-limit');
    const limit = rateLimit({ windowMs: 60_000, limit: 1000 });
    app.post('/broadcasting/auth', limit, chat.expressChannelAuth(), (_req: any, res: any) => res.status(403).json({ error: { code: 'forbidden', message: 'no' } }));
    const server = createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => new Promise((r) => server.close(() => r()));
  }
  return {
    chat,
    db,
    url,
    env: {
      CHAT_BASE_URL: `${url}/api/chat`,
      CHAT_AUTH_URL: `${url}/broadcasting/auth`,
      CHAT_TOKEN_A: 'token-a',
      CHAT_TOKEN_B: 'token-b',
      CHAT_TOKEN_C: 'token-c',
      CHAT_TOKEN_T: 'token-t',
    },
    async stop() {
      await close();
      await chat.close();
      await db.destroy();
    },
  };
}

if (require.main === module) {
  startServer().then((s) => {
    for (const [k, v] of Object.entries(s.env)) console.log(`${k}=${v}`);
  });
}
