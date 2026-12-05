import { createHash } from 'node:crypto';
import { openExistingGraphDatabase, openGraphDatabase } from '../knowledge/graph-database.js';
import Database from 'better-sqlite3';
import { verificationInterval } from './scheduler.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  GraphStore,
  linkIdentity,
  type Evidence,
  type VerifiedFact,
  type VerifiedLink
} from '../knowledge/graph-store.js';
import { transitionStatus, type KnowledgeStatus } from '../knowledge/write-context.js';
import { getContextOSHome } from '../storage/database.js';
import { WorkspaceRegistry } from '../workspace/registry.js';
import { entityRef, parseRef } from '../workspace/identity.js';

export interface VerificationScope {
  /** Explicit view IDs also select records whose views have since disappeared. */
  viewIds?: string[];
  home?: string;
  cwd?: string;
  group?: string;
}
export type VerifyScope = VerificationScope | string;
export type StaleReason = 'file deleted' | 'chunk removed' | 'content changed' | 'view missing';
export type VerificationOutcome =
  'still-valid' | 'evidence moved' | 'stale' | 'unverifiable' | 'deferred';
export interface VerificationItem {
  id: string;
  kind: 'fact' | 'link' | 'legacy-fact';
  outcome: VerificationOutcome;
  status: KnowledgeStatus;
  storedStatus: KnowledgeStatus;
  reason?: StaleReason;
  refs?: { from: string; to: string }[];
  applied: boolean;
}
export interface VerificationReport {
  dryRun: boolean;
  checked: number;
  counts: Record<VerificationOutcome, number>;
  items: VerificationItem[];
}
export interface VerifyOptions {
  scope?: VerifyScope;
  dryRun?: boolean;
  /** Restrict a subsystem's refresh to graph records it owns. */
  graphAuthor?: string;
  limit?: number;
  /** Only records updated or last verified at/after this epoch millisecond. */
  since?: number;
}
interface Row {
  id: string;
  payload: string;
  status: KnowledgeStatus;
  verified_at: number | null;
  stale_reason: string | null;
}
type RecordData = VerifiedFact | VerifiedLink;
type GraphTable = 'verified_facts' | 'verified_links';

interface VerificationChange {
  table: GraphTable;
  row: Row;
  updated: RecordData;
  item: VerificationItem;
}

export interface VerificationPlan {
  affectedRecordIds: string[];
  stateDigest: string;
}

export class VerificationStateChangedError extends Error {
  constructor() {
    super('Verification writes changed after preview.');
  }
}

