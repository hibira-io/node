import { Kysely, MysqlDialect, PostgresDialect, SqliteDialect } from 'kysely';

/** CHAT_DB = sqlite (default, in memory) | postgres | mysql; CHAT_DB_URL for the server ones. */
export function testDb(kind = process.env.CHAT_DB ?? 'sqlite'): Kysely<any> {
  if (kind === 'postgres') {
    const { Pool } = require('pg');
    return new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.CHAT_DB_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/chat', max: 10 }) }) });
  }
  if (kind === 'mysql') {
    const mysql = require('mysql2');
    return new Kysely({
      dialect: new MysqlDialect({ pool: mysql.createPool({ uri: process.env.CHAT_DB_URL ?? 'mysql://root:root@127.0.0.1:3306/chat', connectionLimit: 10, timezone: 'Z', allowPublicKeyRetrieval: true /* local test server only */ }) }),
    });
  }
  const Database = require('better-sqlite3');
  const sqlite = new Database(process.env.CHAT_DB_FILE ?? ':memory:');
  sqlite.pragma('foreign_keys = ON');
  return new Kysely({ dialect: new SqliteDialect({ database: sqlite }) });
}

export function hasDriver(kind = process.env.CHAT_DB ?? 'sqlite'): boolean {
  try {
    if (kind === 'sqlite') {
      // better-sqlite3 13 is built for Node 22+ (older Node CI jobs install without its build).
      if (Number(process.versions.node.split('.')[0]) < 22) return false;
      new (require('better-sqlite3'))(':memory:').close();
    }
    else require(kind === 'postgres' ? 'pg' : 'mysql2');
    return true;
  } catch {
    return false;
  }
}
