import { type ColumnDataType, type Kysely, sql } from 'kysely';

/** Same shape as Kysely's `Migration`, so these also fit your own Migrator's provider. */
export interface ChatMigration {
  up(db: Kysely<any>): Promise<void>;
  down?(db: Kysely<any>): Promise<void>;
}

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

/** Table names with the app's prefix (default `chat_`). */
export interface ChatTables {
  conversations: string;
  members: string;
  messages: string;
  reactions: string;
  outbox: string;
}

export function chatTables(prefix = 'chat_'): ChatTables {
  if (!/^[A-Za-z0-9_]*$/.test(prefix)) throw new TypeError('tablePrefix may only contain letters, digits and _');
  return {
    conversations: `${prefix}conversations`,
    members: `${prefix}conversation_members`,
    messages: `${prefix}messages`,
    reactions: `${prefix}reactions`,
    outbox: `${prefix}outbox`,
  };
}

/** Reads the SQL dialect from a Kysely instance (PostgreSQL, MySQL/MariaDB or SQLite). */
export function detectDialect(db: Kysely<any>): Dialect {
  const adapter = db.getExecutor().adapter as { constructor: { name: string } };
  const name = adapter.constructor.name.toLowerCase();
  if (name.includes('postgres') || name.includes('pglite')) return 'postgres';
  if (name.includes('mysql')) return 'mysql';
  if (name.includes('sqlite')) return 'sqlite';
  throw new Error(`@hibira-io/node/chat-backend: unsupported Kysely dialect ${adapter.constructor.name}; pass \`dialect\` explicitly`);
}

function types(dialect: Dialect) {
  const ts: ColumnDataType | ReturnType<typeof sql> =
    dialect === 'postgres' ? 'timestamptz' : dialect === 'mysql' ? sql`datetime(3)` : 'text';
  const json: ColumnDataType = dialect === 'postgres' ? 'jsonb' : dialect === 'mysql' ? 'json' : 'text';
  return { ts: ts as ColumnDataType, json };
}

function bigId(dialect: Dialect) {
  return (table: any) =>
    dialect === 'postgres'
      ? table.addColumn('id', 'bigserial', (c: any) => c.primaryKey())
      : dialect === 'mysql'
        ? table.addColumn('id', 'bigint', (c: any) => c.primaryKey().autoIncrement())
        : table.addColumn('id', 'integer', (c: any) => c.primaryKey().autoIncrement());
}

/**
 * The chat tables as Kysely migrations (spec/schema.md). Add them to your own
 * Migrator's provider, or run `migrateChat()` which keeps its own history table.
 */
