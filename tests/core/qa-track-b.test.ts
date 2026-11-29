import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { entityRef } from '../../src/core/workspace/identity.js';
import {
  listKnowledge,
  setKnowledgeStatus,
  promoteKnowledge
} from '../../src/core/knowledge/review.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { verifyKnowledge } from '../../src/core/verify/index.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { reviewCommand } from '../../src/cli/commands/review.js';
import { taskCommand } from '../../src/cli/commands/task.js';
import { backupCommand } from '../../src/cli/commands/backup.js';
import { exportCommand } from '../../src/cli/commands/export.js';
import { importCommand } from '../../src/cli/commands/import.js';
import { createBackup } from '../../src/core/backup/index.js';

let f: Awaited<ReturnType<typeof createFixtureGroup>>;
let graph: GraphStore;
let cwd: string;
const anchor = (index: number, file: string) => {
  const source = f.sources[index];
  const row = f.runtime
    .get(source)
    .db.getInstance()
    .prepare("SELECT id FROM chunks WHERE source_file=? AND section_title='File Structure'")
    .get(path.join(source.rootPath, file)) as { id: string };
  return entityRef(source.repoId, 'chunk', row.id);
};
const options = () => ({
  home: f.registry.home,
  scope: f.registry.select({ group: f.group.id }, f.sources[0].rootPath)
});
const remember = (content: string, extra = {}) =>
  graph.remember(
    {
      content,
      provenance: 'user',
      scope: 'view',
      scopeId: f.sources[0].repoId,
      viewIds: [f.sources[0].repoId],
      ...extra
    },
    f.sources.map((s) => s.repoId)
  );

beforeAll(async () => {
  f = await createFixtureGroup();
  cwd = process.cwd();
  graph = new GraphStore({
    home: f.registry.home,
    resolve: (id) => {
      const source = f.registry.resolve(id);
      return { source, db: f.runtime.get(source).db.getInstance() };
    }
  });
}, 30000);
afterAll(async () => {
  process.chdir(cwd);
  graph?.close();
  await f?.cleanup();
});

it('round-trips promoted group and project facts through the CLI and rejects foreign groups', async () => {
  const groupFact = remember('Roundtrip group preference');
  const projectFact = remember('Roundtrip project preference');
  promoteKnowledge([groupFact.id], 'group', options());
  promoteKnowledge([projectFact.id], 'project', options());
  process.chdir(f.sources[0].rootPath);
  const file = path.join(f.root, 'export.json');
  await exportCommand.parseAsync(['node', 'export', file]);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(data.data.knowledge.facts).toContainEqual(
    expect.objectContaining({ id: groupFact.id, scope: 'group' })
  );
  await importCommand.parseAsync(['node', 'import', file]);
  expect(process.exitCode ?? 0).toBe(0);
  expect(listKnowledge(options()).find((r) => r.id === groupFact.id)).toMatchObject({
    scope: 'group',
    namespace: 'group',
    status: 'verified'
  });
  const foreign = f.registry.ensureGroup('foreign');
  data.data.knowledge.facts.find((r: { id: string }) => r.id === groupFact.id).scopeId = foreign.id;
  data.data.knowledge.facts.unshift({
    ...data.data.knowledge.facts[0],
    id: crypto.randomUUID(),
    content: 'Atomic rollback sentinel',
    scope: 'view',
    scopeId: f.sources[0].repoId,
    viewIds: [f.sources[0].repoId]
  });
  fs.writeFileSync(file, JSON.stringify(data));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await importCommand.parseAsync(['node', 'import', file]);
    expect(process.exitCode).toBe(1);
    expect(
      graph.searchFacts('Atomic rollback sentinel', { viewIds: [f.sources[0].repoId] })
    ).toEqual([]);
  } finally {
    error.mockRestore();
    process.exitCode = 0;
    process.chdir(cwd);
  }
});

it('keeps review payload metadata consistent and proposals unverified until accepted', async () => {
  const source = f.sources[0];
  const fact = remember('Review metadata architecture', {
    provenance: 'code',
    status: 'proposed',
    namespace: 'session',
    expiresAt: Date.now() + 60000,
    verifiedAt: Date.now(),
    evidenceRefs: [anchor(0, 'src/client.ts')],
    expectedGenerations: { [source.repoId]: source.generation }
  });
  expect(fact.verifiedAt).toBeNull();
  await verifyKnowledge({ scope: { home: f.registry.home, viewIds: [source.repoId] } });
  expect(listKnowledge(options()).find((r) => r.id === fact.id)?.verifiedAt).toBeNull();
  const accepted = setKnowledgeStatus([fact.id], 'verified', options())[0];
  expect(accepted.payload).toMatchObject({ status: 'verified', verifiedAt: accepted.verifiedAt });
  const read = listKnowledge(options()).find((r) => r.id === fact.id)!;
  expect(read.payload).toMatchObject({ status: read.status, verifiedAt: read.verifiedAt });
  const promoted = promoteKnowledge([fact.id], 'project', options())[0];
  expect(promoted.payload).toMatchObject({
    status: 'verified',
    namespace: 'project',
    expiresAt: null,
    verifiedAt: promoted.verifiedAt
  });
});

it('rejects past expiries for graph facts, links and legacy facts', () => {
  expect(() => remember('Past expiry', { expiresAt: Date.now() - 1 })).toThrow(
    'expires_at must be in the future'
  );
  expect(() =>
    new KnowledgeStore(f.runtime.get(f.sources[0]).db).learnFact('Past expiry', 'general', {
      expiresAt: 1
    })
  ).toThrow('expires_at must be in the future');
  expect(() =>
    graph.link(
      {
        source: anchor(0, 'src/client.ts'),
        target: anchor(1, 'src/worker.ts'),
        type: 'imports',
        rationale: 'past expiry',
        expiresAt: 1,
        expectedGenerations: Object.fromEntries(f.sources.map((s) => [s.repoId, s.generation]))
      },
      f.sources.map((s) => s.repoId)
    )
  ).toThrow('expires_at must be in the future');
});

