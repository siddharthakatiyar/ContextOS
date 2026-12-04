import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { minimatch } from 'minimatch';
import { DB, getContextOSHome } from '../storage/database.js';
import { ChunksRepo } from '../storage/chunks-repo.js';
import { RelationshipsRepo } from '../storage/relationships-repo.js';
import { INDEXER_VERSION } from '../daemon/background-indexer.js';
import { Indexer, indexFileHash, maxIndexableFileBytes } from '../indexer/index.js';
import { createIndexIgnore } from '../indexer/ignore.js';
import { RetrievalEngine, type RetrievalResult } from '../retrieval/index.js';
import { compile } from '../compiler/index.js';
import { bindRepository, entityRef } from '../workspace/identity.js';
import {
  commitViewDatabasePath,
  commitViewDirectory,
  projectStateDirectory
} from '../workspace/storage-paths.js';
import { loadConfig } from '../../config/index.js';
import type { ContextOSConfig } from '../../config/types.js';
import { isGeneratedFile } from '../../utils/file-heuristics.js';
import { BlobReader, blobOidAt, listBlobs, resolveCommit } from './git-objects.js';

/**
 * Commit-pinned views (RFC 0006, experimental).
 *
 * A commit view is an index of the exact tree of one commit. Its content is read
 * from Git objects, never from a checkout, so what is indexed is what the commit
 * contains regardless of the working tree. A commit is immutable, so the view is
 * built once and reused. Existing branch and worktree views are untouched: a
 * commit view lives in its own database under `projects/<id>/commits/<sha>/`.
 */

const COMPLETE_KEY = 'commit_view_complete';
/** Chunk identity layout: 2 = chunks live under a checkout-independent virtual root. */
const LAYOUT_KEY = 'commit_view_layout';
const LAYOUT = '2';

/**
 * Commit views index blobs under a constant virtual root, never the checkout path, so chunk IDs
 * (which hash the file path) are the same for every clone of the commit.
 */
function virtualRoot(root: string): string {
  return path.join(path.parse(path.resolve(root)).root, '.contextos-commit-view');
}

export interface CommitViewTarget {
  projectId: string;
  /** Any checkout of the project; used only to reach the shared Git object database. */
  root: string;
  home?: string;
}

export interface CommitViewInfo {
  commit: string;
  tree: string;
  /** Opaque ID of this view, usable wherever a view ID is shown. */
  viewId: string;
  dbPath: string;
  indexerVersion: number;
  files: number;
  chunks: number;
  indexedAt: number;
}

export interface IndexCommitResult extends CommitViewInfo {
  reused: boolean;
  skipped: number;
}

/** Per-chunk provenance an orchestrator can pin and later re-check against Git. */
export interface CommitChunkRef {
  id: string;
  commit: string;
  path: string;
  startLine: number | null;
  endLine: number | null;
  /** Git blob ID of the file the chunk came from. */
  blobOid: string;
  /** Hash of the chunk content as stored in the index. */
  chunkHash: string;
  score: number;
}

export interface CommitQueryResult {
  commit: string;
  tree: string;
  viewId: string;
  context: string;
  tokens: number;
  chunks: CommitChunkRef[];
}

export function commitViewId(commit: string): string {
  return `commit-${commit.slice(0, 12)}`;
}

