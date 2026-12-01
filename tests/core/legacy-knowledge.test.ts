import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { DB } from '../../src/core/storage/database.js';
import { SCHEMA_SQL } from '../../src/core/storage/schema.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';

it('reads partially upgraded legacy facts with NULL metadata using historical defaults', async () => {
  const f = await createFixtureGroup();
  const file = path.join(f.root, 'legacy.db');
  const old = new Database(file);
  let upgraded: DB | undefined;
  try {
    old.exec(SCHEMA_SQL);
    // Simulate pre-existing nullable columns in a partially upgraded v7 database.
    old.exec(`ALTER TABLE knowledge_facts ADD COLUMN repo_id TEXT;
      ALTER TABLE knowledge_facts ADD COLUMN status TEXT;
      ALTER TABLE knowledge_facts ADD COLUMN namespace TEXT;
      INSERT INTO schema_version VALUES (7);`);
    const now = Date.now();
    old
      .prepare(
        `INSERT INTO knowledge_facts
      (id,fact,confidence,created_at,updated_at,last_accessed,access_count)
      VALUES ('legacy','Legacy upgrade memory',1,?,?,?,1)`
      )
      .run(now, now, now);
    upgraded = new DB(file);
    const store = new KnowledgeStore(upgraded);
    const expected = expect.objectContaining({
      id: 'legacy',
      category: 'general',
      status: 'verified',
      namespace: 'project',
      author: null,
      expires_at: null
    });
    expect(store.getAllFacts()).toEqual([expected]);
    expect(store.searchFacts('Legacy upgrade')).toEqual([expected]);
    expect(store.getRelevantFactsByCategory('general')).toEqual([expected]);
    // Reading supplies defaults without rewriting persisted historical data.
    expect(old.prepare('SELECT category,status,namespace FROM knowledge_facts').get()).toEqual({
      category: null,
      status: null,
      namespace: null
    });
    expect(store.learnFact('Legacy upgrade memory')).toBe('legacy');
    expect(store.getAllFacts()).toEqual([expected]);
  } finally {
    upgraded?.close();
    old.close();
    await f.cleanup();
  }
});
