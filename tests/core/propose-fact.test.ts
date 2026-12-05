import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { proposeFact } from '../../src/core/knowledge/propose.js';
import { rememberCommand } from '../../src/cli/commands/remember.js';
import {
  deleteByTask,
  listKnowledge,
  setKnowledgeStatus
} from '../../src/core/knowledge/review.js';
import { verifyKnowledge } from '../../src/core/verify/index.js';
import { entityRef } from '../../src/core/workspace/identity.js';

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function setup() {
  const f = await createFixtureGroup();
  const source = f.sources[0];
  const base = { home: f.registry.home, cwd: source.rootPath };
  const list = () =>
    listKnowledge({ scope: f.registry.select({}, source.rootPath), home: f.registry.home });
  const chunk = () => {
    const db = f.runtime.get(source).db.getInstance();
    const row = db
      .prepare("SELECT id FROM chunks WHERE source_file=? AND section_title='File Structure'")
      .get(path.join(source.rootPath, 'src', 'client.ts')) as { id: string };
    return entityRef(source.repoId, 'chunk', row.id);
  };
  return { ...f, source, base, list, chunk };
}

describe('proposeFact (contextos remember --proposed)', () => {
  it('stores an evidence-free lesson as a proposed agent fact with attribution', async () => {
    const f = await setup();
    try {
      const result = proposeFact({
        ...f.base,
        content: '  Retry the order call with backoff.  ',
        category: 'lesson',
        author: 'friday',
        taskId: 't-1',
        model: 'm'
      });
      expect(result).toMatchObject({
        status: 'proposed',
        existing: false,
        scope: 'project',
        scopeId: f.source.projectId,
        evidence: 0,
        author: 'friday',
        taskId: 't-1'
      });
      const [record] = f.list();
      expect(record).toMatchObject({
        id: result.id,
        status: 'proposed',
        author: 'friday',
        taskId: 't-1',
        model: 'm',
        content: 'Retry the order call with backoff.'
      });
      expect(record.payload).toMatchObject({ provenance: 'agent', category: 'lesson' });
      expect(f.list().filter((r) => r.status === 'verified')).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  });

  it('a review accept is the only way it becomes verified', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'lesson one', category: 'lesson' });
      setKnowledgeStatus([id], 'verified', {
        scope: f.registry.select({}, f.source.rootPath),
        home: f.registry.home
      });
      expect(f.list().find((r) => r.id === id)?.status).toBe('verified');
      // Re-proposing accepted text does not downgrade it.
      const again = proposeFact({ ...f.base, content: 'lesson one', category: 'lesson' });
      expect(again).toMatchObject({ id, existing: true });
      expect(f.list().find((r) => r.id === id)?.status).toBe('verified');
    } finally {
      await f.cleanup();
    }
  });

  it('is idempotent for the same proposed text and keeps one record', async () => {
    const f = await setup();
    try {
      const a = proposeFact({ ...f.base, content: 'same text' });
      const b = proposeFact({ ...f.base, content: 'same text' });
      expect(b.id).toBe(a.id);
      expect(f.list().filter((r) => r.content === 'same text')).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  });

  it('captures and checks evidence like ctx_remember, still proposed', async () => {
    const f = await setup();
    try {
      const result = proposeFact({
        ...f.base,
        content: 'client posts orders',
        evidence: [f.chunk()]
      });
      expect(result).toMatchObject({ status: 'proposed', evidence: 1 });
      expect(() =>
        proposeFact({
          ...f.base,
          content: 'bad',
          evidence: [entityRef('nope', 'chunk', 'x')]
        })
      ).toThrow(/outside the selected view/);
      expect(() =>
        proposeFact({
          ...f.base,
          content: 'bad2',
          evidence: [entityRef(f.source.repoId, 'chunk', 'missing')]
        })
      ).toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it('rejects empty text and group scope, and the store refuses group agent facts', async () => {
    const f = await setup();
    try {
      expect(() => proposeFact({ ...f.base, content: '   ' })).toThrow(/requires text/);
      expect(() => proposeFact({ ...f.base, content: 'x', level: 'group' as never })).toThrow(
        /project or view/
      );
      const graph = new GraphStore({
        home: f.registry.home,
        resolve: (id) => ({
          source: f.registry.resolve(id),
          db: f.runtime.get(f.registry.resolve(id)).db.getInstance()
        })
      });
      expect(() =>
        graph.remember(
          {
            content: 'x',
            scope: 'group',
            scopeId: 'g',
            viewIds: [f.source.repoId],
            provenance: 'agent'
          },
          [f.source.repoId],
          { groupId: 'g' }
        )
      ).toThrow(/cannot be group scope/);
      graph.close();
    } finally {
      await f.cleanup();
    }
  });

  it('the store saves any agent fact as proposed even if the caller asks for verified', async () => {
    const f = await setup();
    try {
      const graph = new GraphStore({
        home: f.registry.home,
        resolve: (id) => ({
          source: f.registry.resolve(id),
          db: f.runtime.get(f.registry.resolve(id)).db.getInstance()
        })
      });
      const fact = graph.remember(
        {
          content: 'forced',
          scope: 'view',
          scopeId: f.source.repoId,
          viewIds: [f.source.repoId],
          provenance: 'agent',
          status: 'verified'
        },
        [f.source.repoId]
      );
      expect(fact.status).toBe('proposed');
      graph.close();
    } finally {
      await f.cleanup();
    }
  });

  it('does not overwrite a user decision with the same text', async () => {
    const f = await setup();
    try {
      const graph = new GraphStore({
        home: f.registry.home,
        resolve: (id) => ({
          source: f.registry.resolve(id),
          db: f.runtime.get(f.registry.resolve(id)).db.getInstance()
        })
      });
      const user = graph.remember(
        {
          content: 'we use REST',
          scope: 'project',
          scopeId: f.source.projectId,
          viewIds: [f.source.repoId],
          provenance: 'user'
        },
        [f.source.repoId],
        { projectIds: [f.source.projectId] }
      );
      graph.close();
      const result = proposeFact({ ...f.base, content: 'we use REST' });
      expect(result).toMatchObject({ id: user.id, existing: true });
      expect(f.list().find((r) => r.id === user.id)).toMatchObject({ status: 'verified' });
    } finally {
      await f.cleanup();
    }
  });
});

type Fixture = Awaited<ReturnType<typeof setup>>;
const openGraph = (f: Fixture) =>
  new GraphStore({
    home: f.registry.home,
    resolve: (id) => ({
      source: f.registry.resolve(id),
      db: f.runtime.get(f.registry.resolve(id)).db.getInstance()
    })
  });
const accept = (f: Fixture, id: string) =>
  setKnowledgeStatus([id], 'verified', {
    scope: f.registry.select({}, f.source.rootPath),
    home: f.registry.home
  });

describe('review blockers (PR 99)', () => {
  it('1: a proposal that goes stale and valid again is restored to proposed, never verified', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'evidence lesson', evidence: [f.chunk()] });
      const graph = openGraph(f);
      const file = path.join(f.source.rootPath, 'src', 'client.ts');
      expect(graph.invalidateFile(f.source.repoId, file)).toBe(1);
      expect(f.list().find((r) => r.id === id)?.status).toBe('stale');
      const scope = { home: f.registry.home, viewIds: [f.source.repoId] };
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)).toMatchObject({ status: 'proposed' });
      expect(f.list().find((r) => r.id === id)?.verifiedAt ?? null).toBeNull();
      // A second sweep and a second stale/valid cycle change nothing either.
      graph.invalidateFile(f.source.repoId, file);
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)?.status).toBe('proposed');
      // An accepted fact still comes back verified after the same cycle.
      accept(f, id);
      graph.invalidateFile(f.source.repoId, file);
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)?.status).toBe('verified');
      graph.close();
    } finally {
      await f.cleanup();
    }
  });

  it('1b: a proposal the sweep itself marks stale is restored to proposed, and accept clears the marker', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'sweep lesson', evidence: [f.chunk()] });
      const repo = f.runtime.get(f.source).db.getInstance();
      const chunkId = f.chunk().split(':').pop()!;
      const { hash } = repo.prepare('SELECT hash FROM chunks WHERE id=?').get(chunkId) as {
        hash: string;
      };
      const scope = { home: f.registry.home, viewIds: [f.source.repoId] };
      repo.prepare('UPDATE chunks SET hash=? WHERE id=?').run('changed', chunkId);
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)?.status).toBe('stale');
      repo.prepare('UPDATE chunks SET hash=? WHERE id=?').run(hash, chunkId);
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)).toMatchObject({ status: 'proposed' });
      expect(f.list().find((r) => r.id === id)?.verifiedAt ?? null).toBeNull();
      // Accepting a stale proposal drops the marker: a later stale/valid cycle keeps it verified.
      repo.prepare('UPDATE chunks SET hash=? WHERE id=?').run('changed', chunkId);
      await verifyKnowledge({ scope });
      accept(f, id);
      expect(f.list().find((r) => r.id === id)?.payload).not.toHaveProperty('staleFrom');
      repo.prepare('UPDATE chunks SET hash=? WHERE id=?').run('changed-again', chunkId);
      await verifyKnowledge({ scope });
      repo.prepare('UPDATE chunks SET hash=? WHERE id=?').run(hash, chunkId);
      await verifyKnowledge({ scope });
      expect(f.list().find((r) => r.id === id)?.status).toBe('verified');
    } finally {
      await f.cleanup();
    }
  });

  it('2: --view writes to exactly that checkout, or fails', async () => {
    const f = await setup();
    try {
      const taskDir = path.join(f.root, 'service-a-task');
      execFileSync(
        'git',
        [
          '-c',
          'user.name=F',
          '-c',
          'user.email=f@example.test',
          'worktree',
          'add',
          '-b',
          't/x',
          taskDir
        ],
        { cwd: f.source.rootPath }
      );
      const task = f.registry
        .select({ project: [f.source.projectId], allWorktrees: true }, f.source.rootPath)
        .sources.find((s) => s.rootPath === fs.realpathSync(taskDir))!;
      await f.runtime.get(task).index();
      const result = proposeFact({
        ...f.base,
        view: task.repoId,
        level: 'view',
        content: 'task view lesson'
      });
      expect(result).toMatchObject({ viewId: task.repoId, scopeId: task.repoId, scope: 'view' });
      const record = listKnowledge({
        scope: f.registry.select({ repo: [task.repoId] }, taskDir),
        home: f.registry.home
      }).find((r) => r.id === result.id);
      expect(record?.payload?.viewIds).toEqual([task.repoId]);
      expect(() => proposeFact({ ...f.base, view: 'no-such-view', content: 'x' })).toThrow();
      // A project name or path is not a view id.
      expect(() => proposeFact({ ...f.base, view: f.source.name, content: 'y' })).toThrow(
        /Unknown view/
      );
      expect(() =>
        proposeFact({ ...f.base, view: task.repoId, scope: { project: ['p'] }, content: 'z' })
      ).toThrow(/not both/);
    } finally {
      await f.cleanup();
    }
  });

  it('3: duplicate text keeps the first task; rollback of either task is sane', async () => {
    const f = await setup();
    try {
      const a = proposeFact({ ...f.base, content: 'shared lesson', taskId: 'A', author: 'a' });
      const b = proposeFact({ ...f.base, content: 'shared lesson', taskId: 'B', author: 'b' });
      expect(b).toMatchObject({ id: a.id, existing: true, disposition: 'existing', taskId: 'A' });
      const record = f.list().find((r) => r.id === a.id);
      expect(record).toMatchObject({ taskId: 'A', author: 'a' });
      const options = { scope: f.registry.select({}, f.source.rootPath), home: f.registry.home };
      expect(deleteByTask('B', { ...options, dryRun: true }).count).toBe(0);
      expect(f.list().some((r) => r.id === a.id)).toBe(true);
      deleteByTask('A', options);
      expect(f.list().some((r) => r.id === a.id)).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it('4: dedup lookup runs under the write lock, so a concurrent accept cannot be undone', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'raced lesson' });
      const graph = openGraph(f);
      const other = new Database(path.join(f.registry.home, 'graph.db'));
      other.pragma('busy_timeout = 0');
      let blocked = false;
      const internal = graph as unknown as { db: Database.Database };
      const prepare = internal.db.prepare.bind(internal.db);
      let fired = false;
      (internal.db as { prepare: unknown }).prepare = (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes('FROM verified_facts WHERE identity')) return statement;
        return new Proxy(statement, {
          get(target, key) {
            if (key !== 'get')
              return Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key);
            return (...args: unknown[]) => {
              const row = (target.get as (...a: unknown[]) => unknown)(...args);
              if (!fired) {
                fired = true;
                try {
                  other.prepare("UPDATE verified_facts SET status='verified' WHERE id=?").run(id);
                } catch (error) {
                  blocked = (error as { code?: string }).code === 'SQLITE_BUSY';
                }
              }
              return row;
            };
          }
        });
      };
      graph.rememberWithOutcome(
        {
          content: 'raced lesson',
          scope: 'project',
          scopeId: f.source.projectId,
          viewIds: [f.source.repoId],
          provenance: 'agent'
        },
        [f.source.repoId],
        { projectIds: [f.source.projectId] }
      );
      expect(fired).toBe(true);
      expect(blocked).toBe(true);
      other.close();
      graph.close();
    } finally {
      await f.cleanup();
    }
  });

  it('5: export/import keeps an accepted agent fact accepted and never invents acceptance', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'accepted lesson', evidence: [f.chunk()] });
      accept(f, id);
      const graph = openGraph(f);
      const views = [f.source.repoId];
      const archive = JSON.parse(JSON.stringify(graph.exportKnowledge(views)));
      expect(archive.facts).toHaveLength(1);
      graph.forget(id, views);
      graph.importKnowledge(archive, views);
      expect(f.list().find((r) => r.id === id)).toMatchObject({ status: 'verified' });
      expect(f.list().find((r) => r.id === id)?.verifiedAt).toBeTruthy();

      // A pending proposal, or an archive claiming verified without a review stamp, stays proposed.
      for (const mutate of [
        (x: Record<string, unknown>) => Object.assign(x, { status: 'proposed', verifiedAt: null }),
        (x: Record<string, unknown>) => Object.assign(x, { status: 'verified', verifiedAt: null })
      ]) {
        graph.forget(id, views);
        const copy = structuredClone(archive);
        mutate(copy.facts[0]);
        graph.importKnowledge(copy, views);
        expect(f.list().find((r) => r.id === id)?.status).toBe('proposed');
      }

      // Accepted agent fact promoted to group scope must still import.
      graph.forget(id, views);
      const grouped = structuredClone(archive);
      Object.assign(grouped.facts[0], { scope: 'group', scopeId: 'g1', evidence: [] });
      graph.importKnowledge(grouped, views, { groupIds: ['g1'] });
      expect(graph.exportKnowledge(views, true, { groupId: 'g1' }).facts[0]).toMatchObject({
        scope: 'group',
        status: 'verified'
      });
      // ...but an unaccepted group-scope agent fact is still refused.
      graph.forget(id, views);
      Object.assign(grouped.facts[0], { status: 'proposed', verifiedAt: null });
      expect(() => graph.importKnowledge(grouped, views, { groupIds: ['g1'] })).toThrow(
        /cannot be group scope/
      );

      // Conflict: the destination already holds this text under another id; it is left intact.
      graph.forget(id, views);
      const existing = proposeFact({ ...f.base, content: 'accepted lesson', evidence: [] });
      accept(f, existing.id);
      const before = f.list().find((r) => r.id === existing.id);
      const conflicting = structuredClone(archive);
      conflicting.facts[0].evidence = [];
      graph.importKnowledge(conflicting, views);
      const after = f.list().filter((r) => r.content === 'accepted lesson');
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: existing.id, status: 'verified' });
      expect(after[0].createdAt).toBe(before?.createdAt);
      graph.close();
    } finally {
      await f.cleanup();
    }
  });

  it('reports the stored state when the text matches a verified decision', async () => {
    const f = await setup();
    try {
      const { id } = proposeFact({ ...f.base, content: 'verified text' });
      accept(f, id);
      const again = proposeFact({ ...f.base, content: 'verified text' });
      expect(again).toMatchObject({ id, status: 'verified', disposition: 'existing' });
    } finally {
      await f.cleanup();
    }
  });
});

