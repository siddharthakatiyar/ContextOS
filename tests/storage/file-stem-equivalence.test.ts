import { describe, it, expect, beforeAll } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, FILE_STEM_KIND_RANK_SQL } from '../../src/core/storage/schema.js';
import { ChunksRepo } from '../../src/core/storage/chunks-repo.js';

/** The original single-query implementation, kept verbatim as the reference. */
function legacyFindByFileStem(
  db: Database.Database,
  stem: string,
  limit = 20,
  opts?: { layers?: string[]; limit?: number }
): { id: string; stem_rank: number; kind_rank: number }[] {
  if (!stem || stem.length < 3) return [];
  const stemLower = stem.toLowerCase();
  const prefix = stemLower.replace(/[%_\\]/g, '\\$&') + '%';
  const contains = '%' + stemLower.replace(/[%_\\]/g, '\\$&') + '%';
  const dirUnix = '%/' + stemLower.replace(/[%_\\]/g, '\\$&') + '/%';
  const dirWin = '%\\' + stemLower.replace(/[%_\\]/g, '\\$&') + '\\%';
  let sql = `
      SELECT c.id,
        CASE
          WHEN c.file_stem = ? COLLATE NOCASE THEN 3
          WHEN c.file_stem LIKE ? ESCAPE '\\' THEN 2
          WHEN c.file_stem LIKE ? ESCAPE '\\' THEN 1
          WHEN c.source_file LIKE ? ESCAPE '\\' OR c.source_file LIKE ? ESCAPE '\\' THEN 1
          ELSE 0
        END AS stem_rank,
        CASE
          WHEN c.source_file LIKE '%.test.%' OR c.source_file LIKE '%.spec.%' OR c.source_file LIKE '%/tests/%' THEN 0
          WHEN c.symbol_kind IN ('function', 'method', 'class', 'struct') THEN 2
          WHEN c.symbol_kind = 'file' THEN 1
          ELSE 1
        END AS kind_rank
      FROM chunks_file_fts fts
      JOIN chunks c ON fts.rowid = c.rowid
      WHERE (
        fts.file_stem LIKE ?
        OR fts.source_file LIKE ?
        OR fts.source_file LIKE ?
      )
    `;
  const params: unknown[] = [
    stemLower,
    prefix,
    contains,
    dirUnix,
    dirWin,
    `%${stemLower}%`,
    `%/${stemLower}/%`,
    `%\\${stemLower}\\%`
  ];
  const layers = opts?.layers;
  if (layers && layers.length > 0) {
    sql += ` AND c.layer IN (${layers.map(() => '?').join(',')})`;
    params.push(...layers);
  }
  sql += ` ORDER BY stem_rank DESC, kind_rank DESC LIMIT ?`;
  params.push(opts?.limit ?? limit);
  return db.prepare(sql).all(...params) as { id: string; stem_rank: number; kind_rank: number }[];
}

const KINDS = ['function', 'method', 'class', 'struct', 'file', 'variable', null];
const LAYERS = ['code', 'docs', 'config'];

function buildFixture(): Database.Database {
  const db = new Database(':memory:');
  applyMigrations(db);
  const insFile = db.prepare(
    "INSERT INTO files (path, layer, hash, last_indexed) VALUES (?, 'code', 'h', 0)"
  );
  const insChunk = db.prepare(`INSERT INTO chunks (id, source_file, layer, section_depth, content,
    hash, token_count, symbol_name, symbol_kind, file_stem, created_at, updated_at)
    VALUES (?, ?, ?, 0, 'c', 'h', 1, ?, ?, ?, 0, 0)`);
  const stems = [
    'payment',
    'Payment',
    'PAYMENT',
    'payment-service',
    'payment_gateway',
    'paymentsHelper',
    'my_payment',
    'repayment',
    'user_service',
    'user-service',
    'userXservice',
    'user%service',
    'a_b_c',
    'axbxc',
    'index',
    'Index',
    'indexer',
    'reindex',
    'config',
    'configuration',
    'auth',
    'authz',
    'oauth',
    'scoring',
    'scorer',
    'keyword-matcher',
    'keyword_matcher',
    'win',
    'back\\slash',
    'ünïcode',
    'ÜNÏCODE',
    'tests',
    'src',
    'x.y',
    'dotted.name'
  ];
  const dirs = [
    'src',
    'lib/payment',
    'lib/Payment',
    'tests/payment',
    'src/payment/api',
    'packages/auth/src',
    'win\\payment\\x',
    'src/user_service/x',
    'src/index',
    'docs',
    'src/a_b_c',
    'config'
  ];
  let n = 0;
  db.transaction(() => {
    for (const stem of stems) {
      for (const dir of dirs) {
        for (const ext of ['ts', 'test.ts', 'spec.ts', 'md']) {
          const file = `${dir}/${stem}.${ext}`;
          insFile.run(file);
          const nChunks = 1 + (n++ % 4);
          for (let c = 0; c < nChunks; c++) {
            insChunk.run(
              `${file}#${c}`,
              file,
              LAYERS[(n + c) % LAYERS.length],
              `sym${c}`,
              KINDS[(n + c) % KINDS.length],
              stem
            );
          }
        }
      }
    }
    // Chunks with a NULL stem whose path still matches via a directory segment.
    for (const dir of ['lib/payment', 'src/index']) {
      const file = `${dir}/nostem.txt`;
      insFile.run(file);
      insChunk.run(`${file}#0`, file, 'docs', 'n', 'file', null);
    }
  })();
  return db;
}