it('prints human list tables, JSON on request, unique review prefixes and rollback dry runs', async () => {
  const fact = remember('Readable review row', { author: 'qa-author', taskId: 'qa-task' });
  process.chdir(f.sources[0].rootPath);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const output = () => log.mock.calls.map((c) => c.join(' ')).join('\n');
  try {
    await reviewCommand.parseAsync(['node', 'review', 'list']);
    expect(output()).toContain('ID');
    expect(output()).toContain('qa-author');
    expect(output()).not.toContain('"payload"');
    log.mockClear();
    await reviewCommand.parseAsync(['node', 'review', 'show', fact.id.slice(0, 8)]);
    expect(JSON.parse(output()).id).toBe(fact.id);
    log.mockClear();
    await taskCommand.parseAsync(['node', 'task', 'list']);
    expect(output()).toContain('TASK');
    expect(output()).toContain('qa-task');
    log.mockClear();
    await taskCommand.parseAsync(['node', 'task', 'rollback', 'qa-task']);
    expect(output()).toContain('dry run — re-run with --yes to delete');
    expect(listKnowledge(options()).some((r) => r.id === fact.id)).toBe(true);
    log.mockClear();
    await reviewCommand.parseAsync(['node', 'review', 'list', '--json']);
    expect(JSON.parse(output())).toContainEqual(expect.objectContaining({ id: fact.id }));
    log.mockClear();
    await taskCommand.parseAsync(['node', 'task', 'list', '--json']);
    expect(JSON.parse(output())).toContainEqual(expect.objectContaining({ taskId: 'qa-task' }));
    await createBackup({ home: f.registry.home, indexes: false });
    log.mockClear();
    await backupCommand.parseAsync(['node', 'backup', 'list']);
    expect(output()).toContain('DATABASES');
    expect(output()).not.toContain('"manifest"');
    log.mockClear();
    await backupCommand.parseAsync(['node', 'backup', 'list', '--json']);
    expect(JSON.parse(output())[0].manifest).toBeDefined();
  } finally {
    log.mockRestore();
    process.chdir(cwd);
  }
});

it('includes historical stale user facts, preserves decisions after evidence edits, and bounds compact links', async () => {
  const source = f.sources[0];
  const historical = remember('Quasar historical decision', { status: 'stale' });
  expect(historical.status).toBe('stale');
  const decision = remember('Quasar current decision', {
    evidenceRefs: [anchor(0, 'src/client.ts')],
    expectedGenerations: { [source.repoId]: source.generation }
  });
  const server = new McpServer({ name: 'qa-b', version: 'test' });
  const client = new Client({ name: 'qa-b-client', version: 'test' });
  registerWorkspaceTools(server, f.runtime, { cwd: source.rootPath, activeRepoId: source.repoId });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  const call = async (extra = {}) => {
    const reply = await client.callTool({
      name: 'get_context',
      arguments: {
        prompt: 'Quasar decision consumer',
        group: f.group.id,
        layers: ['repo'],
        tier: 'full',
        ...extra
      }
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return reply.structuredContent as {
      chunks: { ref: string; status?: string }[];
      knowledgeLinks: Record<string, unknown>[];
      knowledgeHealth?: string;
    };
  };
  try {
    const normal = await call();
    expect(normal.chunks.some((c) => c.ref.endsWith(historical.id))).toBe(false);
    expect(normal.knowledgeHealth).toContain('get_context include_stale:true');
    expect(normal.knowledgeHealth).not.toContain('ctx_links');
    expect((await call({ include_stale: true })).chunks).toContainEqual(
      expect.objectContaining({ ref: expect.stringContaining(historical.id), status: 'stale' })
    );
    for (let i = 0; i < 8; i++)
      graph.link(
        {
          source: anchor(1, 'src/worker.ts'),
          target: anchor(0, 'src/client.ts'),
          type: 'calls_api',
          namespace: `qa-${i}`,
          rationale: `Quasar consumer ${i}`,
          expectedGenerations: Object.fromEntries(f.sources.map((s) => [s.repoId, s.generation]))
        },
        f.sources.map((s) => s.repoId)
      );
    const compact = await call();
    expect(compact.knowledgeLinks).toHaveLength(5);
    expect(compact.knowledgeLinks[0]).not.toHaveProperty('evidence');
    const verbose = await call({ verbose: true });
    expect(
      verbose.knowledgeLinks.filter((link) => String(link.namespace).startsWith('qa-'))
    ).toHaveLength(8);
    expect(verbose.knowledgeLinks[0]).toHaveProperty('evidence');
    expect(JSON.stringify(compact.knowledgeLinks).length).toBeLessThan(
      JSON.stringify(verbose.knowledgeLinks).length / 2
    );
    const file = path.join(source.rootPath, 'src/client.ts');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('createOrder', 'createOrderV2'));
    graph.invalidateFile(source.repoId, file);
    const found = graph.searchFacts('Quasar current', { viewIds: [source.repoId] });
    expect(found.find((r) => r.id === decision.id)).toMatchObject({
      status: 'verified',
      staleReason: expect.stringContaining('needs review:')
    });
    const report = await verifyKnowledge({
      scope: { home: f.registry.home, viewIds: [source.repoId] }
    });
    expect(report.items.find((r) => r.id === decision.id)?.status).toBe('verified');
    expect((await call()).knowledgeHealth).toContain('need review');
    fs.writeFileSync(file, original);
  } finally {
    await client.close();
    await server.close();
  }
});