export function chatMigrations(options: { tablePrefix?: string; dialect: Dialect }): Record<string, ChatMigration> {
  const t = chatTables(options.tablePrefix);
  const { ts, json } = types(options.dialect);
  const d = options.dialect;
  const p = options.tablePrefix ?? 'chat_';
  // MySQL has no CREATE INDEX IF NOT EXISTS; the migrator runs each migration once anyway.
  const index = (db: Kysely<any>, name: string) => (d === 'mysql' ? db.schema.createIndex(name) : db.schema.createIndex(name).ifNotExists());
  return {
    '2026_12_12_000001_hibira_chat_core': {
      async up(db: Kysely<any>) {
        await db.schema
          .createTable(t.conversations)
          .ifNotExists()
          .addColumn('id', 'varchar(26)', (c) => c.primaryKey())
          .addColumn('tenant_id', 'varchar(64)')
          .addColumn('type', 'varchar(16)', (c) => c.notNull())
          .addColumn('direct_key', 'varchar(64)', (c) => c.unique())
          .addColumn('title', 'varchar(255)')
          .addColumn('visibility', 'varchar(16)', (c) => c.notNull().defaultTo('private'))
          .addColumn('metadata', json)
          .addColumn('last_seq', 'bigint', (c) => c.notNull().defaultTo(0))
          .addColumn('rev', 'bigint', (c) => c.notNull().defaultTo(0))
          .addColumn('last_message_at', ts)
          .addColumn('created_by', 'varchar(64)')
          .addColumn('created_at', ts, (c) => c.notNull())
          .addColumn('updated_at', ts, (c) => c.notNull())
          .execute();
        await index(db, `${p}conversations_tenant_idx`).on(t.conversations).column('tenant_id').execute();
        await index(db, `${p}conversations_activity_idx`).on(t.conversations).column('last_message_at').execute();

        await bigId(d)(db.schema.createTable(t.members).ifNotExists())
          .addColumn('conversation_id', 'varchar(26)', (c: any) => c.notNull())
          .addColumn('user_id', 'varchar(64)', (c: any) => c.notNull())
          .addColumn('role', 'varchar(16)', (c: any) => c.notNull().defaultTo('member'))
          .addColumn('last_read_seq', 'bigint', (c: any) => c.notNull().defaultTo(0))
          .addColumn('muted_until', ts)
          .addColumn('archived_at', ts)
          .addColumn('joined_at', ts, (c: any) => c.notNull())
          .addColumn('left_at', ts)
          .addUniqueConstraint(`${p}members_conversation_user_unique`, ['conversation_id', 'user_id'])
          .addForeignKeyConstraint(`${p}members_conversation_fk`, ['conversation_id'], t.conversations, ['id'], (c: any) => c.onDelete('cascade'))
          .execute();
        await index(db, `${p}members_user_idx`).on(t.members).columns(['user_id', 'left_at']).execute();

        await db.schema
          .createTable(t.messages)
          .ifNotExists()
          .addColumn('id', 'varchar(26)', (c) => c.primaryKey())
          .addColumn('conversation_id', 'varchar(26)', (c) => c.notNull())
          .addColumn('seq', 'bigint', (c) => c.notNull())
          .addColumn('rev', 'bigint', (c) => c.notNull())
          .addColumn('sender_id', 'varchar(64)')
          .addColumn('kind', 'varchar(16)', (c) => c.notNull().defaultTo('text'))
          .addColumn('text', 'text', (c) => c.notNull())
          .addColumn('metadata', json)
          .addColumn('reply_to_seq', 'bigint')
          .addColumn('forwarded_from', json)
          .addColumn('client_id', 'varchar(64)')
          .addColumn('edited_at', ts)
          .addColumn('deleted_at', ts)
          .addColumn('created_at', ts, (c) => c.notNull())
          .addUniqueConstraint(`${p}messages_conversation_seq_unique`, ['conversation_id', 'seq'])
          .addUniqueConstraint(`${p}messages_client_unique`, ['conversation_id', 'sender_id', 'client_id'])
          .addForeignKeyConstraint(`${p}messages_conversation_fk`, ['conversation_id'], t.conversations, ['id'], (c) => c.onDelete('cascade'))
          .execute();
        await index(db, `${p}messages_rev_idx`).on(t.messages).columns(['conversation_id', 'rev']).execute();

        await db.schema
          .createTable(t.reactions)
          .ifNotExists()
          .addColumn('message_id', 'varchar(26)', (c) => c.notNull())
          .addColumn('user_id', 'varchar(64)', (c) => c.notNull())
          .addColumn('emoji', 'varchar(32)', (c) => c.notNull())
          .addColumn('created_at', ts, (c) => c.notNull())
          .addPrimaryKeyConstraint(`${p}reactions_pk`, ['message_id', 'user_id', 'emoji'])
          .addForeignKeyConstraint(`${p}reactions_message_fk`, ['message_id'], t.messages, ['id'], (c) => c.onDelete('cascade'))
          .execute();

        await bigId(d)(db.schema.createTable(t.outbox).ifNotExists())
          .addColumn('channel', 'varchar(200)', (c: any) => c.notNull())
          .addColumn('event', 'varchar(64)', (c: any) => c.notNull())
          .addColumn('payload', json, (c: any) => c.notNull())
          .addColumn('attempts', 'integer', (c: any) => c.notNull().defaultTo(0))
          .addColumn('available_at', ts, (c: any) => c.notNull())
          .addColumn('claimed_until', ts)
          .addColumn('published_at', ts)
          .addColumn('dead_at', ts)
          .addColumn('last_error', 'varchar(500)')
          .addColumn('created_at', ts, (c: any) => c.notNull())
          .execute();
        await index(db, `${p}outbox_pending_idx`)
          .on(t.outbox)
          .columns(['published_at', 'dead_at', 'available_at'])
          .execute();
      },
      async down(db: Kysely<any>) {
        for (const name of [t.outbox, t.reactions, t.messages, t.members, t.conversations]) {
          await db.schema.dropTable(name).ifExists().execute();
        }
      },
    },
  };
}

/**
 * Creates or updates the chat tables. Keeps its own history table
 * (`<prefix>migrations`), so it never touches the app's migration history.
 */
export async function migrateChat(
  db: Kysely<any>,
  options: { tablePrefix?: string; dialect?: Dialect; direction?: 'up' | 'down' } = {},
): Promise<string[]> {
  const dialect = options.dialect ?? detectDialect(db);
  const migrations = chatMigrations({ tablePrefix: options.tablePrefix, dialect });
  const history = `${options.tablePrefix ?? 'chat_'}migrations`;
  await db.schema
    .createTable(history)
    .ifNotExists()
    .addColumn('name', 'varchar(191)', (c) => c.primaryKey())
    .addColumn('applied_at', 'varchar(32)', (c) => c.notNull())
    .execute();
  const applied = new Set((await db.selectFrom(history).select('name').execute()).map((r: any) => r.name as string));
  const done: string[] = [];
  if (options.direction === 'down') {
    const last = Object.keys(migrations).filter((n) => applied.has(n)).pop();
    if (last) {
      await migrations[last].down?.(db);
      await db.deleteFrom(history).where('name', '=', last).execute();
      done.push(last);
    }
    return done;
  }
  for (const [name, m] of Object.entries(migrations)) {
    if (applied.has(name)) continue;
    await m.up(db);
    await db.insertInto(history).values({ name, applied_at: new Date().toISOString() }).execute();
    done.push(name);
  }
  return done;
}
