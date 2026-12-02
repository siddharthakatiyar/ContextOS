import Database from 'better-sqlite3';
import { backupBeforeMigration } from '../backup/pre-migration.js';
import {
  assertNoSymlinkInPath,
  preparePrivateStateFile,
  tightenPrivateStateFile
} from '../../utils/secure-state.js';
import { migrateKnowledgeColumns } from './write-context.js';

/** Maintenance reads must never initialize or migrate the graph. */
export function openExistingGraphDatabase(file: string, readonly = true): Database.Database {
  return new Database(assertNoSymlinkInPath(file), { readonly, fileMustExist: true });
}

/** Every graph connection must pass this gate: file existence does not imply schema readiness. */
export function openGraphDatabase(file: string, readonly = false): Database.Database {
  file = preparePrivateStateFile(file);
  const db = new Database(file);
  try {
    tightenPrivateStateFile(file);
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    const version = () =>
      db.prepare("SELECT name FROM sqlite_master WHERE name='graph_metadata'").get()
        ? ((
            db.prepare("SELECT value FROM graph_metadata WHERE key='schema_version'").get() as
              { value: number } | undefined
          )?.value ?? 0)
        : 0;
    if (version() < 1) {
      if (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('verified_links','verified_facts')"
          )
          .get()
      )
        backupBeforeMigration(file);
      // Acquire the writer lock before inspecting columns. Another process may
      // have initialized the graph while this connection waited for the lock.
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS verified_links (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS verified_facts (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS graph_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
          INSERT OR IGNORE INTO graph_metadata VALUES ('revision', 0);`);
        if (version() < 1) {
          migrateKnowledgeColumns(db, ['verified_links', 'verified_facts']);
          db.prepare("INSERT OR REPLACE INTO graph_metadata VALUES ('schema_version', 1)").run();
        }
        db.exec(`CREATE INDEX IF NOT EXISTS verified_links_source ON verified_links(json_extract(payload,'$.source'));
          CREATE INDEX IF NOT EXISTS verified_links_target ON verified_links(json_extract(payload,'$.target'));`);
      }).immediate();
    }
    if (!readonly) return db;
    db.close();
    const reader = new Database(file, { readonly: true, fileMustExist: true });
    reader.pragma('busy_timeout = 5000');
    return reader;
  } catch (error) {
    if (db.open) db.close();
    throw error;
  }
}