/** Own only short-lived read handles; never acquire, steal or wait on an indexing lease. */
class VerificationSession {
  readonly registry: WorkspaceRegistry;
  private graph?: GraphStore;
  readonly home: string;
  readonly viewIds?: string[];
  private indexes = new Map<string, Database.Database>();
  constructor(scope: VerifyScope = {}) {
    const config = typeof scope === 'string' ? {} : scope;
    this.home = config.home ?? getContextOSHome();
    this.registry = new WorkspaceRegistry(this.home, { readonly: true });
    try {
      this.viewIds =
        typeof scope === 'string'
          ? scope === 'all'
            ? undefined
            : scope.startsWith('group:')
              ? this.registry.list(scope.slice(6), true).map((s) => s.repoId)
              : scope.startsWith('project:')
                ? this.registry.views(scope.slice(8)).map((s) => s.repoId)
                : [scope.startsWith('view:') ? scope.slice(5) : this.registry.resolve(scope).repoId]
          : (config.viewIds ??
            (config.group
              ? this.registry.list(config.group, true).map((s) => s.repoId)
              : config.cwd
                ? [this.registry.resolve(config.cwd).repoId]
                : undefined));
    } catch (error) {
      this.registry.close();
      throw error;
    }
  }
  resolve(id: string) {
    const source = this.registry.resolve(id);
    let db = this.indexes.get(id);
    if (!db) {
      db = new Database(source.dbPath, { readonly: true, fileMustExist: true });
      db.pragma('busy_timeout = 0');
      this.indexes.set(id, db);
    }
    return { source, db };
  }
  selected(record: RecordData): boolean {
    const ids = 'viewIds' in record ? record.viewIds : record.evidence.map((e) => e.viewId);
    // A sweep for one affected view must also inspect cross-view links in full.
    return !this.viewIds || ids.some((id) => this.viewIds!.includes(id));
  }
  inspect(e: Evidence): { evidence?: Evidence; reason?: StaleReason; deferred?: boolean } {
    let resolved;
    try {
      resolved = this.resolve(e.viewId);
    } catch {
      return { reason: 'view missing' };
    }
    const { source, db } = resolved;
    if (
      !source.active ||
      ['unavailable', 'removed', 'inactive', 'deleting'].includes(source.state) ||
      !fs.existsSync(source.rootPath)
    )
      return { reason: 'view missing' };
    // A live owner can be watching an idle ready index. Read only; the validator
    // and optimistic generation checks fence concurrent index writes.
    if (source.state !== 'ready') return { deferred: true };
    if (!fs.existsSync(e.file)) return { reason: 'file deleted' };
    const parsed = parseRef(e.ref);
    if (!parsed || parsed.repoId !== e.viewId || parsed.kind !== 'chunk')
      return { reason: 'chunk removed' };
    const old = db.prepare('SELECT hash FROM chunks WHERE id=?').get(parsed.localId) as
      { hash: string } | undefined;
    const candidates = db
      .prepare('SELECT id FROM chunks WHERE source_file IN (?,?) AND hash=? ORDER BY id')
      .all(e.file, path.relative(source.rootPath, e.file), e.chunkHash) as { id: string }[];
    // An unchanged hash is required even when a symbol name matches: changed code
    // cannot automatically establish the original claim. Ambiguous anchors stay stale.
    const ref =
      old?.hash === e.chunkHash
        ? e.ref
        : candidates.length === 1
          ? entityRef(e.viewId, 'chunk', candidates[0].id)
          : undefined;
    if (!ref) return { reason: old || candidates.length > 1 ? 'content changed' : 'chunk removed' };
    try {
      this.graph ??= new GraphStore({
        home: this.home,
        readonly: true,
        resolve: (id) => this.resolve(id)
      });
      const current = this.graph.captureEvidence(ref, source.generation);
      if (current.file !== e.file || current.chunkHash !== e.chunkHash)
        return { reason: 'content changed' };
      return { evidence: current };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('changed since indexing') || message.includes('escapes'))
        return { reason: 'content changed' };
      if (message.includes('chunk does not exist')) return { reason: 'chunk removed' };
      return { deferred: true };
    }
  }
  close() {
    this.graph?.close();
    for (const db of this.indexes.values()) db.close();
    this.registry.close();
  }
}

function emptyReport(dryRun: boolean): VerificationReport {
  return {
    dryRun,
    checked: 0,
    counts: { 'still-valid': 0, 'evidence moved': 0, stale: 0, unverifiable: 0, deferred: 0 },
    items: []
  };
}

/** Revalidate durable evidence through the same validator used by ctx_link/ctx_remember.
 * dryRun defaults to false for programmatic sweeps; CLI requires explicit --fix.
 * Proposed claims retain proposed status: source freshness is not a review decision.
 */
export async function verifyKnowledge(options: VerifyOptions = {}): Promise<VerificationReport> {
  return (await sweep(options, false)).report;
}

/** Use the ordinary verifier to plan or atomically apply the exact confirmed changes. */
export function verifyKnowledgeWithPlan(
  options: Omit<VerifyOptions, 'dryRun'>,
  expected?: VerificationPlan
) {
  return sweep({ ...options, dryRun: !expected }, true, expected);
}

