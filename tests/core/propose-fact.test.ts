import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { proposeFact } from '../../src/core/knowledge/propose.js';
import { rememberCommand } from '../../src/cli/commands/remember.js';
import { listKnowledge, setKnowledgeStatus } from '../../src/core/knowledge/review.js';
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
