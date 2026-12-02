import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { entityRef } from '../../src/core/workspace/identity.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';

it('diagnoses, verifies, confirms changed knowledge and manages backups over compiled MCP', async () => {
  const fixture = await createFixtureGroup();
  const [source, other] = fixture.sources;
  const home = fixture.registry.home;
  const cli = path.resolve('dist/bin/contextos.js');
  const env = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    CONTEXTOS_SKIP_SETUP: '1',
    CONTEXTOS_EMBEDDINGS: '0',
    CONTEXTOS_AUTO_PATCH: '0',
    CONTEXTOS_MAINTENANCE_READONLY: '0',
    CONTEXTOS_VERIFY_INTERVAL_MS: '0'
  };
  const graph = new GraphStore({
    home,
    resolve: (id) => {
      const resolved = fixture.registry.resolve(id);
      return { source: resolved, db: fixture.runtime.get(resolved).db.getInstance() };
    }
  });
  const store = new Database(path.join(home, 'graph.db'));
  const getRow = (id: string) =>
    store.prepare('SELECT status, stale_reason FROM verified_facts WHERE id=?').get(id);
  const client = new Client({ name: 'maintenance-track-b', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'serve', '--workspace', 'foundation-130', '--repo', source.repoId],
    cwd: source.rootPath,
    env: env as Record<string, string>,
    stderr: 'pipe'
  });
  const call = async (action: string, params: Record<string, unknown> = {}) => {
    const result = await client.callTool({
      name: 'ctx_maintain',
      arguments: { action, repo: source.repoId, ...params }
    });
    return {
      isError: result.isError,
      structuredContent: result.structuredContent as Record<string, unknown> | undefined
    };
  };
  // Verification correctly defers while a view is changing, so wait for the view to be
  // quiet after touching evidence files instead of racing the daemon on slower machines.
  const quiet = async (milliseconds: number) => {
    const deadline = Date.now() + 60_000;
    let last = -1;
    let since = Date.now();
    while (Date.now() < deadline) {
      const view = fixture.registry.resolve(source.repoId);
      if (view.state !== 'ready' || view.generation !== last) {
        last = view.generation;
        since = Date.now();
      } else if (Date.now() - since >= milliseconds) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('View did not become quiet');
  };
  try {
    const selectedIndex = fixture.runtime.get(source).db;
    const chunk = selectedIndex
      .getInstance()
      .prepare("SELECT id FROM chunks WHERE source_file LIKE '%client.ts' ORDER BY id LIMIT 1")
      .get() as { id: string };
    const remember = (content: string, provenance: 'user' | 'code', selected = source) =>
      graph.remember(
        {
          content,
          provenance,
          scope: 'view',
          scopeId: selected.repoId,
          viewIds: [selected.repoId],
          evidenceRefs: selected === source ? [entityRef(source.repoId, 'chunk', chunk.id)] : [],
          expectedGenerations: { [selected.repoId]: selected.generation }
        },
        [selected.repoId]
      );
    const fact = remember('The selected client uses shared imports', 'code');
    const user = remember('Keep the user decision with broken evidence', 'user');
    const excluded = remember('A user decision outside the selected view', 'user', other);
    new KnowledgeStore(selectedIndex).learnFact('Legacy fact without evidence', 'general');
    await client.connect(transport);
    fs.unlinkSync(fact.evidence[0].file);
    // The daemon starts watchers on a 5 second refresh; a starting watcher reconciles the
    // index with the files on disk. Wait past that window so no reindex lands mid-test.
    await quiet(7000);

    const reading = await call('verify', { args: { limit: 1 } });
    expect(reading.isError).not.toBe(true);
    expect(reading.structuredContent).toMatchObject({
      knowledgeScope: { viewIds: [source.repoId] },
      evidenceOutcomes: { checked: 3, valid: 0, stale: 1, needsReview: 1, unverifiable: 1 },
      storedKnowledge: { total: 3, byStatus: { stale: 0 } },
      items: [{ id: fact.id, storedStatus: 'verified', status: 'stale' }],
      omittedItems: 2
    });
    const status = (await call('status')).structuredContent;
    expect(status?.knowledgeScope).toEqual(reading.structuredContent?.knowledgeScope);
    expect(status?.evidenceOutcomes).toEqual(reading.structuredContent?.evidenceOutcomes);
    expect(status?.storedKnowledge).toEqual(reading.structuredContent?.storedKnowledge);
    expect(getRow(fact.id)).toMatchObject({ status: 'verified', stale_reason: null });

    const args = { author: 'fixture-agent', task_id: 'fixture-task', model: 'fixture-model' };
    const preview = (await call('verify_apply', { args })).structuredContent!;
    expect(preview).toMatchObject({
      preview: true,
      dryRun: true,
      affectedCount: 2,
      changes: { markStale: 1, flagNeedsReview: 1 }
    });
    expect(preview.confirmToken).toEqual(expect.any(String));
    // Same ID and outcome with a changed claim still invalidates the confirmation.
    store
      .prepare("UPDATE verified_facts SET payload=json_set(payload,'$.content',?) WHERE id=?")
      .run('An edited claim with the same evidence', fact.id);
    const refused = await call('verify_apply', { args, confirm_token: preview.confirmToken });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      error: 'state_changed',
      preview: true,
      confirmToken: expect.any(String)
    });
    expect(getRow(fact.id)).toMatchObject({ status: 'verified' });
    expect(getRow(user.id)).toMatchObject({ status: 'verified', stale_reason: null });

    const confirm = refused.structuredContent?.confirmToken;
    const applied = await call('verify_apply', { args, confirm_token: confirm });
    expect(applied.isError).not.toBe(true);
    expect(applied.structuredContent).toMatchObject({
      dryRun: false,
      affectedCount: 2,
      items: expect.arrayContaining([expect.objectContaining({ id: fact.id, applied: true })])
    });
    expect(getRow(fact.id)).toMatchObject({ status: 'stale', stale_reason: 'file deleted' });
    expect(getRow(user.id)).toMatchObject({
      status: 'verified',
      stale_reason: 'needs review: file deleted'
    });
    expect(getRow(excluded.id)).toMatchObject({ status: 'verified', stale_reason: null });
    expect(
      (await call('verify_apply', { args, confirm_token: confirm })).structuredContent
    ).toMatchObject({ error: 'used' });

    const doctor = await call('doctor');
    expect(doctor.isError).not.toBe(true);
    expect(doctor.structuredContent).toMatchObject({
      diagnosticViewId: source.repoId,
      daemonSocketProbe: 'skipped',
      knowledgeScope: { viewIds: [source.repoId] },
      storedKnowledge: {
        total: 3,
        byStatus: { stale: 1 },
        needsReview: 1,
        lastSweepAt: expect.any(Number)
      },
      issues: expect.arrayContaining([
        expect.objectContaining({
          id: 'knowledge-freshness',
          status: 'warn',
          fixHint: expect.stringContaining('verify_apply')
        })
      ])
    });
    expect((await call('status')).structuredContent?.storedKnowledge).toEqual(
      doctor.structuredContent?.storedKnowledge
    );

    const outside = path.join(fixture.root, 'ignored-output');
    expect(
      await call('backup_create', { args: { ...args, indexes: false, out: outside } })
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: 'invalid_args',
        message: expect.stringContaining('agents cannot choose output locations')
      }
    });
    expect((await call('backup_list')).structuredContent).toMatchObject({ total: 0 });
    const created = await call('backup_create', { args: { ...args, indexes: false } });
    expect(created.isError).not.toBe(true);
    const backup = created.structuredContent as { id: string; path: string };
    expect(backup).toMatchObject({
      id: expect.any(String),
      sizeBytes: expect.any(Number),
      manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      databases: 2
    });
    expect(path.dirname(backup.path)).toBe(path.join(home, 'backups'));
    expect(fs.existsSync(outside)).toBe(false);
    expect((await call('backup_list')).structuredContent).toMatchObject({
      total: 1,
      backups: [{ id: backup.id, indexes: false }]
    });
    expect((await call('backup_verify')).structuredContent).toMatchObject({
      id: backup.id,
      ok: true,
      errors: []
    });
    const contentBefore = fs.readdirSync(backup.path).sort();
    expect(contentBefore).toEqual(['db-0.sqlite', 'db-1.sqlite', 'manifest.json']);
    expect(
      (await call('backup_restore_preview', { args: { id: backup.id } })).structuredContent
    ).toMatchObject({
      dryRun: true,
      command: `contextos backup restore ${backup.path}`,
      requiresDaemonStopped: true,
      destinations: expect.arrayContaining([
        { path: path.join(home, 'graph.db'), kind: 'knowledge', operation: 'replace' }
      ])
    });
    expect(fs.readdirSync(backup.path).sort()).toEqual(contentBefore);
    expect(fs.readdirSync(path.join(home, 'backups'))).toEqual([backup.id]);
    expect(getRow(fact.id)).toMatchObject({ status: 'stale' });
    expect((await call('backup_verify', { args: { id: '../graph.db' } })).isError).toBe(true);
    fs.appendFileSync(path.join(backup.path, 'db-0.sqlite'), 'changed');
    expect((await call('backup_verify')).structuredContent).toMatchObject({
      ok: false,
      errors: [expect.stringContaining('checksum mismatch')]
    });
    expect((await call('backup_restore_preview')).isError).toBe(true);

    const audit = fs
      .readFileSync(path.join(home, 'knowledge-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const action of ['verify_apply', 'backup_create']) {
      expect(
        audit.filter((entry) => entry.operation === 'maintenance' && entry.action === action)
      ).toEqual([
        expect.objectContaining({ author: args.author, taskId: args.task_id, model: args.model })
      ]);
    }
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    try {
      execFileSync(process.execPath, [cli, 'daemon', 'stop', '--workspace', 'foundation-130'], {
        cwd: source.rootPath,
        env,
        timeout: 30_000,
        stdio: 'ignore'
      });
    } catch {
      // A failed startup leaves no daemon to stop.
    }
    store.close();
    graph.close();
    await fixture.cleanup();
  }
}, 90_000);
