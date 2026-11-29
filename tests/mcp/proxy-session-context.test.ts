import path from 'node:path';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { WorkspaceDaemon } from '../../src/core/workspace/daemon.js';
import { listKnowledge, deleteByTask } from '../../src/core/knowledge/review.js';
import {
  knowledgeColumns,
  knowledgeIsVisible,
  resolveMcpKnowledgeWriteContext
} from '../../src/core/knowledge/write-context.js';
import {
  captureSessionEnvironment,
  withSessionEnvironment
} from '../../src/core/knowledge/session-context.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { entityRef } from '../../src/core/workspace/identity.js';

it('isolates async session visibility and never lends ambient metadata to core writers', async () => {
  vi.stubEnv('CONTEXTOS_TASK_ID', 'daemon');
  vi.stubEnv('CONTEXTOS_AUTHOR', 'daemon-author');
  try {
    expect(resolveMcpKnowledgeWriteContext({}).taskId).toBe('daemon');
    expect(knowledgeColumns({})).toMatchObject({ task_id: null, author: null });
    await Promise.all(
      ['a', 'b'].map((task) =>
        withSessionEnvironment({ CONTEXTOS_TASK_ID: task }, async () => {
          await new Promise((resolve) => setImmediate(resolve));
          expect(resolveMcpKnowledgeWriteContext({})).toMatchObject({
            taskId: task,
            author: 'mcp-client'
          });
          expect(knowledgeIsVisible({ namespace: `task:${task}` })).toBe(true);
          expect(knowledgeIsVisible({ namespace: 'task:daemon' })).toBe(false);
          expect(knowledgeColumns({ author: 'contextos:infra-import' })).toMatchObject({
            task_id: null,
            author: 'contextos:infra-import'
          });
        })
      )
    );
    expect(captureSessionEnvironment({ CONTEXTOS_ALLOW_AGENT_REVIEW: '1' })).not.toHaveProperty(
      'CONTEXTOS_ALLOW_AGENT_REVIEW'
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it('forwards real proxy clients and per-connection context without rebuilding unchanged views', async () => {
  const f = await createFixtureGroup();
  const source = f.sources[0];
  const daemon = new WorkspaceDaemon('foundation-130');
  const clients: Client[] = [];
  const transports: StdioClientTransport[] = [];
  const scope = { sources: [source], repoIds: [source.repoId] };
  const options = { home: f.registry.home, scope };
  const connect = async (name: string, env: Record<string, string>) => {
    const client = new Client({ name, version: 'downstream-1' });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/bin/contextos.js'), 'serve', '--group', 'foundation-130'],
      cwd: source.rootPath,
      env: {
        HOME: f.home,
        PATH: process.env.PATH!,
        CONTEXTOS_EMBEDDINGS: '0',
        CONTEXTOS_SKIP_SETUP: '1',
        CONTEXTOS_REPO_ROOT: source.rootPath,
        ...env
      },
      stderr: 'pipe'
    });
    transports.push(transport);
    transport.stderr?.on('data', (data) => process.stderr.write(data));
    await client.connect(transport);
    const result = await client.callTool({ name: 'ctx_scope', arguments: {} });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return client;
  };
  try {
    vi.stubEnv('CONTEXTOS_TASK_ID', 'daemon-task');
    vi.stubEnv('CONTEXTOS_AUTHOR', 'daemon-author');
    vi.stubEnv('CONTEXTOS_MODEL', 'daemon-model');
    vi.stubEnv('CONTEXTOS_REVIEW_MODE', '1');
    vi.stubEnv('CONTEXTOS_ALLOW_AGENT_REVIEW', '0');
    // Oversized shell files are excluded by the same inventory policy as the indexer.
    fs.writeFileSync(
      path.join(source.rootPath, 'oversized.sh'),
      '# shell comment\n'.repeat(20_000)
    );
    await daemon.start();
    const generation = f.registry.resolve(source.repoId).generation;
    const a = await connect('claude-code', {
      CONTEXTOS_TASK_ID: 'task-a',
      CONTEXTOS_AUTHOR: 'author-a',
      CONTEXTOS_MODEL: 'model-a',
      CONTEXTOS_REVIEW_MODE: '1',
      CONTEXTOS_ALLOW_AGENT_REVIEW: '1'
    });
    await daemon.runtime.refreshWatchers(['foundation-130'], [source.repoId]);
    expect(f.registry.resolve(source.repoId)).toMatchObject({ generation, state: 'ready' });
    const b = await connect('codex', {});
    await daemon.runtime.refreshWatchers(['foundation-130'], [source.repoId]);
    expect(f.registry.resolve(source.repoId)).toMatchObject({ generation, state: 'ready' });
    const row = f.runtime
      .get(source)
      .db.getInstance()
      .prepare(
        "SELECT id FROM chunks WHERE source_file=? AND section_title='File Structure' ORDER BY id LIMIT 1"
      )
      .get(path.join(source.rootPath, 'src/server.ts')) as { id: string };
    const evidence = entityRef(source.repoId, 'chunk', row.id);
    const save = (client: Client, content: string) =>
      client.callTool({
        name: 'ctx_remember',
        arguments: {
          content,
          provenance: 'code',
          evidence: [evidence],
          expected_generations: { [source.repoId]: generation }
        }
      });
    const results = await Promise.all([
      save(a, 'session A code fact'),
      save(b, 'session B code fact')
    ]);
    for (const result of results) expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(listKnowledge(options)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: 'session A code fact',
          taskId: 'task-a',
          author: 'author-a',
          model: 'model-a',
          status: 'proposed'
        }),
        expect.objectContaining({
          content: 'session B code fact',
          taskId: undefined,
          author: 'codex',
          model: undefined,
          status: 'verified'
        })
      ])
    );
    const denied = await a.callTool({
      name: 'ctx_review',
      arguments: { action: 'accept', task_id: 'task-a' }
    });
    expect(denied.isError).toBe(true);
    // A client with no author override uses its downstream initialize identity.
    const c = await connect('claude-code', {});
    expect((await save(c, 'default downstream author')).isError).not.toBe(true);
    expect(listKnowledge(options)).toContainEqual(
      expect.objectContaining({ content: 'default downstream author', author: 'claude-code' })
    );
    const decision = await a.callTool({
      name: 'ctx_remember',
      arguments: { content: 'keep user decision', provenance: 'user' }
    });
    expect(decision.isError).not.toBe(true);
    const preview = deleteByTask('task-a', { ...options, dryRun: true });
    expect(preview.count).toBe(1);
    expect(preview.skipped).toEqual([
      expect.objectContaining({ content: 'keep user decision', reason: 'skipped (user decisions)' })
    ]);
    deleteByTask('task-a', options);
    expect(listKnowledge(options)).toContainEqual(
      expect.objectContaining({ content: 'keep user decision' })
    );
    expect(deleteByTask('task-a', { ...options, includeUser: true }).count).toBe(1);
    // System graph and legacy writers stay independent of the daemon's ambient task.
    const graph = new GraphStore({
      home: f.registry.home,
      resolve: () => ({
        source: f.registry.resolve(source.repoId),
        db: f.runtime.get(source).db.getInstance()
      })
    });
    try {
      const fact = graph.remember(
        {
          content: 'system fact',
          scope: 'view',
          scopeId: source.repoId,
          viewIds: [source.repoId],
          provenance: 'code',
          author: 'contextos:infra-import',
          evidenceRefs: [evidence],
          expectedGenerations: { [source.repoId]: generation }
        },
        [source.repoId]
      );
      expect(fact.taskId).toBeUndefined();
      const store = new KnowledgeStore(f.runtime.get(source).db);
      store.learnFact('indexer fact');
      expect(store.getAllFacts()).toContainEqual(
        expect.objectContaining({ fact: 'indexer fact', task_id: null, author: null })
      );
      expect(deleteByTask('daemon-task', { ...options, dryRun: true }).count).toBe(0);
    } finally {
      graph.close();
    }
    // Recreating a watcher also detects edits made while the previous owner was offline.
    await daemon.stop();
    await f.runtime.close();
    fs.appendFileSync(
      path.join(source.rootPath, 'src/server.ts'),
      '\nexport const offlineEdit = 1;\n'
    );
    const { WorkspaceRuntime } = await import('../../src/core/workspace/runtime.js');
    const restarted = new WorkspaceRuntime(f.registry);
    try {
      await restarted.get(f.registry.resolve(source.repoId)).watch();
      expect(f.registry.resolve(source.repoId).generation).toBeGreaterThan(generation);
    } finally {
      await restarted.close();
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await Promise.all(transports.map((transport) => transport.close()));
    await daemon.stop();
    vi.unstubAllEnvs();
    await f.cleanup();
  }
}, 60000);
