import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import {
  deleteByTask,
  listKnowledge,
  sweepExpiredKnowledge
} from '../../src/core/knowledge/review.js';
import { promoteOnMerge } from '../../src/core/knowledge/promote-on-merge.js';
import taskPromote from '../../src/core/maintenance/actions/task-promote.js';
import { WorkspaceRuntime } from '../../src/core/workspace/runtime.js';
import { entityRef } from '../../src/core/workspace/identity.js';

afterEach(() => vi.unstubAllEnvs());

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    { cwd, encoding: 'utf8' }
  ).trim();

/** A project with a main checkout and a task worktree, plus task knowledge written in the task view. */
async function setup() {
  const f = await createFixtureGroup();
  const main = f.sources[0];
  const taskDir = path.join(f.root, 'service-a-task');
  git(main.rootPath, 'worktree', 'add', '-b', 'task/t1', taskDir);
  const select = () =>
    f.registry.select({ project: [main.projectId], allWorktrees: true }, main.rootPath).sources;
  const task = select().find((s) => s.rootPath === fs.realpathSync(taskDir))!;
  await f.runtime.get(task).index();
  const resolve = (id: string) => {
    const source = f.registry.resolve(id);
    return { source, db: f.runtime.get(source).db.getInstance() };
  };
  const graph = new GraphStore({ home: f.registry.home, resolve });
  const taskView = f.registry.resolve(task.repoId);
  const chunk = (file: string) => {
    const row = resolve(task.repoId)
      .db.prepare(
        "SELECT id FROM chunks WHERE source_file=? AND section_title<>'File Structure' ORDER BY start_line, id LIMIT 1"
      )
      .get(path.join(taskView.rootPath, file)) as { id: string };
    return entityRef(task.repoId, 'chunk', row.id);
  };
  const meta = {
    author: 'worker',
    taskId: 't1',
    namespace: 'task:t1',
    expiresAt: Date.now() + 3_600_000
  };
  const gens = { [task.repoId]: taskView.generation };
  const fact = (content: string, file: string, extra: object = {}) =>
    graph.remember(
      {
        ...meta,
        status: 'verified',
        content,
        scope: 'view',
        scopeId: task.repoId,
        viewIds: [task.repoId],
        provenance: 'code',
        evidenceRefs: [chunk(file)],
        expectedGenerations: gens,
        ...extra
      },
      [task.repoId]
    );
  const link = (a: string, b: string, rationale: string) =>
    graph.link(
      {
        ...meta,
        status: 'proposed',
        source: chunk(a),
        target: chunk(b),
        type: 'calls_api',
        rationale,
        expectedGenerations: gens
      },
      [task.repoId]
    );
  const facts = {
    keep: fact('client posts orders to the order service', 'src/client.ts'),
    changed: fact('server validates orders before saving', 'src/server.ts'),
    gone: fact('the openapi spec lists the orders route', 'openapi.yaml'),
    user: fact('team decision: orders stay synchronous', 'src/client.ts', {
      provenance: 'user',
      scope: 'project',
      scopeId: main.projectId
    })
  };
  const links = {
    keep: link('src/client.ts', 'package.json', 'client depends on the package manifest'),
    changed: link('src/client.ts', 'src/server.ts', 'client calls the server handler')
  };
  // "Merge": the main checkout changes server.ts and deletes the spec, then is reindexed.
  fs.writeFileSync(
    path.join(main.rootPath, 'src', 'server.ts'),
    'export function handler(): string {\n  return "rewritten by the merged change";\n}\n'
  );
  fs.rmSync(path.join(main.rootPath, 'openapi.yaml'));
  git(main.rootPath, 'add', '-A');
  git(main.rootPath, 'commit', '-q', '-m', 'merge task t1');
  const mergeCommit = git(main.rootPath, 'rev-parse', 'HEAD');
  select();
  // The checkout moved, so the original runtime (the index owner) refuses it; use a fresh one.
  await f.runtime.close();
  const fresh = new WorkspaceRuntime(f.registry, 'foundation-130');
  try {
    await fresh.get(f.registry.resolve(main.repoId)).index();
  } finally {
    await fresh.close();
  }
  const scope = () => f.registry.select({}, main.rootPath);
  const options = (extra: object = {}) => ({
    taskId: 't1',
    mergeCommit,
    scope: scope(),
    home: f.registry.home,
    ...extra
  });
  const project = () =>
    f.registry.select({ project: [main.projectId], allWorktrees: true }, main.rootPath);
  const byId = (id: string) =>
    listKnowledge({ scope: project(), home: f.registry.home }).find((r) => r.id === id);
  return {
    f,
    main,
    graph,
    facts,
    links,
    mergeCommit,
    options,
    project,
    byId,
    cleanup: async () => {
      graph.close();
      await f.cleanup();
    }
  };
}

