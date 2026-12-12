import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

export type WebBridgeDatabase = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  db: WebBridgeDatabase;
  sqlite: Database.Database;
  close(): void;
}

export function resolveDefaultMigrationsFolder(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '../../drizzle');
}

export function openDatabase(dbPath: string): DatabaseHandle {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  const db = drizzle(sqlite, { schema });

  return {
    db,
    sqlite,
    close: () => sqlite.close(),
  };
}

export function initializeDatabase(
  dbPath: string,
  options?: { migrationsFolder?: string },
): DatabaseHandle {
  const handle = openDatabase(dbPath);
  const migrationsFolder = options?.migrationsFolder ?? resolveDefaultMigrationsFolder();
  migrate(handle.db, { migrationsFolder });
  return handle;
}
