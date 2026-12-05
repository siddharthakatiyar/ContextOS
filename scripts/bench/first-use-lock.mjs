#!/usr/bin/env node
/**
 * First-use setup lock-hold benchmark (opt-in; NOT part of `vitest run` or CI).
 *
 *   npm run build && node scripts/bench/first-use-lock.mjs [--checkouts 40] [--sessions 4]
 *
 * Registers N synthetic git checkouts under a throw-away HOME, then launches S concurrent
 * processes that each run first-use setup (`upgradeExistingProjects`). A watcher polls
 * `upgrade.lock` and reports how long the global lock existed (per holder), plus each
 * session's wall time. The real ~/.contextos is never touched.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? Number(process.argv[index + 1]) : fallback;
};
const checkouts = arg('checkouts', 40);
const sessions = arg('sessions', 4);
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-firstuse-bench-')));
if (home === path.join(os.userInfo().homedir)) throw new Error('refusing to use the real home');
const env = { ...process.env, HOME: home, CONTEXTOS_SKIP_SETUP: '0' };

if (process.argv.includes('--child')) {
  const { upgradeExistingProjects } = await import(
    pathToFileURL(path.join(ROOT, 'dist/src/cli/utils/installation-setup.js')).href
  );
  const started = Date.now();
  const result = await upgradeExistingProjects({ log: () => {} });
  process.stdout.write(
    JSON.stringify({
      ms: Date.now() - started,
      updated: result.updated.length,
      errors: result.errors.length
    }) + '\n'
  );
  process.exit(0);
}

// Register the checkouts once, in a helper process using the isolated HOME.
const repos = path.join(home, 'repos');
fs.mkdirSync(repos);
const list = [];
for (let i = 0; i < checkouts; i++) {
  const dir = path.join(repos, `repo-${i}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.ts'), `export const v${i} = ${i};\n`);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  list.push(dir);
}
execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `import {WorkspaceRegistry} from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'dist/src/core/workspace/registry.js')).href)};
     const r = new WorkspaceRegistry(); for (const d of ${JSON.stringify(list)}) r.register(d); r.close();`
  ],
  { env, stdio: 'inherit' }
);

const lock = path.join(home, '.contextos', 'upgrade.lock');
const holds = [];
let heldSince;
const poll = setInterval(() => {
  const present = fs.existsSync(lock);
  if (present && heldSince === undefined) heldSince = performance.now();
  if (!present && heldSince !== undefined) {
    holds.push(performance.now() - heldSince);
    heldSince = undefined;
  }
}, 2);
const t0 = performance.now();
const runs = await Promise.all(
  Array.from(
    { length: sessions },
    () =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child'], {
          env,
          stdio: ['ignore', 'pipe', 'inherit']
        });
        let out = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.on('exit', () => resolve(JSON.parse(out.trim().split('\n').pop() || '{}')));
      })
  )
);
clearInterval(poll);
const total = performance.now() - t0;
const registry = path.join(home, '.contextos', 'registry.db');
const Database = (await import('better-sqlite3')).default;
const db = new Database(registry, { readonly: true });
const registered = db.prepare('SELECT COUNT(*) AS n FROM repositories').get().n;
db.close();
console.log(
  JSON.stringify(
    {
      checkouts,
      sessions,
      totalMs: Math.round(total),
      lockHoldMs: holds.map(Math.round),
      maxLockHoldMs: Math.round(Math.max(0, ...holds)),
      sessionMs: runs.map((r) => r.ms),
      updatedBySession: runs.map((r) => r.updated),
      errors: runs.reduce((n, r) => n + (r.errors ?? 0), 0),
      registeredRepositories: registered
    },
    null,
    1
  )
);
fs.rmSync(home, { recursive: true, force: true });