const QUERIES = [
  'payment',
  'Payment',
  'PAYMENT',
  'pay',
  'paym',
  'ment',
  'repay',
  'my_payment',
  'user_service',
  'user-service',
  'user%service',
  'user_',
  '___',
  '%%%',
  'a_b',
  'a_b_c',
  'index',
  'ind',
  'dex',
  'config',
  'auth',
  'scor',
  'keyword-matcher',
  'keyword_matcher',
  'back\\slash',
  'back',
  'win',
  'ünïcode',
  'ÜNÏCODE',
  'tests',
  'src',
  'x.y',
  'dotted',
  'nostem',
  'zzzzzz',
  'ab',
  '',
  'api',
  'user\\',
  "o'brien",
  'payment/'
];

describe('findByFileStem: new indexed lookup vs. the original single-query form', () => {
  let db: Database.Database;
  let repo: ChunksRepo;
  beforeAll(() => {
    db = buildFixtureOnce();
    repo = new ChunksRepo(db);
  });
  /**
   * The original orders only by (stem_rank, kind_rank); the order of chunks inside one rank pair
   * was whatever the FTS scan produced, and which members survive a LIMIT inside a pair was
   * equally arbitrary. Equivalence therefore means: same rows, in the same rank order, with the
   * same number taken from every rank pair; a pair that fits entirely under the limit has
   * exactly the same members; a truncated pair only contains members of that pair.
   */
  function expectEquivalent(q: string, limit: number, opts: { layers?: string[]; limit?: number }) {
    const label = `${JSON.stringify(q)} limit=${limit} opts=${JSON.stringify(opts)}`;
    const legacy = legacyFindByFileStem(db, q, limit, opts);
    const everything = legacyFindByFileStem(db, q, 1_000_000, {
      layers: opts.layers,
      limit: 1_000_000
    });
    const pairOf = new Map(everything.map((r) => [r.id, `${r.stem_rank}/${r.kind_rank}`]));
    const current = repo.findByFileStem(q, limit, opts).map((c) => c.id);
    expect(new Set(current).size, label).toBe(current.length);
    expect(
      current.map((id) => pairOf.get(id)),
      label
    ).toEqual(legacy.map((r) => `${r.stem_rank}/${r.kind_rank}`));
    const groupSize = new Map<string, number>();
    for (const r of everything) {
      const k = `${r.stem_rank}/${r.kind_rank}`;
      groupSize.set(k, (groupSize.get(k) ?? 0) + 1);
    }
    const taken = new Map<string, Set<string>>();
    for (const id of current) {
      const k = pairOf.get(id)!;
      if (!taken.has(k)) taken.set(k, new Set());
      taken.get(k)!.add(id);
    }
    for (const [k, ids] of taken) {
      if (ids.size === groupSize.get(k)) {
        const expected = everything
          .filter((r) => `${r.stem_rank}/${r.kind_rank}` === k)
          .map((r) => r.id);
        expect([...ids].sort(), label).toEqual(expected.sort());
      }
    }
  }
  function buildFixtureOnce() {
    return buildFixture();
  }

  const optionSets: { layers?: string[]; limit?: number }[] = [
    {},
    { layers: ['code'] },
    { layers: ['docs', 'config'] },
    { limit: 1 },
    { limit: 8 },
    { limit: 500 },
    { limit: 100000 },
    { layers: ['code'], limit: 8 },
    { layers: [] }
  ];

  for (const q of QUERIES) {
    it(`matches the original for ${JSON.stringify(q)}`, () => {
      for (const limit of [8, 20]) {
        for (const opts of optionSets) {
          expectEquivalent(q, limit, opts);
        }
      }
    });
  }

  it('returns full chunk objects', () => {
    const rows = repo.findByFileStem('payment', 3);
    expect(rows).toHaveLength(3);
    expect(rows[0].content).toBe('c');
    expect(rows[0].sourceFile).toContain('payment');
  });

  it('stays in sync after chunks are updated, moved and deleted', () => {
    db.prepare(
      "UPDATE chunks SET file_stem = 'renamedstem' WHERE source_file = 'src/payment.md'"
    ).run();
    db.prepare("DELETE FROM chunks WHERE source_file = 'lib/payment/payment.ts'").run();
    for (const q of ['payment', 'renamedstem', 'renamed']) {
      expectEquivalent(q, 20, {});
      expectEquivalent(q, 8, {});
    }
    expect(repo.findByFileStem('renamedstem', 20).length).toBeGreaterThan(0);
  });

  it('stays correct after the FTS index is rebuilt', () => {
    db.exec("INSERT INTO chunks_file_fts(chunks_file_fts) VALUES ('rebuild')");
    for (const q of ['payment', 'index', 'user_service']) {
      expectEquivalent(q, 20, {});
    }
  });
});

describe('findByFileStem: v8 -> v9 migration', () => {
  it('upgrades an existing v8 database in place, keeps results, and is idempotent', () => {
    const db = buildFixture();
    db.exec('DROP INDEX idx_chunks_stem_kind');
    db.prepare('UPDATE schema_version SET version = 8').run();
    const before = legacyFindByFileStem(db, 'payment', 1_000_000, { limit: 1_000_000 }).length;
    applyMigrations(db);
    applyMigrations(db);
    const version = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as {
      v: number;
    };
    expect(version.v).toBe(9);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_chunks_stem_kind'").get()
    ).toBeTruthy();
    const repo = new ChunksRepo(db);
    expect(repo.findByFileStem('payment', 1_000_000, { limit: 1_000_000 })).toHaveLength(before);
  });

  it('serves the exact tier from the new index', () => {
    const db = buildFixture();
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM chunks WHERE file_stem = ? COLLATE NOCASE AND (${FILE_STEM_KIND_RANK_SQL}) = ? LIMIT ?`
      )
      .all('payment', 2, 8) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' ')).toContain('idx_chunks_stem_kind');
  });
});
