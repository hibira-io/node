#!/usr/bin/env node
// hibira-chat: migrations, DDL and the outbox worker for @hibira-io/node/chat-backend.
//
//   hibira-chat sql --dialect postgres|mysql|sqlite [--prefix chat_]   print the CREATE TABLE statements
//   hibira-chat migrate [--config file]                                 create/update the tables
//   hibira-chat outbox:work [--config file]                             publish hints until stopped
//   hibira-chat outbox:status | outbox:retry-dead | outbox:prune [--hours 24]
//
// The config file (default ./hibira-chat.config.js, .cjs or .mjs) exports
// `{ db, tablePrefix?, hibira?, publisher? }` (or a function returning it),
// where `db` is your app's Kysely instance.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DummyDriver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely';
import { hibiraPublisher, OutboxWorker } from './outbox';
import { type Dialect, chatMigrations, migrateChat } from './schema';
import { KyselyChatStore } from './store';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** The DDL of the chat tables for one dialect, for apps that migrate with another tool (Prisma, TypeORM, Drizzle, Knex). */
export async function chatDdl(dialect: Dialect, tablePrefix = 'chat_'): Promise<string[]> {
  const statements: string[] = [];
  const parts = {
    postgres: [PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler],
    mysql: [MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler],
    sqlite: [SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler],
  }[dialect] as any[];
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new parts[0](),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k: Kysely<any>) => new parts[1](k),
      createQueryCompiler: () => new parts[2](),
    },
    log: (e) => {
      if (e.level === 'query') statements.push(e.query.sql + ';');
    },
  });
  for (const m of Object.values(chatMigrations({ dialect, tablePrefix }))) await m.up(db as Kysely<any>);
  await db.destroy();
  return statements;
}

async function loadConfig() {
  const given = arg('config');
  const candidates = given ? [given] : ['hibira-chat.config.js', 'hibira-chat.config.cjs', 'hibira-chat.config.mjs'];
  const file = candidates.map((f) => resolve(f)).find((f) => existsSync(f));
  if (!file) throw new Error(`No config file (${candidates.join(', ')}). It exports { db } with your Kysely instance.`);
  const mod = await import(pathToFileURL(file).href);
  let cfg = mod.default ?? mod;
  if (typeof cfg === 'function') cfg = await cfg();
  if (cfg?.default) cfg = cfg.default;
  if (!cfg?.db) throw new Error(`${file} must export { db } (a Kysely instance)`);
  return cfg as { db: Kysely<any>; tablePrefix?: string; hibira?: any; publisher?: any; worker?: any };
}

async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log('hibira-chat sql|migrate|outbox:work|outbox:status|outbox:retry-dead|outbox:prune  (see README)');
    return;
  }
  if (cmd === 'sql') {
    const dialect = (arg('dialect') ?? 'postgres') as Dialect;
    if (!['postgres', 'mysql', 'sqlite'].includes(dialect)) throw new Error('--dialect is postgres, mysql or sqlite');
    console.log((await chatDdl(dialect, arg('prefix') ?? 'chat_')).join('\n'));
    return;
  }
  const cfg = await loadConfig();
  const store = new KyselyChatStore(cfg.db, { tablePrefix: cfg.tablePrefix });
  try {
    if (cmd === 'migrate') {
      const done = await migrateChat(cfg.db, { tablePrefix: cfg.tablePrefix });
      console.log(done.length ? `Migrated: ${done.join(', ')}` : 'Nothing to migrate.');
    } else if (cmd === 'outbox:status') {
      const s = await store.outboxStats();
      console.log(`pending ${s.pending}, dead ${s.dead}${s.oldest_pending_at ? `, oldest pending ${s.oldest_pending_at}` : ''}`);
      if (s.dead > 0) process.exitCode = 2;
    } else if (cmd === 'outbox:retry-dead') {
      console.log(`Requeued ${await store.retryDead(new Date())} dead rows.`);
    } else if (cmd === 'outbox:prune') {
      const hours = Number(arg('hours') ?? 24);
      console.log(`Pruned ${await store.pruneOutbox(new Date(Date.now() - hours * 3_600_000))} published rows.`);
    } else if (cmd === 'outbox:work') {
      const worker = new OutboxWorker(store, cfg.publisher ?? hibiraPublisher(cfg.hibira ?? {}), cfg.worker ?? {});
      worker.start();
      console.log('hibira-chat outbox worker running (Ctrl-C to stop)');
      await new Promise<void>((r) => {
        process.once('SIGINT', r);
        process.once('SIGTERM', r);
      });
      await worker.stop();
    } else {
      throw new Error(`Unknown command ${cmd}`);
    }
  } finally {
    await cfg.db.destroy();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`hibira-chat: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
