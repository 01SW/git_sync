import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from './schema.js';
import { createStores, type Stores } from './stores.js';

export interface AppDatabase {
  db: DatabaseSync;
  stores: Stores;
  close(): void;
}

/** Open (and migrate) the SQLite database used by the application. */
export function openDatabase(dbPath: string): AppDatabase {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return {
    db,
    stores: createStores(db),
    close: () => db.close(),
  };
}
