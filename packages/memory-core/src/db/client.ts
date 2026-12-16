import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { WebBridgeError } from '@webbridge/shared';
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
  let sqlite: Database.Database | undefined;
  try {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    sqlite = new Database(dbPath);
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');

    const db = drizzle(sqlite, { schema });

    return {
      db,
      sqlite,
      close: () => {
        if (sqlite?.open) {
          sqlite.close();
        }
      },
    };
  } catch (error) {
    if (sqlite?.open) {
      try {
        sqlite.close();
      } catch {
        // Ignore close failure while unwinding open error.
      }
    }
    if (error instanceof WebBridgeError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new WebBridgeError('DATABASE_ERROR', `Failed to open SQLite database: ${message}`, {
      cause: error,
    });
  }
}

export function initializeDatabase(
  dbPath: string,
  options?: { migrationsFolder?: string },
): DatabaseHandle {
  const handle = openDatabase(dbPath);
  const migrationsFolder = options?.migrationsFolder ?? resolveDefaultMigrationsFolder();
  try {
    migrate(handle.db, { migrationsFolder });
    return handle;
  } catch (error) {
    handle.close();
    if (error instanceof WebBridgeError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new WebBridgeError('DATABASE_ERROR', `Failed to migrate SQLite database: ${message}`, {
      cause: error,
    });
  }
}