describe('promote-on-merge', () => {
  it('promotes what verifies, drops what does not, and writes nothing on dry run', async () => {
    const t = await setup();
    try {
      const before = t.graph.revision();
      const dry = promoteOnMerge(t.options({ dryRun: true }));
      expect(dry.dryRun).toBe(true);
      expect(dry.targetViewId).toBe(t.main.repoId);
      expect(dry.promoted.map((p) => p.id).sort()).toEqual(
        [t.facts.keep.id, t.links.keep.id].sort()
      );
      expect(Object.fromEntries(dry.dropped.map((d) => [d.id, d.reason]))).toEqual({
        [t.facts.changed.id]: 'content changed',
        [t.facts.gone.id]: 'file deleted',
        [t.links.changed.id]: 'content changed'
      });
      expect(dry.skipped).toEqual([
        expect.objectContaining({ id: t.facts.user.id, reason: 'user decision' })
      ]);
      expect(t.graph.revision()).toBe(before);
      expect(t.byId(t.facts.keep.id)).toMatchObject({ namespace: 'task:t1', scope: 'view' });

      const report = promoteOnMerge(t.options());
      expect(report.promoted.map((p) => p.id).sort()).toEqual(dry.promoted.map((p) => p.id).sort());
      const fact = t.byId(t.facts.keep.id)!;
      expect(fact).toMatchObject({
        namespace: 'project',
        status: 'verified',
        scope: 'project',
        scopeId: t.main.projectId,
        taskId: 't1',
        author: 'worker'
      });
      expect(fact.expiresAt ?? null).toBeNull();
      // Evidence now lives in the merged view, not the task worktree.
      expect(fact.evidence).toEqual([expect.objectContaining({ viewId: t.main.repoId })]);
      const link = t.byId(t.links.keep.id)!;
      expect(link).toMatchObject({ namespace: 'project', status: 'verified' });
      expect(link.evidence?.every((e) => (e as { viewId: string }).viewId === t.main.repoId)).toBe(
        true
      );
      // Dropped and user records are untouched; nothing reaches group scope.
      for (const id of [t.facts.changed.id, t.facts.gone.id, t.links.changed.id, t.facts.user.id])
        expect(t.byId(id)).toMatchObject({ namespace: 'task:t1' });
      expect(
        listKnowledge({ scope: t.project(), home: t.f.registry.home }).some(
          (r) => r.scope === 'group'
        )
      ).toBe(false);
    } finally {
      await t.cleanup();
    }
  }, 60_000);

  it('promotes records that expired within the grace window, never beyond it', async () => {
    const t = await setup();
    try {
      const day = 24 * 3_600_000;
      const setExpiry = (id: string, at: number) => {
        const handle = new Database(path.join(t.f.registry.home, 'graph.db'));
        try {
          for (const table of ['verified_facts', 'verified_links'])
            handle.prepare(`UPDATE ${table} SET expires_at=? WHERE id=?`).run(at, id);
        } finally {
          handle.close();
        }
      };
      setExpiry(t.facts.keep.id, Date.now() - 2 * day); // expired 2 days ago: inside the window
      setExpiry(t.links.keep.id, Date.now() - 30 * day); // expired 30 days ago: outside it

      // Expired records stay out of normal retrieval and listings.
      expect(
        listKnowledge({ scope: t.project(), home: t.f.registry.home }).map((r) => r.id)
      ).not.toContain(t.facts.keep.id);

      // A zero window restores the strict behaviour.
      const strict = promoteOnMerge(t.options({ dryRun: true, expiredGraceHours: 0 }));
      expect(strict.promoted).toEqual([]);
      const reasons = Object.fromEntries(strict.dropped.map((d) => [d.id, d.reason]));
      expect(reasons[t.facts.keep.id]).toBe('expired');
      expect(reasons[t.links.keep.id]).toBe('expired');

      // The expiry sweep keeps expired task records for the grace period, then deletes them.
      const sweepOptions = { scope: t.project(), home: t.f.registry.home };
      expect(sweepExpiredKnowledge(sweepOptions).count).toBe(1); // only the 30-day-old link
      expect(sweepExpiredKnowledge(sweepOptions).count).toBe(0);
      const report = promoteOnMerge(t.options());
      expect(report.promoted.map((p) => p.id)).toEqual([t.facts.keep.id]);
      expect(t.byId(t.links.keep.id)).toBeUndefined();
      const fact = t.byId(t.facts.keep.id)!;
      expect(fact).toMatchObject({ namespace: 'project', status: 'verified' });
      expect(fact.expiresAt ?? null).toBeNull();
    } finally {
      await t.cleanup();
    }
  }, 90_000);

  it('is idempotent', async () => {
    const t = await setup();
    try {
      promoteOnMerge(t.options());
      const revision = t.graph.revision();
      const again = promoteOnMerge(t.options());
      expect(again.promoted).toEqual([]);
      expect(again.alreadyPromoted).toBe(2);
      expect(again.dropped).toHaveLength(3);
      expect(t.graph.revision()).toBe(revision);
    } finally {
      await t.cleanup();
    }
  }, 60_000);

  it('can still be rolled back after promotion', async () => {
    const t = await setup();
    try {
      promoteOnMerge(t.options());
      const result = deleteByTask('t1', { scope: t.project(), home: t.f.registry.home });
      // Promoted records keep their task ID, so a revert removes them with the rest of the task.
      expect(result.records.map((r) => r.id)).toContain(t.facts.keep.id);
      expect(result.records.map((r) => r.id)).toContain(t.links.keep.id);
      expect(t.byId(t.facts.keep.id)).toBeUndefined();
      expect(result.skipped.map((r) => r.id)).toEqual([t.facts.user.id]);
    } finally {
      await t.cleanup();
    }
  }, 60_000);

  it('refuses when no ready view is at the merge commit', async () => {
    const t = await setup();
    try {
      // A commit no registered view is checked out at (the task worktree sits on the first commit).
      const tree = git(t.main.rootPath, 'rev-parse', 'HEAD^{tree}');
      const first = git(t.main.rootPath, 'commit-tree', tree, '-p', 'HEAD', '-m', 'orphan');
      expect(() => promoteOnMerge(t.options({ mergeCommit: first }))).toThrow(
        /No view of this project is at merge commit/
      );
      expect(() => promoteOnMerge(t.options({ mergeCommit: 'nope' }))).toThrow(/Cannot resolve/);
    } finally {
      await t.cleanup();
    }
  }, 60_000);

  it('task_promote previews, then requires agent-review permission and a matching preview', async () => {
    const t = await setup();
    try {
      const ctx = (preview?: { affectedRecordIds: string[] }) =>
        ({
          home: t.f.registry.home,
          scope: t.f.registry.select({}, t.main.rootPath),
          config: {},
          writeContext: { author: 'agent' },
          verbose: true,
          actions: [],
          preview
        }) as never;
      const args = { task_id: 't1', merge_commit: t.mergeCommit };
      expect(taskPromote.kind).toBe('destructive');
      const preview = await taskPromote.preview!(ctx(), args);
      expect(preview.affectedRecordIds.sort()).toEqual([t.facts.keep.id, t.links.keep.id].sort());
      expect(preview.result).toMatchObject({
        promotionAllowed: false,
        promotedCount: 2,
        droppedCount: 3
      });
      await expect(
        Promise.resolve().then(() => taskPromote.run(ctx(preview), args))
      ).rejects.toThrow(/CONTEXTOS_ALLOW_AGENT_REVIEW/);
      expect(t.byId(t.facts.keep.id)).toMatchObject({ namespace: 'task:t1' });

      vi.stubEnv('CONTEXTOS_ALLOW_AGENT_REVIEW', '1');
      await expect(
        Promise.resolve().then(() =>
          taskPromote.run(ctx({ affectedRecordIds: [t.facts.keep.id] }), args)
        )
      ).rejects.toThrow(/Task writes changed after preview/);
      const result = (await taskPromote.run(ctx(preview), args)) as { promotedCount: number };
      expect(result.promotedCount).toBe(2);
      expect(t.byId(t.facts.keep.id)).toMatchObject({ namespace: 'project' });
    } finally {
      await t.cleanup();
    }
  }, 60_000);
});
