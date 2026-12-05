import Database from 'better-sqlite3';
import { GraphStore, type VerifiedFact } from './graph-store.js';
import { resolveKnowledgeWriteContext } from './write-context.js';
import { WorkspaceRegistry, type ScopeSelectors } from '../workspace/registry.js';
import { parseRef } from '../workspace/identity.js';
import { getContextOSHome } from '../storage/database.js';
import type { KnowledgeStatus } from './write-context.js';

export interface ProposeFactOptions {
  content: string;
  /** Free-form label; `lesson` is the convention for agent-learned lessons. */
  category?: string;
  /** Selects the project the fact belongs to; defaults to the project in `cwd`. */
  scope?: ScopeSelectors;
  /** Exact view (branch/worktree) id to write to; honoured as given or rejected. */
  view?: string;
  /** `project` (default) or `view`; group scope is a human decision and not available. */
  level?: 'project' | 'view';
  author?: string;
  taskId?: string;
  model?: string;
  /** Qualified chunk refs (`<view>:chunk:<id>`) in the selected view; optional. */
  evidence?: string[];
  expiresAt?: number | null;
  cwd?: string;
  home?: string;
}
export interface ProposeFactResult {
  id: string;
  /** The stored state of the returned record (not necessarily a pending proposal). */
  status: KnowledgeStatus;
  provenance: VerifiedFact['provenance'];
  /** `proposed`: new proposal. `existing`: the same text already existed and was left untouched. */
  disposition: 'proposed' | 'existing';
  /** True when the same text already exists and was left untouched. */
  existing: boolean;
  scope: VerifiedFact['scope'];
  scopeId: string;
  viewId: string;
  projectId: string;
  evidence: number;
  author?: string;
  taskId?: string;
}

/**
 * The CLI write path for agents (`contextos remember --proposed`). It is a thin front end over
 * `GraphStore.remember`, the same validated store `ctx_remember` uses, with one fixed policy:
 * the fact is stored with `agent` provenance, which the store always saves as `proposed`.
 * Duplicates are first-writer-wins: matching text returns the existing record unchanged, with its
 * original task, author and evidence. A later task's rollback therefore never removes it.
 * Evidence is optional; when given it is captured and checked against the selected view's current
 * generation exactly like `ctx_remember`. Nothing here can create a verified fact.
 */
export function proposeFact(options: ProposeFactOptions): ProposeFactResult {
  const content = options.content.trim();
  if (!content) throw new Error('A fact requires text.');
  const level = options.level ?? 'project';
  if (level !== 'project' && level !== 'view')
    throw new Error('Proposals are project or view scope; a human promotes them further.');
  const home = options.home ?? getContextOSHome();
  const registry = new WorkspaceRegistry(home);
  const dbs: Database.Database[] = [];
  let graph: GraphStore | undefined;
  try {
    if (options.view && options.scope?.project?.length)
      throw new Error('Use a project or a view, not both.');
    let scope = registry.select(
      options.view ? { repo: [options.view] } : (options.scope ?? {}),
      options.cwd ?? process.cwd()
    );
    let source = scope.sources.find((s) => s.repoId === scope.activeRepoId) ?? scope.sources[0];
    if (options.view) {
      // The generic selector may substitute the current checkout of the same project. An
      // explicit view is the exact checkout to write to, or an error.
      const exact = registry.resolve(options.view);
      if (exact.repoId !== options.view) throw new Error(`Unknown view: ${options.view}`);
      if (['unavailable', 'removed', 'inactive', 'deleting'].includes(exact.state))
        throw new Error(`View is unavailable: ${options.view}`);
      source = exact;
      scope = { ...scope, sources: [exact], activeRepoId: exact.repoId };
    }
    if (!source) throw new Error('No selected view.');
    if (new Set(scope.sources.map((s) => s.projectId)).size > 1)
      throw new Error('Select exactly one project.');
    const evidence = [...new Set(options.evidence ?? [])];
    const expectedGenerations: Record<string, number> = {};
    for (const ref of evidence) {
      const parsed = parseRef(ref);
      const view = scope.sources.find((s) => s.repoId === parsed?.repoId);
      if (!parsed || !view) throw new Error(`Evidence is outside the selected view: ${ref}`);
      expectedGenerations[view.repoId] = view.generation;
    }
    graph = new GraphStore({
      home,
      resolve: (id) => {
        const resolved = registry.resolve(id);
        const db = new Database(resolved.dbPath, { fileMustExist: true });
        db.pragma('busy_timeout = 5000');
        dbs.push(db);
        return { source: resolved, db };
      }
    });
    graph.setTaskContext(options.taskId);
    const context = resolveKnowledgeWriteContext({
      author: options.author,
      taskId: options.taskId,
      model: options.model,
      expiresAt: options.expiresAt,
      status: 'proposed'
    });
    const { fact, created } = graph.rememberWithOutcome(
      {
        ...context,
        status: 'proposed',
        content,
        scope: level,
        scopeId: level === 'view' ? source.repoId : source.projectId,
        viewIds: [source.repoId],
        provenance: 'agent',
        category: options.category,
        evidenceRefs: evidence,
        expectedGenerations
      },
      [source.repoId],
      { projectIds: [source.projectId] }
    );
    return {
      id: fact.id,
      status: fact.status ?? 'verified',
      provenance: fact.provenance,
      disposition: created ? 'proposed' : 'existing',
      existing: !created,
      scope: fact.scope,
      scopeId: fact.scopeId,
      viewId: source.repoId,
      projectId: source.projectId,
      evidence: fact.evidence.length,
      ...(fact.author ? { author: fact.author } : {}),
      ...(fact.taskId ? { taskId: fact.taskId } : {})
    };
  } finally {
    graph?.close();
    for (const db of dbs) db.close();
    registry.close();
  }
}
