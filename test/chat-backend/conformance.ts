// Starts the dev server and runs chat-ui's conformance suite against it.
//   CHAT_CONFORMANCE=path/to/conformance.test.mjs CHAT_DB=sqlite|postgres|mysql CHAT_FRAMEWORK=express|fastify
import { published, startServer } from './server';

async function main() {
  const file = process.env.CHAT_CONFORMANCE;
  if (!file) throw new Error('set CHAT_CONFORMANCE to spec/conformance/conformance.test.mjs from hibira-io/chat-ui');
  const s = await startServer();
  // The suite runs in a child process; the server answers from this one.
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', file], { stdio: 'inherit', env: { ...process.env, ...s.env } });
  const code: number = await new Promise((r) => child.on('exit', (c: number) => r(c ?? 1)));
  await s.chat.worker?.drain();
  // Hint-only payloads: nothing but seq/rev/user IDs ever reaches Hibira.
  const allowed = new Set(['seq', 'from', 'rev', 'user', 'id', 'step']);
  const leaked = published.filter((p) => Object.keys(p.data).some((k) => !allowed.has(k)));
  if (!published.length || leaked.length) {
    console.error(`hint check failed: ${published.length} published, unexpected fields in ${JSON.stringify(leaked.slice(0, 3))}`);
    process.exitCode = 1;
  } else {
    console.log(`hint check: ${published.length} publishes, all hint-only (${[...new Set(published.map((p) => p.event))].join(', ')})`);
  }
  await s.stop();
  process.exit(code || process.exitCode || 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
