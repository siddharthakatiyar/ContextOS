import { knowledgeEnvironment } from './session-context.js';
import { loadConfig } from '../../config/index.js';
import type Database from 'better-sqlite3';

export const KNOWLEDGE_STATUSES = ['proposed', 'verified', 'stale'] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];
export interface KnowledgeWriteContext {
  author?: string;
  taskId?: string;
  model?: string;
  status?: KnowledgeStatus;
  namespace?: string;
  expiresAt?: number | null;
}
export interface KnowledgeMetadata extends KnowledgeWriteContext {
  verifiedAt?: number | null;
  staleReason?: string | null;
  /**
   * Set when an unreviewed proposal went stale. Freshness is not a review decision, so a later
   * successful revalidation restores `proposed`, never `verified`.
   */
  staleFrom?: 'proposed';
}
export interface KnowledgeColumns {
  author: string | null;
  task_id: string | null;
  model: string | null;
  status: KnowledgeStatus;
  namespace: string;
  expires_at: number | null;
  verified_at: number | null;
  stale_reason: string | null;
}

/** Explicit parameters override environment; missing values retain historical behavior. */
export function resolveKnowledgeWriteContext(
  params: KnowledgeWriteContext & { task_id?: string; expires_at?: number | null } = {},
  env: NodeJS.ProcessEnv = knowledgeEnvironment()
): KnowledgeWriteContext {
  const namespace = params.namespace ?? 'project';
  if (namespace === 'task:') throw new Error('Task namespaces require a non-empty task ID.');
  const result = {
    author: params.author ?? env.CONTEXTOS_AUTHOR,
    taskId: params.taskId ?? params.task_id ?? env.CONTEXTOS_TASK_ID,
    model: params.model ?? env.CONTEXTOS_MODEL,
    status: params.status ?? 'verified',
    namespace,
    expiresAt: params.expiresAt !== undefined ? params.expiresAt : params.expires_at
  };
  if (
    result.expiresAt === undefined &&
    (namespace === 'session' || namespace.startsWith('task:'))
  ) {
    const ttl = Number(
      env.CONTEXTOS_SESSION_TTL_HOURS ?? loadConfig().knowledge?.sessionTtlHours ?? 24
    );
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new Error('knowledge.sessionTtlHours must be positive.');
    result.expiresAt = Date.now() + ttl * 3_600_000;
  }
  if (!KNOWLEDGE_STATUSES.includes(result.status)) throw new Error('Invalid knowledge status.');
  if (result.expiresAt != null && !Number.isSafeInteger(result.expiresAt))
    throw new Error('expiresAt must be an integer timestamp in milliseconds.');
  if (result.expiresAt != null && result.expiresAt <= Date.now())
    throw new Error('expires_at must be in the future.');
  return result;
}

/**
 * Review policy applies only to MCP agent writes. In review mode an agent cannot self-verify:
 * a requested `verified` status is downgraded to `proposed` (only `stale` is honoured). Outside
 * review mode an explicit status is respected. `provenance: "user"` records an explicit user
 * decision and stays verified; the graph store requires evidence for it.
 */
export function resolveMcpKnowledgeWriteContext(
  params: KnowledgeWriteContext & { task_id?: string; provenance?: unknown } = {},
  options: {
    clientName?: string;
    review?: boolean;
    sessionTtlHours?: number;
    env?: NodeJS.ProcessEnv;
  } = {}
): KnowledgeWriteContext {
  const env = options.env ?? knowledgeEnvironment();
  const context = resolveKnowledgeWriteContext(params, {
    ...env,
    CONTEXTOS_SESSION_TTL_HOURS:
      env.CONTEXTOS_SESSION_TTL_HOURS ??
      (options.sessionTtlHours === undefined ? undefined : String(options.sessionTtlHours))
  });
  context.author ??= options.clientName ?? 'mcp-client';
  context.status =
    params.provenance === 'user'
      ? params.status === 'stale'
        ? 'stale'
        : 'verified'
      : env.CONTEXTOS_REVIEW_MODE === '1' || options.review
        ? params.status === 'stale'
          ? 'stale'
          : 'proposed'
        : (params.status ?? 'verified');
  return context;
}

/** Default metadata costs no tokens; non-default lifecycle state is always explicit. */
export function compactKnowledgeMetadata(input: KnowledgeWriteContext = {}) {
  return {
    ...(input.namespace && input.namespace !== 'project' ? { namespace: input.namespace } : {}),
    ...(input.expiresAt != null ? { expiresAt: input.expiresAt } : {}),
    ...(input.author ? { author: input.author } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.status && input.status !== 'verified' ? { status: input.status } : {})
  };
}

/** Compact persisted metadata without changing the surrounding record shape. */
export function compactKnowledgeRecord<T extends KnowledgeMetadata>(input: T): T {
  const result = { ...input };
  if (result.status === 'verified') delete result.status;
  if (result.namespace === 'project') delete result.namespace;
  if (result.expiresAt == null) delete result.expiresAt;
  if (result.verifiedAt == null) delete result.verifiedAt;
  if (result.staleReason == null) delete result.staleReason;
  return result;
}

/** Validate a lifecycle transition without imposing visibility or review policy. */
export function transitionStatus(from: KnowledgeStatus, to: KnowledgeStatus): KnowledgeStatus {
  if (
    !['proposed:verified', 'verified:stale', 'stale:verified', 'proposed:stale'].includes(
      `${from}:${to}`
    )
  )
    throw new Error(`Invalid knowledge status transition: ${from} -> ${to}`);
  return to;
}

export function knowledgeColumns(input: KnowledgeMetadata = {}): KnowledgeColumns {
  const context = resolveKnowledgeWriteContext(input, {});
  return {
    author: context.author ?? null,
    task_id: context.taskId ?? null,
    model: context.model ?? null,
    status: context.status!,
    namespace: context.namespace!,
    expires_at: context.expiresAt ?? null,
    verified_at: context.status === 'proposed' ? null : (input.verifiedAt ?? null),
    stale_reason: input.staleReason ?? null
  };
}

/** One additive migration shared by per-view and home-level knowledge stores.
 * Inspect each column so interrupted/partially applied upgrades can safely resume.
 * The caller owns the transaction and schema-version stamp.
 */
export function migrateKnowledgeColumns(db: Database.Database, tables: readonly string[]): void {
  const columns = {
    author: 'TEXT',
    task_id: 'TEXT',
    model: 'TEXT',
    status: "TEXT NOT NULL DEFAULT 'verified' CHECK(status IN ('proposed','verified','stale'))",
    namespace: "TEXT NOT NULL DEFAULT 'project'",
    expires_at: 'INTEGER',
    verified_at: 'INTEGER',
    stale_reason: 'TEXT'
  };
  for (const table of tables) {
    if (!['knowledge_facts', 'verified_links', 'verified_facts'].includes(table))
      throw new Error('Unsupported knowledge table.');
    const existing = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
    );
    for (const [name, definition] of Object.entries(columns))
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    for (const name of ['task_id', 'status'])
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_${name} ON ${table}(${name})`);
  }
}

/** Expiry and task isolation apply before ranking, limits, graph traversal or caching. */
export function knowledgeIsVisible(
  input: KnowledgeWriteContext,
  taskId = knowledgeEnvironment().CONTEXTOS_TASK_ID,
  now = Date.now()
): boolean {
  return (
    (input.expiresAt == null || input.expiresAt > now) &&
    (!input.namespace?.startsWith('task:') || (!!taskId && input.namespace === `task:${taskId}`))
  );
}
