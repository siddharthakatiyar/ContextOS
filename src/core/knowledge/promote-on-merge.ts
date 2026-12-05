import path from 'node:path';
import Database from 'better-sqlite3';
import { GraphStore, type Evidence } from './graph-store.js';
import {
  listKnowledge,
  promoteKnowledge,
  DEFAULT_EXPIRED_GRACE_HOURS,
  type KnowledgeRecord,
  type KnowledgeReviewOptions,
  type PromotionRebind
} from './review.js';
import { entityRef, parseRef } from '../workspace/identity.js';
import {
  WorkspaceRegistry,
  type RepositorySource,
  type RetrievalScope
} from '../workspace/registry.js';
import { getContextOSHome } from '../storage/database.js';
import { resolveCommit } from '../commit-view/git-objects.js';

/**
 * Promote-on-merge (experimental, roadmap item 7).
 *
 * Given a task ID and the commit that merged the task's work, re-check every fact and link the
 * task proposed (namespace `task:<id>`) against the merged code and promote to `project` scope
 * the ones whose evidence still holds. Nothing is deleted: what does not hold stays in the task
 * namespace (where it expires or can be rolled back) and is reported with a reason.
 *
 * Verification target: the registered branch/worktree view whose HEAD is exactly the merge
 * commit and whose index is ready. Commit-pinned views are not used because they are not
 * registered views, so evidence cannot be anchored on one yet (see docs/PROMOTE_ON_MERGE.md).
 */

export type DropReason =
  | 'file deleted'
  | 'content changed'
  | 'ambiguous evidence'
  | 'evidence view unavailable'
  | 'evidence outside target project'
  | 'stale'
  | 'expired'
  | 'evidence not verifiable'
  | 'conflicts with existing knowledge'
  | 'promotion refused';

export type SkipReason =
  | 'user decision'
  | 'group scope needs a human'
  | 'not a graph record'
  | 'already promoted'
  | 'proposal still needs review';

export interface PromoteOnMergeOptions extends Omit<KnowledgeReviewOptions, 'scope'> {
  /** Used to find the project and the target view; defaults to the view in cwd. */
  scope?: KnowledgeReviewOptions['scope'];
  taskId: string;
  /** Any revision that resolves to a commit; the report records the full SHA. */
  mergeCommit: string;
  /** Plan and verify without writing. */
  dryRun?: boolean;
  /** Abort if the set of promotable record IDs differs (preview/confirm protocol). */
  expectedIds?: string[];
  /**
   * Consider task records that expired at most this many hours ago (default 168 = 7 days; 0
   * disables). Expired task records are deleted by the expiry sweep after 168 hours, so larger
   * values add nothing.
   */
  expiredGraceHours?: number;
}

export interface PromotionItem {
  id: string;
  kind: 'fact' | 'link';
  summary: string;
}
export interface DroppedItem extends PromotionItem {
  reason: DropReason;
  detail?: string;
}
export interface SkippedItem extends PromotionItem {
  reason: SkipReason;
}

export interface PromoteOnMergeReport {
  taskId: string;
  mergeCommit: string;
  dryRun: boolean;
  targetViewId: string;
  projectId: string;
  promoted: PromotionItem[];
  dropped: DroppedItem[];
  skipped: SkippedItem[];
  /** Task records already at project scope from an earlier run. */
  alreadyPromoted: number;
}

function summarize(record: KnowledgeRecord): PromotionItem {
  const text =
    record.kind === 'link'
      ? `${record.payload?.type as string}: ${record.payload?.rationale as string}`
      : (record.content ?? '');
  return {
    id: record.id,
    kind: record.kind === 'link' ? 'link' : 'fact',
    summary: text.length > 160 ? `${text.slice(0, 157)}...` : text
  };
}

function isReady(source: RepositorySource): boolean {
  return (
    source.active !== false &&
    source.state === 'ready' &&
    !['unavailable', 'removed', 'inactive', 'deleting'].includes(source.state)
  );
}

/** Pick the one ready view at the merge commit, preferring the caller's selection. */
function resolveTarget(
  registry: WorkspaceRegistry,
  initial: RetrievalScope,
  commit: string
): { target: RepositorySource; projectScope: RetrievalScope } {
  const atCommit = (s: RepositorySource) => s.head === commit;
  const active =
    initial.sources.find((s) => s.repoId === initial.activeRepoId) ?? initial.sources[0];
  if (!active) throw new Error('No project is selected.');
  const projectIds = new Set(initial.sources.map((s) => s.projectId));
  if (projectIds.size > 1 && !initial.activeRepoId)
    throw new Error('Select one project (--scope project:<name> or view:<id>).');
  const projectScope = registry.select(
    { project: [active.projectId], allWorktrees: true },
    active.rootPath
  );
  const explicit = initial.sources.filter((s) => s.projectId === active.projectId && atCommit(s));
  const pool = explicit.length ? explicit : projectScope.sources.filter(atCommit);
  const preferred = pool.find((s) => s.repoId === initial.activeRepoId);
  const candidates = preferred ? [preferred] : pool;
  if (candidates.length > 1)
    throw new Error(
      `Several views are at ${commit.slice(0, 12)} (${candidates.map((s) => s.repoId).join(', ')}); select one with --scope view:<id>.`
    );
  const target = candidates[0];
  if (!target)
    throw new Error(
      `No view of this project is at merge commit ${commit.slice(0, 12)}. Check the commit out in a registered checkout and index it (contextos reindex) first.`
    );
  if (!isReady(target))
    throw new Error(
      `View ${target.repoId} is at the merge commit but its index is ${target.state}; wait for indexing to finish.`
    );
  return { target, projectScope };
}