/** Open a finished view read-only. Reads never create, migrate or checkpoint the database. */
function openReadonly(dbPath: string): Database.Database {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

/** Info of the complete view at `dbPath`, or undefined when absent, incomplete or unreadable. */
function completeInfo(dbPath: string): CommitViewInfo | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  let db: Database.Database | undefined;
  try {
    db = openReadonly(dbPath);
    return readInfo(db, dbPath);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function removeBuild(buildPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    fs.rmSync(buildPath + suffix, { force: true });
}

function ensureSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS commit_view_files (
    path TEXT PRIMARY KEY,
    blob_oid TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_hash TEXT NOT NULL
  )`);
}

function setMeta(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO repository_metadata (key,value) VALUES (?,?)').run(key, value);
}
function getMeta(db: Database.Database, key: string): string | undefined {
  return (
    db.prepare('SELECT value FROM repository_metadata WHERE key=?').get(key) as
      { value: string } | undefined
  )?.value;
}

function readInfo(db: Database.Database, dbPath: string): CommitViewInfo | undefined {
  if (getMeta(db, COMPLETE_KEY) !== '1' || getMeta(db, LAYOUT_KEY) !== LAYOUT) return undefined;
  const commit = getMeta(db, 'commit_sha');
  const tree = getMeta(db, 'commit_tree');
  if (!commit || !tree) return undefined;
  return {
    commit,
    tree,
    viewId: commitViewId(commit),
    dbPath,
    indexerVersion: Number(getMeta(db, 'indexer_version') ?? 0),
    files: (db.prepare('SELECT COUNT(*) AS n FROM commit_view_files').get() as { n: number }).n,
    chunks: (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
    indexedAt: Number(getMeta(db, 'indexed_at') ?? 0)
  };
}

/** Index the tree of `rev` (resolved to a full commit SHA) into a pinned view. */
export async function indexCommitView(
  target: CommitViewTarget,
  rev: string,
  options: { force?: boolean; signal?: AbortSignal } = {}
): Promise<IndexCommitResult> {
  const { commit, tree } = resolveCommit(target.root, rev);
  const finalPath = commitViewDatabasePath(target.projectId, commit, target.home);
  const existing = completeInfo(finalPath);
  if (existing && existing.indexerVersion === INDEXER_VERSION && !options.force)
    return { ...existing, reused: true, skipped: 0 };

  // Build into a private temporary database and rename it over the view only once it is
  // complete, so an existing view is never mutated in place: a failed or interrupted build
  // leaves it exactly as it was, and readers never see a half-built index.
  const buildPath = `${finalPath}.building-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  removeBuild(buildPath);
  const db = new DB(buildPath);
  const reader = new BlobReader(target.root);
  let built: IndexCommitResult | undefined;
  try {
    const raw = db.getInstance();
    ensureSchema(raw);

    const viewId = commitViewId(commit);
    const rootDir = virtualRoot(target.root);
    bindRepository(raw, viewId, rootDir, {
      projectId: target.projectId,
      worktreeId: 'commit',
      viewId,
      branch: null,
      head: commit
    });
    setMeta(raw, COMPLETE_KEY, '0');
    setMeta(raw, LAYOUT_KEY, LAYOUT);
    setMeta(raw, 'commit_sha', commit);
    setMeta(raw, 'commit_tree', tree);

    const config = loadConfig({ cwd: target.root });
    const blobs = listBlobs(target.root, commit);
    const byPath = new Map(blobs.map((blob) => [blob.path, blob]));
    const text = async (file: string): Promise<string | undefined> => {
      const blob = byPath.get(file);
      return blob ? (await reader.read(blob.blobOid)).toString('utf8') : undefined;
    };
    // Ignore files come from the commit, not from the working tree.
    const ignore = createIndexIgnore(rootDir, config.ignorePatterns || [], {
      gitignore: await text('.gitignore'),
      contextosignore: await text('.contextosignore')
    });
    const indexer = new Indexer(db, rootDir, config.ignorePatterns || [], undefined, target.root);
    const infra = config.indexing?.infra !== false;
    const kept = new Set<string>();
    let skipped = 0;

    for (const blob of blobs) {
      options.signal?.throwIfAborted();
      const absolute = path.join(rootDir, blob.path);
      if (
        !config.indexablePatterns.some((pattern) => minimatch(blob.path, pattern, { dot: true })) ||
        ignore.ignores(absolute) ||
        blob.size > maxIndexableFileBytes(absolute)
      ) {
        skipped++;
        continue;
      }
      const bytes = await reader.read(blob.blobOid);
      if (bytes.includes(0)) {
        skipped++;
        continue;
      }
      const content = bytes.toString('utf8');
      if (isGeneratedFile(absolute, content)) {
        skipped++;
        continue;
      }
      await indexer.indexContent(absolute, content, 'repo', undefined, options.signal);
      raw
        .prepare(
          'INSERT OR REPLACE INTO commit_view_files (path,blob_oid,size,file_hash) VALUES (?,?,?,?)'
        )
        .run(blob.path, blob.blobOid, blob.size, indexFileHash(absolute, content, infra));
      kept.add(absolute);
    }
    await indexer.removeFilesNotIn(kept, 'repo');
    const keptRel = new Set(
      [...kept].map((file) => path.relative(rootDir, file).split(path.sep).join('/'))
    );
    for (const row of raw.prepare('SELECT path FROM commit_view_files').all() as { path: string }[])
      if (!keptRel.has(row.path))
        raw.prepare('DELETE FROM commit_view_files WHERE path=?').run(row.path);

    setMeta(raw, 'indexer_version', String(INDEXER_VERSION));
    setMeta(raw, 'indexed_at', String(Date.now()));
    setMeta(raw, COMPLETE_KEY, '1');
    const info = readInfo(raw, finalPath)!;
    // A single self-contained file: fold the write-ahead log in before the rename.
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.pragma('journal_mode = DELETE');
    built = { ...info, reused: false, skipped };
  } finally {
    reader.close();
    db.close();
    if (!built) removeBuild(buildPath);
  }
  // Sidecars of the view being replaced would be misapplied to the new file.
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(finalPath + suffix, { force: true });
  fs.renameSync(buildPath, finalPath);
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(buildPath + suffix, { force: true });
  return built;
}

/** Retrieve from the pinned view. The view must already be indexed. */
export async function queryCommitView(
  target: CommitViewTarget,
  rev: string,
  prompt: string,
  options: { maxTokens?: number; signal?: AbortSignal } = {}
): Promise<CommitQueryResult> {
  const { commit, tree } = resolveCommit(target.root, rev);
  const dbPath = commitViewDatabasePath(target.projectId, commit, target.home);
  if (!fs.existsSync(dbPath))
    throw new Error(`Commit ${commit} is not indexed. Run: contextos commit index ${commit}`);
  const raw = openReadonly(dbPath);
  try {
    const info = readInfo(raw, dbPath);
    if (!info)
      throw new Error(
        `Commit ${commit} is not fully indexed. Run: contextos commit index ${commit}`
      );
    const config = loadConfig({ cwd: target.root });
    const engine = new RetrievalEngine(new ChunksRepo(raw), new RelationshipsRepo(raw), config);
    const result = await engine.retrieve(
      prompt,
      { repoRoot: target.root, selectedRepo: true },
      options.signal
    );
    const rootDir = getMeta(raw, 'root_path') ?? target.root;
    const blobs = new Map(
      (
        raw.prepare('SELECT path,blob_oid FROM commit_view_files').all() as {
          path: string;
          blob_oid: string;
        }[]
      ).map((row) => [row.path, row.blob_oid])
    );
    const viewId = commitViewId(commit);
    const refs: CommitChunkRef[] = [];
    const qualified = result.chunks.map((chunk) => {
      const rel = path.relative(rootDir, chunk.sourceFile).split(path.sep).join('/');
      const id = entityRef(viewId, 'chunk', chunk.id);
      refs.push({
        id,
        commit,
        path: rel,
        startLine: chunk.startLine ?? null,
        endLine: chunk.endLine ?? null,
        blobOid: blobs.get(rel) ?? '',
        chunkHash: chunk.hash,
        score: chunk.score
      });
      return {
        ...chunk,
        id,
        localId: chunk.id,
        repoId: viewId,
        viewId,
        projectId: target.projectId,
        head: commit,
        branch: null,
        worktreePath: rootDir,
        repoName: viewId,
        relativePath: rel
      };
    });
    const compiled = compile({ ...result, chunks: qualified } as RetrievalResult, {
      maxTokens: options.maxTokens ?? config.maxTokenBudget,
      maxExactTokens: Math.min(options.maxTokens ?? config.maxExactTokenBudget, 8000),
      framingReserve: config.framingReserve,
      sentRegistry: null
    });
    return {
      commit,
      tree,
      viewId,
      context: compiled.output,
      tokens: compiled.tokenCount,
      chunks: refs
    };
  } finally {
    raw.close();
  }
}

/** A retrieved chunk of a pinned view with the provenance a context pack records. */
export interface CommitCandidate {
  path: string;
  /** 1-based, inclusive. Chunks without a line range are not candidates. */
  startLine: number;
  endLine: number;
  blobOid: string;
  chunkHash: string;
  symbol?: string;
  /** Final retrieval score under the deterministic profile (unrounded). */
  score: number;
  /** Names of the signals that contributed, from the retrieval explanation. Sorted. */
  signals: string[];
}

/**
 * Deterministic retrieval profile (RFC 0004): no feedback, no recency, no embeddings, no session
 * state, no writes. The database is opened read-only. The view must already be complete.
 */
export async function retrieveCommitCandidates(
  target: CommitViewTarget,
  commit: string,
  prompt: string,
  options: { maxChunks: number; signal?: AbortSignal }
): Promise<{ info: CommitViewInfo; candidates: CommitCandidate[] }> {
  const dbPath = commitViewDatabasePath(target.projectId, commit, target.home);
  if (!fs.existsSync(dbPath))
    throw new Error(`Commit ${commit} is not indexed. Run: contextos commit index ${commit}`);
  const raw = openReadonly(dbPath);
  try {
    const info = readInfo(raw, dbPath);
    if (!info) throw new Error(`Commit ${commit} is not fully indexed.`);
    const base = loadConfig({ cwd: target.root });
    const config: ContextOSConfig = {
      ...base,
      deterministicOutput: true,
      embeddingsEnabled: false,
      embeddingsRetrieval: false,
      pipeline: { ...base.pipeline, embeddingFusion: false }
    };
    const engine = new RetrievalEngine(new ChunksRepo(raw), new RelationshipsRepo(raw), config);
    const result = await engine.retrieve(
      prompt,
      {
        repoRoot: target.root,
        selectedRepo: true,
        deterministic: true,
        explain: true,
        maxChunks: options.maxChunks
      },
      options.signal
    );
    const rootDir = getMeta(raw, 'root_path') ?? target.root;
    const blobs = new Map(
      (
        raw.prepare('SELECT path,blob_oid FROM commit_view_files').all() as {
          path: string;
          blob_oid: string;
        }[]
      ).map((row) => [row.path, row.blob_oid])
    );
    const candidates: CommitCandidate[] = [];
    for (const chunk of result.chunks) {
      const rel = path.relative(rootDir, chunk.sourceFile).split(path.sep).join('/');
      const blobOid = blobs.get(rel);
      if (!blobOid || !chunk.startLine || !chunk.endLine || chunk.endLine < chunk.startLine)
        continue;
      const why = result.explanation?.chunks[chunk.id];
      const signals = new Set<string>();
      for (const c of why?.keyword?.contributions ?? []) signals.add(`keyword:${c.strategy}`);
      if (why?.graph) signals.add('graph');
      candidates.push({
        path: rel,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        blobOid,
        chunkHash: chunk.hash,
        ...(chunk.symbolName ? { symbol: chunk.symbolName } : {}),
        score: chunk.score ?? 0,
        signals: [...signals].sort()
      });
    }
    return { info, candidates };
  } finally {
    raw.close();
  }
}

export interface CommitVerifyResult {
  commit: string;
  ok: boolean;
  checked: number;
  mismatches: { path: string; reason: string }[];
}

/**
 * Re-read every indexed file from Git and confirm the index still describes
 * those bytes: the recorded blob ID is the one the commit has for the path, and
 * the content hash the index stored matches the blob's bytes.
 */
export async function verifyCommitView(
  target: CommitViewTarget,
  rev: string
): Promise<CommitVerifyResult> {
  const { commit } = resolveCommit(target.root, rev);
  const dbPath = commitViewDatabasePath(target.projectId, commit, target.home);
  if (!fs.existsSync(dbPath))
    throw new Error(`Commit ${commit} is not indexed. Run: contextos commit index ${commit}`);
  const raw = openReadonly(dbPath);
  const reader = new BlobReader(target.root);
  try {
    const rootDir = getMeta(raw, 'root_path') ?? target.root;
    const config = loadConfig({ cwd: target.root });
    const infra = config.indexing?.infra !== false;
    const mismatches: CommitVerifyResult['mismatches'] = [];
    const rows = raw
      .prepare('SELECT path,blob_oid,file_hash FROM commit_view_files ORDER BY path')
      .all() as { path: string; blob_oid: string; file_hash: string }[];
    for (const row of rows) {
      const actual = blobOidAt(target.root, commit, row.path);
      if (actual !== row.blob_oid) {
        mismatches.push({ path: row.path, reason: `blob is ${actual ?? 'absent'} at the commit` });
        continue;
      }
      const absolute = path.join(rootDir, row.path);
      const content = (await reader.read(row.blob_oid)).toString('utf8');
      const stored = raw.prepare('SELECT hash FROM files WHERE path=?').get(absolute) as
        { hash: string } | undefined;
      if (
        indexFileHash(absolute, content, infra) !== row.file_hash ||
        stored?.hash !== row.file_hash
      )
        mismatches.push({
          path: row.path,
          reason: 'indexed content does not match the blob bytes'
        });
    }
    return { commit, ok: mismatches.length === 0, checked: rows.length, mismatches };
  } finally {
    reader.close();
    raw.close();
  }
}

/** Pinned views of a project, sorted by commit. Read-only; never opens a view for writing. */
export function listCommitViews(projectId: string, home = getContextOSHome()): CommitViewInfo[] {
  const dir = path.join(projectStateDirectory(projectId, home), 'commits');
  if (!fs.existsSync(dir)) return [];
  const infos: CommitViewInfo[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(name)) continue;
    const dbPath = path.join(dir, name, 'index.db');
    if (!fs.existsSync(dbPath)) continue;
    const db = openReadonly(dbPath);
    try {
      const info = readInfo(db, dbPath);
      if (info) infos.push(info);
    } catch {
      /* An unreadable or foreign database is not a listed view. */
    } finally {
      db.close();
    }
  }
  return infos;
}

/** Delete one pinned view. Branch and worktree views and knowledge are never affected. */
export function removeCommitView(target: CommitViewTarget, rev: string): string {
  const { commit } = resolveCommit(target.root, rev);
  fs.rmSync(commitViewDirectory(target.projectId, commit, target.home), {
    recursive: true,
    force: true
  });
  return commit;
}
