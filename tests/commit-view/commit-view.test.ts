import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  indexCommitView,
  listCommitViews,
  queryCommitView,
  removeCommitView,
  verifyCommitView
} from '../../src/core/commit-view/index.js';
import { blobOidAt } from '../../src/core/commit-view/git-objects.js';
import { commitViewDatabasePath } from '../../src/core/workspace/storage-paths.js';

let dir: string;
let repo: string;
let home: string;
let target: { projectId: string; root: string; home: string };

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commitAll(message: string): string {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

let first: string;
let second: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-commit-view-')));
  repo = path.join(dir, 'repo');
  home = path.join(dir, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.ts\n');
  fs.writeFileSync(
    path.join(repo, 'billing.ts'),
    'export function computeInvoiceTotal(items: number[]): number {\n  // alpha-marker\n  return items.reduce((a, b) => a + b, 0);\n}\n'
  );
  fs.writeFileSync(path.join(repo, 'ignored.ts'), 'export const hiddenByCommit = 1;\n');
  first = commitAll('first');
  // The second commit changes the file and un-ignores nothing; ignored.ts is tracked-but-ignored.
  fs.writeFileSync(
    path.join(repo, 'billing.ts'),
    'export function computeInvoiceTotal(items: number[]): number {\n  // beta-marker\n  return items.reduce((a, b) => a + b * 2, 0);\n}\n'
  );
  second = commitAll('second');
  target = { projectId: 'project-one', root: repo, home };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('commit-pinned views (experimental)', () => {
  it('answers from the exact commit, not the branch head or a dirty working tree', async () => {
    // Dirty working tree that matches neither commit.
    fs.writeFileSync(path.join(repo, 'billing.ts'), 'export const gamma = "gamma-marker";\n');
    const statusBefore = git('status', '--porcelain');

    const a = await indexCommitView(target, first);
    const b = await indexCommitView(target, second);
    expect(a.commit).toBe(first);
    expect(b.commit).toBe(second);

    const atFirst = await queryCommitView(target, first, 'computeInvoiceTotal');
    const atSecond = await queryCommitView(target, second, 'computeInvoiceTotal');
    expect(atFirst.context).toContain('alpha-marker');
    expect(atFirst.context).not.toContain('beta-marker');
    expect(atFirst.context).not.toContain('gamma-marker');
    expect(atSecond.context).toContain('beta-marker');
    expect(atSecond.context).not.toContain('alpha-marker');

    // Per-chunk identity matches the Git object database for that commit.
    const chunk = atFirst.chunks.find((c) => c.path === 'billing.ts')!;
    expect(chunk.commit).toBe(first);
    expect(chunk.blobOid).toBe(git('rev-parse', `${first}:billing.ts`));
    expect(chunk.blobOid).toBe(blobOidAt(repo, first, 'billing.ts'));
    expect(chunk.chunkHash).toMatch(/\S+/);
    expect(atSecond.chunks.find((c) => c.path === 'billing.ts')!.blobOid).not.toBe(chunk.blobOid);

    // No checkout or working-tree change: indexing is read-only against the repo.
    expect(git('status', '--porcelain')).toBe(statusBefore);
    expect(git('rev-parse', 'HEAD')).toBe(second);
    expect(fs.readFileSync(path.join(repo, 'billing.ts'), 'utf8')).toContain('gamma-marker');
  });

  it('pins an abbreviated or symbolic revision to its full SHA', async () => {
    const result = await indexCommitView(target, 'HEAD~1');
    expect(result.commit).toBe(first);
    const abbreviated = await queryCommitView(target, first.slice(0, 10), 'computeInvoiceTotal');
    expect(abbreviated.commit).toBe(first);
    await expect(indexCommitView(target, '--help')).rejects.toThrow(/Invalid revision/);
    await expect(indexCommitView(target, 'no-such-ref')).rejects.toThrow(/Cannot resolve/);
  });

  it('reuses a complete view and applies the commit’s own ignore file', async () => {
    const one = await indexCommitView(target, first);
    expect(one.reused).toBe(false);
    expect(one.files).toBe(1); // billing.ts; ignored.ts is excluded by the commit's .gitignore
    const two = await indexCommitView(target, first);
    expect(two.reused).toBe(true);
    const hidden = await queryCommitView(target, first, 'hiddenByCommit');
    expect(hidden.chunks.some((c) => c.path === 'ignored.ts')).toBe(false);
  });

  it('refuses to query a commit that was never indexed', async () => {
    await expect(queryCommitView(target, first, 'anything')).rejects.toThrow(/not indexed/);
  });

  it('verifies the index against Git and detects tampering', async () => {
    await indexCommitView(target, first);
    expect(await verifyCommitView(target, first)).toMatchObject({ ok: true, checked: 1 });
    const db = new Database(commitViewDatabasePath(target.projectId, first, home));
    db.prepare(
      "UPDATE commit_view_files SET blob_oid='0000000000000000000000000000000000000000'"
    ).run();
    db.close();
    const result = await verifyCommitView(target, first);
    expect(result.ok).toBe(false);
    expect(result.mismatches[0].path).toBe('billing.ts');
  });

  it('lists and removes pinned views without touching other view state', async () => {
    const branchView = path.join(home, 'projects', 'project-one', 'views', 'existing', 'index.db');
    fs.mkdirSync(path.dirname(branchView), { recursive: true });
    fs.writeFileSync(branchView, 'untouched branch view bytes');

    await indexCommitView(target, first);
    await indexCommitView(target, second);
    expect(listCommitViews('project-one', home).map((v) => v.commit)).toEqual(
      [first, second].sort()
    );
    expect(removeCommitView(target, first)).toBe(first);
    expect(listCommitViews('project-one', home).map((v) => v.commit)).toEqual([second]);
    expect(fs.readFileSync(branchView, 'utf8')).toBe('untouched branch view bytes');
  });

  it('rebuilds a view written by an older indexer version', async () => {
    await indexCommitView(target, first);
    const dbPath = commitViewDatabasePath(target.projectId, first, home);
    const db = new Database(dbPath);
    db.prepare("UPDATE repository_metadata SET value='1' WHERE key='indexer_version'").run();
    db.close();
    const again = await indexCommitView(target, first);
    expect(again.reused).toBe(false);
    expect(again.indexerVersion).toBeGreaterThan(1);
    expect(again.files).toBe(1);
  });

  it('does not treat an interrupted index as complete', async () => {
    await indexCommitView(target, first);
    const db = new Database(commitViewDatabasePath(target.projectId, first, home));
    db.prepare("UPDATE repository_metadata SET value='0' WHERE key='commit_view_complete'").run();
    db.close();
    expect(listCommitViews('project-one', home)).toEqual([]);
    await expect(queryCommitView(target, first, 'computeInvoiceTotal')).rejects.toThrow(
      /not fully indexed/
    );
    expect((await indexCommitView(target, first)).reused).toBe(false);
  });

  it('rebuilds with --force into a temporary database and swaps it in atomically', async () => {
    await indexCommitView(target, first);
    const dbPath = commitViewDatabasePath(target.projectId, first, home);
    const dir = path.dirname(dbPath);
    const before = fs.readFileSync(dbPath);

    // An interrupted forced rebuild leaves the live view exactly as it was.
    const controller = new AbortController();
    controller.abort();
    await expect(
      indexCommitView(target, first, { force: true, signal: controller.signal })
    ).rejects.toThrow();
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['index.db']);
    expect(
      (await queryCommitView(target, first, 'computeInvoiceTotal')).chunks.length
    ).toBeGreaterThan(0);

    // A successful one replaces the file as a single self-contained database.
    const rebuilt = await indexCommitView(target, first, { force: true });
    expect(rebuilt.reused).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['index.db']);
    expect(await verifyCommitView(target, first)).toMatchObject({ ok: true, checked: 1 });
  });

  it('opens the view read-only for queries and verification', async () => {
    await indexCommitView(target, first);
    const dbPath = commitViewDatabasePath(target.projectId, first, home);
    const before = fs.readFileSync(dbPath);
    // Nothing in the view's directory is writable, so any read-write open would fail.
    fs.chmodSync(dbPath, 0o444);
    fs.chmodSync(path.dirname(dbPath), 0o555);
    try {
      expect(
        (await queryCommitView(target, first, 'computeInvoiceTotal')).chunks.length
      ).toBeGreaterThan(0);
      expect(await verifyCommitView(target, first)).toMatchObject({ ok: true });
    } finally {
      fs.chmodSync(path.dirname(dbPath), 0o755);
      fs.chmodSync(dbPath, 0o644);
    }
    // A read-write open would switch the journal mode, rewriting the header and adding a WAL.
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    expect(fs.readdirSync(path.dirname(dbPath))).toEqual(['index.db']);
  });
});