describe('contextos remember command', () => {
  const run = (args: string[]) => rememberCommand.parseAsync(['node', 'remember', ...args]);
  const captured = () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => void out.push(String(m)));
    vi.spyOn(console, 'error').mockImplementation((m) => void err.push(String(m)));
    return { out, err };
  };

  it('refuses without --proposed and writes nothing', async () => {
    const f = await setup();
    try {
      const io = captured();
      await run(['--view', f.source.repoId, '--text', 'x', '--json']);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(io.out[0]).error).toMatch(/--proposed/);
      expect(f.list()).toHaveLength(0);
    } finally {
      await f.cleanup();
    }
  });

  it('writes a proposal and prints JSON', async () => {
    const f = await setup();
    try {
      const io = captured();
      await run([
        '--project',
        f.source.name,
        '--category',
        'lesson',
        '--text',
        'cli lesson',
        '--proposed',
        '--author',
        'friday',
        '--task-id',
        'T9',
        '--json'
      ]);
      expect(process.exitCode).toBeUndefined();
      const printed = JSON.parse(io.out[0]);
      expect(printed).toMatchObject({ status: 'proposed', author: 'friday', taskId: 'T9' });
      expect(f.list().find((r) => r.id === printed.id)).toMatchObject({
        status: 'proposed',
        taskId: 'T9'
      });
    } finally {
      await f.cleanup();
    }
  });
});