class Verifier {
  private dbs = new Map<string, Database.Database>();
  readonly graph: GraphStore;
  constructor(
    private registry: WorkspaceRegistry,
    private target: RepositorySource,
    home: string
  ) {
    this.graph = new GraphStore({ home, readonly: true, resolve: (id) => this.open(id) });
  }
  private open(id: string) {
    const source = this.registry.resolve(id);
    let db = this.dbs.get(id);
    if (!db) {
      db = new Database(source.dbPath, { readonly: true, fileMustExist: true });
      db.pragma('busy_timeout = 5000');
      this.dbs.set(id, db);
    }
    return { source, db };
  }
  /** Find the same chunk (same file path, same chunk hash) in the target view. */
  rebindOne(e: Evidence): { evidence: Evidence } | { reason: DropReason; detail?: string } {
    let origin: RepositorySource;
    try {
      origin = this.registry.resolve(e.viewId);
    } catch {
      return { reason: 'evidence view unavailable' };
    }
    if (origin.projectId !== this.target.projectId)
      return { reason: 'evidence outside target project' };
    const rel = path.relative(origin.rootPath, e.file);
    if (rel.startsWith('..') || path.isAbsolute(rel))
      return { reason: 'evidence view unavailable' };
    const { db, source } = this.open(this.target.repoId);
    const names = [rel, path.join(source.rootPath, rel)];
    const marks = names.map(() => '?').join(',');
    if (!db.prepare(`SELECT 1 FROM files WHERE path IN (${marks})`).get(...names))
      return { reason: 'file deleted' };
    type Candidate = { id: string; section_title: string | null; symbol_name: string | null };
    let chunks = db
      .prepare(
        `SELECT id, section_title, symbol_name FROM chunks WHERE source_file IN (${marks}) AND hash=? ORDER BY id`
      )
      .all(...names, e.chunkHash) as Candidate[];
    if (!chunks.length) return { reason: 'content changed' };
    if (chunks.length > 1) {
      // Different sections can share a chunk hash; the original's title and symbol tell them apart.
      const parsed = parseRef(e.ref);
      const old = parsed
        ? ((this.open(e.viewId)
            .db.prepare('SELECT section_title, symbol_name FROM chunks WHERE id=?')
            .get(parsed.localId) as Omit<Candidate, 'id'> | undefined) ?? undefined)
        : undefined;
      if (old)
        chunks = chunks.filter(
          (c) => c.section_title === old.section_title && c.symbol_name === old.symbol_name
        );
      if (chunks.length !== 1) return { reason: 'ambiguous evidence' };
    }
    try {
      const current = this.graph.captureEvidence(
        entityRef(source.repoId, 'chunk', chunks[0].id),
        source.generation
      );
      return { evidence: current };
    } catch (error) {
      return {
        reason: 'evidence not verifiable',
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }
  close() {
    this.graph.close();
    for (const db of this.dbs.values()) db.close();
  }
}

/** Evidence view IDs of a record, for the existence check against the registry. */
function evidenceOf(record: KnowledgeRecord): Evidence[] {
  return (record.payload?.evidence ?? []) as Evidence[];
}

export function promoteOnMerge(options: PromoteOnMergeOptions): PromoteOnMergeReport {
  const taskId = options.taskId?.trim();
  if (!taskId) throw new Error('A non-empty task ID is required.');
  const home = options.home ?? getContextOSHome();
  const registry = new WorkspaceRegistry(home);
  try {
    const initial: RetrievalScope =
      options.scope && 'sources' in options.scope
        ? options.scope
        : registry.select(options.scope ?? {}, options.cwd ?? process.cwd());
    const anchor =
      initial.sources.find((s) => s.repoId === initial.activeRepoId) ?? initial.sources[0];
    if (!anchor) throw new Error('No project is selected.');
    const { commit } = resolveCommit(anchor.rootPath, options.mergeCommit);
    const { target, projectScope } = resolveTarget(registry, initial, commit);
    const reviewOptions = { home, scope: projectScope, reviewer: options.reviewer };
    const namespace = `task:${taskId}`;
    const graceHours = options.expiredGraceHours ?? DEFAULT_EXPIRED_GRACE_HOURS;
    if (!Number.isFinite(graceHours) || graceHours < 0)
      throw new Error('expiredGraceHours must be a non-negative number.');
    const graceMs = graceHours * 3_600_000;
    const records = listKnowledge({ ...reviewOptions, taskId, includeExpired: true });

    const report: PromoteOnMergeReport = {
      taskId,
      mergeCommit: commit,
      dryRun: Boolean(options.dryRun),
      targetViewId: target.repoId,
      projectId: target.projectId,
      promoted: [],
      dropped: [],
      skipped: [],
      alreadyPromoted: 0
    };
    const verifier = new Verifier(registry, target, home);
    const now = Date.now();
    const rebinds: Record<string, PromotionRebind> = {};
    const candidates: KnowledgeRecord[] = [];
    try {
      for (const record of records) {
        if (record.kind !== 'fact' && record.kind !== 'link') {
          report.skipped.push({ ...summarize(record), reason: 'not a graph record' });
          continue;
        }
        if (record.payload?.provenance === 'user') {
          report.skipped.push({ ...summarize(record), reason: 'user decision' });
          continue;
        }
        if (record.namespace === 'project') {
          if (record.payload?.provenance === 'agent' && record.status === 'proposed') {
            report.skipped.push({ ...summarize(record), reason: 'proposal still needs review' });
            continue;
          }
          report.alreadyPromoted++;
          continue;
        }
        if (record.namespace !== namespace) continue;
        if (record.scope === 'group') {
          report.skipped.push({ ...summarize(record), reason: 'group scope needs a human' });
          continue;
        }
        const drop = (reason: DropReason, detail?: string) =>
          report.dropped.push({ ...summarize(record), reason, ...(detail ? { detail } : {}) });
        if (record.expiresAt != null && record.expiresAt <= now - graceMs) {
          drop('expired');
          continue;
        }
        if (record.status === 'stale') {
          drop('stale', record.staleReason ?? undefined);
          continue;
        }
        const evidence = evidenceOf(record);
        if (!evidence.length) {
          drop('evidence not verifiable', 'record has no evidence');
          continue;
        }
        const next: Evidence[] = [];
        const refMap = new Map<string, string>();
        let failure: { reason: DropReason; detail?: string } | undefined;
        for (const e of evidence) {
          const result = verifier.rebindOne(e);
          if ('reason' in result) {
            failure = result;
            break;
          }
          next.push(result.evidence);
          refMap.set(e.ref, result.evidence.ref);
        }
        if (failure) {
          drop(failure.reason, failure.detail);
          continue;
        }
        const rebind: PromotionRebind = { evidence: next };
        if (record.kind === 'fact') rebind.viewIds = [...new Set(next.map((e) => e.viewId))];
        if (record.kind === 'link') {
          const source = refMap.get(record.source ?? '');
          const targetRef = refMap.get(record.target ?? '');
          if (!source || !targetRef) {
            drop('evidence not verifiable', 'link endpoints are not among its evidence');
            continue;
          }
          rebind.source = source;
          rebind.target = targetRef;
        }
        rebinds[record.id] = rebind;
        candidates.push(record);
      }
    } finally {
      verifier.close();
    }

    // Per-record promotion isolates failures (for example an identity conflict). Each record is
    // one transaction; a re-run skips what was already promoted.
    const promoted: KnowledgeRecord[] = [];
    for (const record of candidates) {
      try {
        const [result] = promoteKnowledge([record.id], 'project', {
          ...reviewOptions,
          accept: true,
          dryRun: true,
          expiredGraceMs: graceMs,
          rebind: { [record.id]: rebinds[record.id] }
        });
        if (result) promoted.push(record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.dropped.push({
          ...summarize(record),
          reason: message.includes('conflicts with existing')
            ? 'conflicts with existing knowledge'
            : 'promotion refused',
          detail: message
        });
      }
    }
    if (options.expectedIds) {
      const planned = promoted.map((r) => r.id).sort();
      if (JSON.stringify(planned) !== JSON.stringify([...options.expectedIds].sort()))
        throw new Error('Task writes changed after preview; rerun promote-on-merge.');
    }
    if (!options.dryRun) {
      for (const record of promoted)
        promoteKnowledge([record.id], 'project', {
          ...reviewOptions,
          accept: true,
          expiredGraceMs: graceMs,
          rebind: { [record.id]: rebinds[record.id] }
        });
    }
    report.promoted = promoted.map(summarize);
    return report;
  } finally {
    registry.close();
  }
}

export function isPromotionAllowedForAgents(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CONTEXTOS_ALLOW_AGENT_REVIEW === '1';
}