function buildPlan(changes: VerificationChange[]): VerificationPlan {
  const hash = createHash('sha256');
  const affectedRecordIds = changes.map(({ table, row, updated }) => {
    const id = `${table}:${row.id}`;
    // The timestamp of a successful recheck is chosen at execution time.
    hash.update(JSON.stringify([id, row, { ...updated, verifiedAt: null }]));
    return id;
  });
  return { affectedRecordIds, stateDigest: hash.digest('hex') };
}

function applyChange(db: Database.Database, { table, row, updated, item }: VerificationChange) {
  const identity = 'source' in updated ? linkIdentity(updated) : undefined;
  if (
    identity &&
    db.prepare(`SELECT id FROM ${table} WHERE identity=? AND id<>?`).get(identity, row.id)
  )
    return false;
  const change = db
    .prepare(
      `UPDATE ${table} SET identity=COALESCE(?,identity),payload=?,status=?,verified_at=?,stale_reason=? WHERE id=? AND payload=? AND status=? AND verified_at IS ? AND stale_reason IS ?`
    )
    .run(
      identity ?? null,
      JSON.stringify(updated),
      updated.status,
      updated.verifiedAt,
      updated.staleReason,
      row.id,
      row.payload,
      row.status,
      row.verified_at,
      row.stale_reason
    );
  if (!change.changes) return false;
  db.prepare("UPDATE graph_metadata SET value=value+1 WHERE key='revision'").run();
  item.applied = true;
  return true;
}

