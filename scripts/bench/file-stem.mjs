#!/usr/bin/env node
/**
 * Focused micro-benchmark for ChunksRepo.findByFileStem (opt-in; not part of CI).
 *
 *   npm run build && node scripts/bench/file-stem.mjs [--files 6000] [--chunks 12] [--iters 40]
 *
 * Builds a synthetic in-memory index (seeded PRNG, no network, never touches ~/.contextos),
 * then times findByFileStem over a fixed list of stems that mimic what the keyword matcher
 * asks for (common, rare, directory-name, and no-match stems).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const Database = require(path.join(ROOT, 'node_modules/better-sqlite3'));
const { applyMigrations } = await import(path.join(ROOT, 'dist/src/core/storage/schema.js'));
const { ChunksRepo } = await import(path.join(ROOT, 'dist/src/core/storage/chunks-repo.js'));

const argv = process.argv.slice(2);
const arg = (n, d) => (argv.includes(`--${n}`) ? Number(argv[argv.indexOf(`--${n}`) + 1]) : d);
const FILES = arg('files', 6000);
const CHUNKS = arg('chunks', 12);
const ITERS = arg('iters', 40);

let seed = 42;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pick = (a) => a[Math.floor(rnd() * a.length)];
const words = [
  'index',
  'handler',
  'config',
  'service',
  'auth',
  'user',
  'payment',
  'router',
  'client',
  'store',
  'parser',
  'scoring',
  'utils',
  'types',
  'queue',
  'worker',
  'cache',
  'session',
  'loader',
  'matcher'
];
const dirs = ['src', 'lib', 'tests', 'core', 'api', 'services', 'packages'];

const db = new Database(':memory:');
db.pragma('journal_mode = MEMORY');
applyMigrations(db);
const insFile = db.prepare(
  "INSERT INTO files (path, layer, hash, last_indexed) VALUES (?, 'code', 'h', 0)"
);
const insChunk =
  db.prepare(`INSERT INTO chunks (id, source_file, layer, section_depth, content, hash, token_count,
  symbol_name, symbol_kind, file_stem, created_at, updated_at) VALUES (?, ?, 'code', 0, ?, 'h', 200, ?, ?, ?, 0, 0)`);
const body = 'x'.repeat(700);
db.transaction(() => {
  for (let f = 0; f < FILES; f++) {
    const repo = `repo${f % 60}`;
    const stem = `${pick(words)}${rnd() < 0.5 ? '-' + pick(words) : ''}${rnd() < 0.15 ? '.test' : ''}`;
    const file = `${repo}/${pick(dirs)}/${pick(words)}/${stem}-${f}.ts`;
    insFile.run(file);
    for (let c = 0; c < CHUNKS; c++)
      insChunk.run(
        `${file}#${c}`,
        file,
        body + c,
        `sym${c}`,
        pick(['function', 'method', 'class', 'file']),
        stem.replace(/\.test$/, '')
      );
  }
})();

const stems = [
  'index',
  'handler',
  'payment',
  'keyword-matcher',
  'scoring',
  'config',
  'auth',
  'queue-worker',
  'session',
  'nomatchzzz',
  'src',
  'services',
  'utils'
];
const repo = new ChunksRepo(db);
const run = () => {
  let n = 0;
  for (const s of stems) n += repo.findByFileStem(s, 20).length + repo.findByFileStem(s, 8).length;
  return n;
};
run();
const t = [];
for (let i = 0; i < ITERS; i++) {
  const s = process.hrtime.bigint();
  run();
  t.push(Number(process.hrtime.bigint() - s) / 1e6);
}
t.sort((a, b) => a - b);
const q = (p) => t[Math.min(t.length - 1, Math.floor(p * t.length))];
const per = (x) => (x / (stems.length * 2)).toFixed(3);
console.log(
  JSON.stringify({
    chunks: FILES * CHUNKS,
    files: FILES,
    iters: ITERS,
    medianMsPerCall: per(q(0.5)),
    p95MsPerCall: per(q(0.95)),
    medianMsPerRound: q(0.5).toFixed(2)
  })
);
