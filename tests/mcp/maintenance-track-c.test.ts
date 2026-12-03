import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { INFRA_AUTHOR } from '../../src/core/infra/index.js';
import { GraphStore, type VerifiedFact } from '../../src/core/knowledge/graph-store.js';
import { importKnowledgeFacts } from '../../src/core/knowledge/transfer.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { entityRef } from '../../src/core/workspace/identity.js';

it('imports, lists and exports scoped knowledge through the compiled MCP daemon', async () => {
  const fixture = await createFixtureGroup();
  const [source, sibling] = fixture.sources;
  const cli = path.resolve('dist/bin/contextos.js');
  const registryMarker = path.join(fixture.root, 'registry-requests');
  const preload = path.join(fixture.root, 'mock-fetch.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
     globalThis.fetch = async (url) => {
       fs.appendFileSync(${JSON.stringify(registryMarker)}, String(url) + '\\n');
       return Response.json({ version: '99.1.0' });
     };`
  );
  const env = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    CONTEXTOS_SKIP_SETUP: '1',
    CONTEXTOS_AUTO_PATCH_REEXEC: '1',
    CONTEXTOS_EMBEDDINGS: '0',
    CONTEXTOS_MAINTENANCE_READONLY: '0',
    CONTEXTOS_AUTHOR: 'maintenance-runner',
    CONTEXTOS_MODEL: 'fixture-model',
    CONTEXTOS_TASK_ID: 'maintenance-task',
    NODE_OPTIONS: `--import=${preload}`
  };
  const client = new Client({ name: 'maintenance-track-c', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'serve', '--group', fixture.group.name, '--repo', source.repoId],
    cwd: source.rootPath,
    env,
    stderr: 'pipe'
  });
  const resolve = (id: string) => {
    const selected = fixture.registry.resolve(id);
    return { source: selected, db: fixture.runtime.get(selected).db.getInstance() };
  };
  const graph = new GraphStore({ home: fixture.registry.home, resolve });

  const call = async (
    action: string,
    args = {},
    verbose = false,
    selectors: { repo: string | string[] } = { repo: source.repoId }
  ) => {
    const reply = await client.callTool({
      name: 'ctx_maintain',
      arguments: { ...selectors, action, args, verbose }
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return reply.structuredContent as Record<string, unknown>;
  };

  try {
    const secret = randomUUID();
    const compose = path.join(source.rootPath, 'docker-compose.yml');
    fs.appendFileSync(compose, `    environment:\n      QUEUE_PASSWORD: ${secret}\n`);
    await fixture.runtime.get(source).index(true);

    const projectFact = graph.remember(
      {
        scope: 'project',
        scopeId: source.projectId,
        viewIds: [source.repoId],
        content: 'Inventory uses a project migration window',
        provenance: 'user'
      },
      [source.repoId]
    );
    const groupFact = graph.remember(
      {
        scope: 'group',
        scopeId: fixture.group.id,
        viewIds: [sibling.repoId],
        content: 'Inventory uses a group rollout calendar',
        provenance: 'user'
      },
      [sibling.repoId],
      { groupId: fixture.group.id }
    );
    const otherGroup = fixture.registry.ensureGroup('other-group');
    const privateFact = graph.remember(
      {
        scope: 'group',
        scopeId: otherGroup.id,
        viewIds: [source.repoId],
        content: 'Inventory decision belonging to another group',
        provenance: 'user'
      },
      [source.repoId],
      { groupId: otherGroup.id }
    );
    const legacy = new KnowledgeStore(fixture.runtime.get(source).db);
    const legacyId = legacy.learnFact('Inventory retention', 'general');
    const hiddenLegacyId = legacy.learnFact('Separate task memory', 'general', {
      taskId: 'other-task',
      namespace: 'task:other-task'
    });
    const storedSource = fixture.registry.resolve(source.repoId);
    const evidence = resolve(source.repoId)
      .db.prepare("SELECT id FROM chunks WHERE language='typescript' ORDER BY id LIMIT 1")
      .get() as { id: string };
    const codeFact = graph.remember(
      {
        content: 'Independent code knowledge',
        provenance: 'code',
        scope: 'view',
        scopeId: source.repoId,
        viewIds: [source.repoId],
        evidenceRefs: [entityRef(source.repoId, 'chunk', evidence.id)],
        expectedGenerations: { [source.repoId]: storedSource.generation },
        author: 'code-review',
        verifiedAt: 1
      },
      [source.repoId]
    );

    await client.connect(transport);
    expect(
      await client.callTool({
        name: 'ctx_maintain',
        arguments: { repo: source.repoId, action: 'update_check', args: { check_registry: 'true' } }
      })
    ).toMatchObject({ isError: true, structuredContent: { error: 'invalid_args' } });
    expect(await call('update_check')).toMatchObject({
      installedVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      daemonActive: true,
      clientsActive: true,
      globalNpm: false,
      installKind: 'source-checkout',
      command: 'contextos update',
      registryStatus: 'not_checked'
    });
    expect(fs.existsSync(registryMarker)).toBe(false);
    expect(await call('update_check', { check_registry: true })).toMatchObject({
      latestVersion: '99.1.0',
      registryStatus: 'update_available',
      command: 'contextos update'
    });
    expect(fs.readFileSync(registryMarker, 'utf8').trim().split('\n')).toEqual([
      'https://registry.npmjs.org/@siddharthakatiyar%2Fcontextos/latest'
    ]);

    const imported = await call('infra_import', {}, true);
    const listed = await call('infra_list', {}, true);
    const repeated = await call('infra_import');
    const listedAgain = await call('infra_list', {}, true);
    expect(imported).toMatchObject({
      views: [{ viewId: source.repoId, facts: 4, links: 3 }]
    });
    expect(repeated).toMatchObject({ views: imported.views });
    type InventoryRecord = {
      id: string;
      taskId?: string;
      author: string;
      payload: { provenance: unknown };
    };
    const records = listed.records as InventoryRecord[];
    expect(records.length).toBe(7);
    expect((listedAgain.records as InventoryRecord[]).map((record) => record.id).sort()).toEqual(
      records.map((record) => record.id).sort()
    );
    for (const record of records) {
      expect(record.author).toBe(INFRA_AUTHOR);
      expect(record.taskId).toBeUndefined();
      expect(['code', { kind: 'code' }]).toContainEqual(record.payload.provenance);
    }
    expect(JSON.stringify({ imported, listed, repeated, listedAgain })).not.toContain(secret);
    expect(await call('infra_list', { limit: 1 })).toMatchObject({ total: 7, nextOffset: 1 });
    expect(await call('infra_list', {}, false, { repo: sibling.repoId })).toMatchObject({
      total: 0
    });
    expect(
      graph.exportKnowledge([source.repoId]).facts.find((fact) => fact.id === codeFact.id)
    ).toMatchObject({ verifiedAt: 1 });

    const outside = path.join(fixture.root, 'arbitrary.json');
    expect(
      await client.callTool({
        name: 'ctx_maintain',
        arguments: { repo: source.repoId, action: 'export_knowledge', args: { out: outside } }
      })
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: 'invalid_args',
        message: expect.stringContaining('agents cannot choose output locations')
      }
    });
    expect(fs.existsSync(path.join(fixture.registry.home, 'exports'))).toBe(false);
    const exported = await call('export_knowledge');
    const artifact = exported.path as string;
    expect(path.dirname(artifact)).toBe(path.join(fixture.registry.home, 'exports'));
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.statSync(artifact).mode & 0o777).toBe(0o600);
    expect((await call('export_knowledge')).path).toBe(artifact);
    expect(exported.counts).toEqual({ facts: 7, links: 3, legacyFacts: 1 });
    const text = fs.readFileSync(artifact, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(privateFact.id);
    expect(text).not.toContain(hiddenLegacyId);
    const archive = JSON.parse(text);
    expect(archive.data.knowledge_facts).toMatchObject([{ id: legacyId }]);

    const restored = new GraphStore({ home: path.join(fixture.root, 'restore'), resolve });
    try {
      const scope = { groupId: fixture.group.id, projectIds: [source.projectId] };
      restored.importKnowledge(archive.data.knowledge, [source.repoId], scope);
      const { facts, links } = restored.exportKnowledge([source.repoId], true, scope);
      const decisions = (fact: VerifiedFact) => ({
        id: fact.id,
        scope: fact.scope,
        scopeId: fact.scopeId,
        provenance: fact.provenance,
        content: fact.content,
        viewIds: fact.viewIds
      });
      expect(facts.map(decisions)).toEqual(
        expect.arrayContaining([
          decisions(projectFact),
          decisions({ ...groupFact, viewIds: [source.repoId] })
        ])
      );
      expect(links).toHaveLength(3);
      const db = resolve(source.repoId).db;
      db.transaction(() => {
        db.prepare('DELETE FROM knowledge_facts WHERE id=?').run(legacyId);
        importKnowledgeFacts(db, archive.data.knowledge_facts);
        expect(legacy.getAllFacts()).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: legacyId })])
        );
      })();
    } finally {
      restored.close();
    }
    const groupExport = await call('export_knowledge', {}, true, {
      repo: [source.repoId, sibling.repoId]
    });
    const groupArchive = JSON.parse(fs.readFileSync(groupExport.path as string, 'utf8'));
    expect(groupArchive.data.knowledge.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: groupFact.id, viewIds: [sibling.repoId] })
      ])
    );
    expect(Object.keys(groupArchive.data.knowledge_facts_by_view).sort()).toEqual(
      [source.repoId, sibling.repoId].sort()
    );

    const longFact = 'Ledgerchronicle uses a fixed posting interval. '.repeat(200).trim();
    graph.remember(
      {
        content: longFact,
        scope: 'view',
        scopeId: source.repoId,
        viewIds: [source.repoId],
        provenance: 'user'
      },
      [source.repoId]
    );
    const retrieved = await client.callTool({
      name: 'get_context',
      arguments: {
        repo: source.repoId,
        prompt: 'Ledgerchronicle',
        layers: ['repo'],
        tier: 'full',
        max_tokens: 1200
      }
    });
    const chunks = (retrieved.structuredContent as { chunks: { text?: string }[] }).chunks;
    const excerpt = chunks.find((chunk) => chunk.text?.startsWith('Ledgerchronicle'))?.text;
    expect(excerpt).toMatch(/…$/);
    expect(JSON.stringify(retrieved.content)).toContain(excerpt);
    expect(chunks.some((chunk) => chunk.text?.trim() === '')).toBe(false);

    const exports = path.dirname(artifact);
    fs.renameSync(exports, exports + '.saved');
    fs.symlinkSync(fixture.root, exports, 'dir');
    const escaped = await client.callTool({
      name: 'ctx_maintain',
      arguments: { action: 'export_knowledge', repo: source.repoId }
    });
    expect(escaped.isError).toBe(true);
    expect(escaped.structuredContent).toMatchObject({
      message: expect.stringContaining('symlink component')
    });

    const audit = fs
      .readFileSync(path.join(fixture.registry.home, 'knowledge-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const action of ['infra_import', 'export_knowledge']) {
      expect(audit).toContainEqual(
        expect.objectContaining({
          operation: 'maintenance',
          action,
          author: 'maintenance-runner',
          taskId: 'maintenance-task',
          model: 'fixture-model'
        })
      );
    }
    expect(JSON.stringify(audit)).not.toContain(secret);
  } finally {
    await client.close();
    await transport.close().catch(() => {});
    try {
      execFileSync(process.execPath, [cli, 'daemon', 'stop', '--group', fixture.group.name], {
        cwd: source.rootPath,
        env,
        timeout: 15_000,
        stdio: 'ignore'
      });
    } finally {
      graph.close();
      await fixture.cleanup();
    }
  }
}, 60_000);