async function sweep(
  options: VerifyOptions,
  planned: boolean,
  expected?: VerificationPlan
): Promise<{
  report: VerificationReport;
  plan: VerificationPlan;
  affectedItems: VerificationItem[];
}> {
  const { dryRun = false, limit = Number.MAX_SAFE_INTEGER, since } = options;
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error('limit must be a non-negative integer');
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0))
    throw new Error('since must be an epoch millisecond timestamp');
  const report = emptyReport(dryRun);
  const home =
    typeof options.scope === 'object'
      ? (options.scope.home ?? getContextOSHome())
      : getContextOSHome();
  const file = path.join(home, 'graph.db');
  if (!fs.existsSync(path.join(home, 'registry.db'))) {
    if (expected && expected.stateDigest !== buildPlan([]).stateDigest)
      throw new VerificationStateChangedError();
    return { report, plan: buildPlan([]), affectedItems: [] };
  }
  const session = new VerificationSession(options.scope);
  let db: Database.Database | undefined;
  const changes: VerificationChange[] = [];
  const plannedLinkIdentities = new Set<string>();
  const add = (item: VerificationItem) => {
    report.items.push(item);
    report.counts[item.outcome]++;
    report.checked++;
  };
  try {
    const connection =
      dryRun || expected
        ? fs.existsSync(file)
          ? openExistingGraphDatabase(file, dryRun)
          : undefined
        : openGraphDatabase(file);
    db = connection;
    connection?.pragma('busy_timeout = 0');
    const revisionQuery = expected
      ? connection?.prepare("SELECT value FROM graph_metadata WHERE key='revision'").pluck()
      : undefined;
    const revision = revisionQuery?.get();
    for (const table of ['verified_facts', 'verified_links'] as const) {
      if (!connection) break;
      const rows = connection
        .prepare(
          `SELECT id,payload,status,verified_at,stale_reason FROM ${table}
           WHERE @author IS NULL OR author=@author ORDER BY id`
        )
        .all({ author: options.graphAuthor ?? null }) as Row[];
      for (const row of rows) {
        if (report.checked >= limit) break;
        const record = JSON.parse(row.payload) as RecordData;
        if (
          !session.selected(record) ||
          (since !== undefined && Math.max(record.updatedAt, row.verified_at ?? 0) < since)
        )
          continue;
        const item: VerificationItem = {
          id: row.id,
          kind: table === 'verified_facts' ? 'fact' : 'link',
          outcome: 'unverifiable',
          status: row.status,
          storedStatus: row.status,
          applied: false
        };
        if (!record.evidence.length) {
          add(item);
          continue;
        }
        const generations = new Map(
          record.evidence.map((e) => {
            try {
              const source = session.registry.resolve(e.viewId);
              return [
                e.viewId,
                `${source.generation}:${source.checkoutGeneration}:${source.state}`
              ] as const;
            } catch {
              return [e.viewId, 'missing'] as const;
            }
          })
        );
        const checks = record.evidence.map((e) => session.inspect(e));
        const changedDuringCheck = [...generations].some(([id, stamp]) => {
          try {
            const source = session.registry.resolve(id);
            return stamp !== `${source.generation}:${source.checkoutGeneration}:${source.state}`;
          } catch {
            return stamp !== 'missing';
          }
        });
        // Never apply a partial cross-view validation while another view is indexing.
        if (changedDuringCheck || checks.some((c) => c.deferred)) {
          item.outcome = 'deferred';
          add(item);
          continue;
        }
        const evidenceReason = checks.find((c) => c.reason)?.reason;
        const userDecision = 'provenance' in record && record.provenance === 'user';
        const reason =
          evidenceReason && userDecision ? `needs review: ${evidenceReason}` : evidenceReason;
        const evidence = checks.map((c) => c.evidence!);
        const moved =
          !reason &&
          evidence.some(
            (e, i) => e.ref !== record.evidence[i].ref || e.fileHash !== record.evidence[i].fileHash
          );
        item.outcome = reason
          ? userDecision
            ? 'unverifiable'
            : 'stale'
          : moved
            ? 'evidence moved'
            : 'still-valid';
        item.reason = evidenceReason;
        const target = reason
          ? userDecision
            ? 'verified'
            : 'stale'
          : row.status === 'stale'
            ? record.staleFrom === 'proposed'
              ? 'proposed'
              : 'verified'
            : row.status;
        // Revalidation restores an unreviewed proposal; only an explicit review accepts it.
        if (target !== row.status && !(row.status === 'stale' && target === 'proposed'))
          transitionStatus(row.status, target);
        item.status = target;
        if (moved)
          item.refs = evidence.map((e, i) => ({ from: record.evidence[i].ref, to: e.ref }));
        if (!dryRun || planned) {
          const now = Date.now();
          const updated: RecordData = {
            ...record,
            status: target,
            staleReason: reason ?? null,
            verifiedAt: target === 'proposed' ? null : reason ? row.verified_at : now
          };
          // Remember that an unreviewed proposal went stale, however it got there, so revalidation
          // restores it to proposed; any other transition clears the marker.
          if (target === 'stale' && (row.status === 'proposed' || record.staleFrom === 'proposed'))
            updated.staleFrom = 'proposed';
          else delete updated.staleFrom;
          if (!reason) {
            updated.evidence = evidence;
            if ('source' in updated) {
              const refs = new Map(record.evidence.map((e, i) => [e.ref, evidence[i].ref]));
              updated.source = refs.get(updated.source) ?? updated.source;
              updated.target = refs.get(updated.target) ?? updated.target;
            }
          }
          const change = { table, row, updated, item };
          if (planned) {
            const identity = 'source' in updated ? linkIdentity(updated) : undefined;
            if (
              identity &&
              (plannedLinkIdentities.has(identity) ||
                connection
                  .prepare(`SELECT id FROM ${table} WHERE identity=? AND id<>?`)
                  .get(identity, row.id))
            ) {
              item.outcome = 'deferred';
              item.status = row.status;
            } else if (
              (target === 'verified' && !reason) ||
              JSON.stringify(updated) !== row.payload ||
              updated.status !== row.status ||
              updated.staleReason !== row.stale_reason
            ) {
              changes.push(change);
              if (identity) plannedLinkIdentities.add(identity);
            }
          } else if (!connection.transaction(() => applyChange(connection, change))()) {
            // Fence another verifier or agent replacing the claim while this pass yields.
            item.outcome = 'deferred';
            item.status = row.status;
          }
        }
        add(item);
        if (!expected) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    // Legacy facts have no source-evidence fields in the current schema.
    const legacySources = options.graphAuthor === undefined ? session.registry.listAll() : [];
    for (const source of legacySources) {
      if (session.viewIds && !session.viewIds.includes(source.repoId)) continue;
      if (report.checked >= limit) break;
      try {
        const index = session.resolve(source.repoId).db;
        const rows = index
          .prepare('SELECT id,status,updated_at,verified_at FROM knowledge_facts ORDER BY id')
          .all() as {
          id: string;
          status: KnowledgeStatus;
          updated_at: number;
          verified_at: number | null;
        }[];
        for (const row of rows) {
          if (report.checked >= limit) break;
          if (since !== undefined && Math.max(row.updated_at, row.verified_at ?? 0) < since)
            continue;
          add({
            id: row.id,
            kind: 'legacy-fact',
            outcome: 'unverifiable',
            status: row.status,
            storedStatus: row.status,
            applied: false
          });
        }
      } catch {
        /* Missing views cannot expose legacy records. */
      }
    }
    const plan = buildPlan(changes);
    const saveCoverage = () => {
      if (
        !connection ||
        dryRun ||
        options.graphAuthor !== undefined ||
        options.limit !== undefined ||
        since !== undefined
      )
        return;
      const now = Date.now();
      const ids = session.viewIds ?? session.registry.listAll().map((s) => s.repoId);
      const save = connection.prepare(
        'INSERT OR REPLACE INTO graph_metadata(key,value) VALUES (?,?)'
      );
      for (const id of ids) save.run(`verification.lastSweep.view:${id}`, String(now));
      if (!session.viewIds) save.run('verification.lastSweep.all', String(now));
    };
    if (expected && plan.stateDigest !== expected.stateDigest)
      throw new VerificationStateChangedError();
    if (expected) {
      connection
        ?.transaction(() => {
          if (revisionQuery?.get() !== revision) throw new VerificationStateChangedError();
          for (const change of changes) {
            if (!applyChange(connection, change)) throw new VerificationStateChangedError();
          }
          saveCoverage();
        })
        .immediate();
    } else if (!dryRun) {
      connection?.transaction(saveCoverage)();
    }
    return { report, plan, affectedItems: changes.map(({ item }) => item) };
  } finally {
    db?.close();
    session.close();
  }
}

export interface FreshnessCounts {
  total: number;
  byStatus: Record<KnowledgeStatus, number>;
  byReason: Record<string, number>;
  oldestUnverifiedAt: number | null;
}
export interface ScopedFreshnessCounts extends FreshnessCounts {
  name: string;
  lastSweepAt: number | null;
}
export interface StalenessSummary extends FreshnessCounts {
  needsReview: number;
  lastSweepAt: number | null;
  intervalMs: number;
  sweepOverdue: boolean;
  projects: Record<string, ScopedFreshnessCounts>;
  groups: Record<string, ScopedFreshnessCounts>;
}
function emptyCounts(): FreshnessCounts {
  return {
    total: 0,
    byStatus: { proposed: 0, verified: 0, stale: 0 },
    byReason: {},
    oldestUnverifiedAt: null
  };
}
/** Stored lifecycle counts only; does not trigger evidence validation or pruning. */
export function getStalenessSummary(scope?: VerifyScope): StalenessSummary {
  const session = new VerificationSession(scope);
  const file = path.join(session.home, 'graph.db');
  let db: Database.Database | undefined;
  const sources = session.registry
    .listAll()
    .filter((s) => !session.viewIds || session.viewIds.includes(s.repoId));
  const intervalMs = verificationInterval();
  const summary: StalenessSummary = {
    ...emptyCounts(),
    needsReview: 0,
    lastSweepAt: null,
    intervalMs,
    sweepOverdue: false,
    projects: {},
    groups: {}
  };
  let oldestKnowledgeAt: number | null = null;
  const addCount = (
    counts: FreshnessCounts,
    status: KnowledgeStatus,
    reason: string | null,
    created: number,
    verified: number | null
  ) => {
    counts.total++;
    counts.byStatus[status]++;
    if (reason) counts.byReason[reason] = (counts.byReason[reason] ?? 0) + 1;
    if (status !== 'verified' || verified === null) {
      const time = verified ?? created;
      counts.oldestUnverifiedAt = Math.min(counts.oldestUnverifiedAt ?? time, time);
    }
  };
  const groups = session.registry
    .groups()
    .map((g) => ({ ...g, ids: session.registry.list(g.id, true).map((s) => s.repoId) }));
  const add = (
    status: KnowledgeStatus,
    reason: string | null,
    created: number,
    verified: number | null,
    ids: string[]
  ) => {
    oldestKnowledgeAt = Math.min(oldestKnowledgeAt ?? created, created);
    if (reason?.startsWith('needs review: ')) summary.needsReview++;
    addCount(summary, status, reason, created, verified);
    for (const projectId of new Set(
      sources.filter((s) => ids.includes(s.repoId)).map((s) => s.projectId)
    )) {
      const counts = summary.projects[projectId];
      addCount(counts, status, reason, created, verified);
    }
    for (const group of groups.filter((g) => ids.some((id) => g.ids.includes(id)))) {
      const counts = summary.groups[group.id];
      if (!counts) continue;
      addCount(counts, status, reason, created, verified);
    }
  };
  try {
    db = fs.existsSync(file) ? openExistingGraphDatabase(file) : undefined;
    const stamps = new Map(
      sources.map((s) => {
        const row = db
          ?.prepare('SELECT value FROM graph_metadata WHERE key=?')
          .get(`verification.lastSweep.view:${s.repoId}`) as { value: string } | undefined;
        const value = row ? Number(row.value) : NaN;
        return [s.repoId, Number.isSafeInteger(value) && value >= 0 ? value : null] as const;
      })
    );
    const lastSweep = (ids: string[]) => {
      const values = ids.map((id) => stamps.get(id) ?? null);
      return values.length && values.every((value) => value !== null)
        ? Math.min(...(values as number[]))
        : null;
    };
    summary.lastSweepAt = lastSweep(sources.map((s) => s.repoId));
    for (const source of sources)
      summary.projects[source.projectId] ??= {
        ...emptyCounts(),
        name: source.name,
        lastSweepAt: lastSweep(
          sources.filter((s) => s.projectId === source.projectId).map((s) => s.repoId)
        )
      };
    for (const group of groups) {
      const ids = group.ids.filter((id) => stamps.has(id));
      if (ids.length)
        summary.groups[group.id] = {
          ...emptyCounts(),
          name: group.name,
          lastSweepAt: lastSweep(ids)
        };
    }
    for (const table of ['verified_facts', 'verified_links']) {
      for (const row of (db?.prepare(`SELECT * FROM ${table}`).all() ?? []) as Row[]) {
        const record = JSON.parse(row.payload) as RecordData;
        if (session.selected(record))
          add(
            row.status,
            row.stale_reason,
            record.createdAt,
            row.verified_at,
            'viewIds' in record ? record.viewIds : record.evidence.map((e) => e.viewId)
          );
      }
    }
    for (const source of sources) {
      try {
        for (const row of session
          .resolve(source.repoId)
          .db.prepare('SELECT status,stale_reason,created_at,verified_at FROM knowledge_facts')
          .all() as {
          status: KnowledgeStatus;
          stale_reason: string | null;
          created_at: number;
          verified_at: number | null;
        }[])
          add(row.status, row.stale_reason, row.created_at, row.verified_at, [source.repoId]);
      } catch {
        /* unavailable legacy index */
      }
    }
    // A never-swept store ages from its oldest saved knowledge, rather than
    // warning immediately on a freshly initialized empty project.
    const baseline = summary.lastSweepAt ?? oldestKnowledgeAt;
    summary.sweepOverdue =
      intervalMs > 0 && baseline !== null && Date.now() - baseline > 2 * intervalMs;
    return summary;
  } finally {
    db?.close();
    session.close();
  }
}
