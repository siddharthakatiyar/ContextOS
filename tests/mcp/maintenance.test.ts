import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ConfirmationTokenService,
  digestRecordIds,
  MAINTENANCE_TOKEN_TTL_MS
} from '../../src/core/maintenance/token.js';
import { maintenanceMutationPolicy } from '../../src/core/maintenance/policy.js';
import { workspaceToolCatalog } from '../../src/mcp/tool-catalog.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { KnowledgeStore } from '../../src/core/memory/knowledge-store.js';
import { listKnowledge } from '../../src/core/knowledge/review.js';

afterEach(() => vi.unstubAllEnvs());

describe('maintenance confirmation tokens', () => {
  const service = () => new ConfirmationTokenService(Buffer.alloc(32, 7));
  const expected = {
    action: 'task_rollback',
    args: { args: { task_id: 'task-a' }, verbose: false },
    scope: 'scope-a',
    digest: digestRecordIds(['record-a', 'record-b'])
  };

  it('expires after ten minutes', () => {
    const tokens = service();
    const token = tokens.issue(expected, 10_000);
    expect(tokens.consume(token, expected, 10_000 + MAINTENANCE_TOKEN_TTL_MS)).toEqual({
      ok: false,
      reason: 'expired'
    });
  });

  it('is single use and rejects tampered arguments, changed state and wrong actions', () => {
    const tokens = service();
    const token = tokens.issue(expected, 10_000);
    expect(
      tokens.consume(
        token,
        { ...expected, args: { args: { task_id: 'other' }, verbose: false } },
        10_001
      )
    ).toEqual({ ok: false, reason: 'args_mismatch' });
    expect(tokens.consume(token, { ...expected, action: 'verify_apply' }, 10_001)).toEqual({
      ok: false,
      reason: 'wrong_action'
    });
    expect(
      tokens.consume(token, { ...expected, digest: digestRecordIds(['record-a']) }, 10_001)
    ).toEqual({
      ok: false,
      reason: 'state_changed'
    });
    expect(tokens.consume(token, expected, 10_001).ok).toBe(true);
    expect(tokens.consume(token, expected, 10_002)).toEqual({ ok: false, reason: 'used' });
  });

  it('rejects a modified HMAC payload', () => {
    const tokens = service();
    const token = tokens.issue(expected);
    const [payload, signature] = token.split('.');
    const changed = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}.${signature}`;
    expect(tokens.consume(changed, expected)).toEqual({ ok: false, reason: 'invalid_token' });
  });
});

it('makes config and daemon environment policy read-only', () => {
  expect(maintenanceMutationPolicy({})).toEqual({ allowed: true });
  expect(maintenanceMutationPolicy({ maintenance: { allowAgentMutations: false } })).toEqual({
    allowed: false,
    reason: 'config_readonly'
  });
  vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '1');
  expect(maintenanceMutationPolicy({ maintenance: { allowAgentMutations: true } })).toEqual({
    allowed: false,
    reason: 'environment_readonly'
  });
});

it('lists all maintenance actions in the generated tool catalog', async () => {
  const catalog = await workspaceToolCatalog();
  const tool = catalog.tools.find((entry) => entry.name === 'ctx_maintain');
  expect(tool).toBeDefined();
  expect(tool?.inputSchema.properties?.action).toMatchObject({
    enum: [
      'help',
      'status',
      'task_list',
      'task_rollback',
      'task_promote',
      'verify',
      'verify_apply',
      'doctor',
      'backup_create',
      'backup_list',
      'backup_verify',
      'backup_restore_preview',
      'infra_list',
      'infra_import',
      'export_knowledge',
      'update_check',
      'group_assign'
    ]
  });
});

it('validates documented arguments and rejects unknown and destination keys for every action', async () => {
  const fixture = await createFixtureGroup();
  const server = new McpServer({ name: 'maintenance-args', version: '1' });
  const client = new Client({ name: 'maintenance-test', version: '1' });
  const source = fixture.sources[0];
  vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
  try {
    registerWorkspaceTools(server, fixture.runtime, {
      cwd: source.rootPath,
      workspace: fixture.group.name
    });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const actions = {
      help: {},
      status: {},
      task_list: { limit: 1, offset: 0 },
      task_rollback: { task_id: 'test-task' },
      verify: { limit: 1 },
      verify_apply: { limit: 1 },
      doctor: { client: 'codex', noninteractive: true },
      backup_create: { indexes: false },
      backup_list: { limit: 1 },
      backup_verify: { id: 'latest', limit: 1 },
      backup_restore_preview: { id: 'latest', limit: 1 },
      infra_list: { limit: 1, offset: 0 },
      infra_import: {},
      export_knowledge: {},
      update_check: { check_registry: false },
      group_assign: { group: 'args-test-group', add: ['service-b'] }
    };
    const call = (action: string, args: Record<string, unknown>, extra = {}) =>
      client.callTool({
        name: 'ctx_maintain',
        arguments: { action, repo: source.repoId, verbose: true, args, ...extra }
      });
    for (const [action, specificArgs] of Object.entries(actions)) {
      const args = {
        author: 'test-author',
        task_id: 'test-task',
        model: 'test-model',
        ...specificArgs
      };
      expect(await call(action, { ...args, typo: true }), action).toMatchObject({
        isError: true,
        structuredContent: { error: 'invalid_args', message: expect.stringContaining('typo') }
      });
      for (const key of ['out', 'path', 'file', 'dir', 'output', 'destination']) {
        expect(await call(action, { ...args, [key]: '../outside' }), action).toMatchObject({
          isError: true,
          structuredContent: {
            error: 'invalid_args',
            message: expect.stringContaining('agents cannot choose output locations')
          }
        });
      }
      const result = await call(action, args);
      expect(result.isError, `${action} ${JSON.stringify(result.structuredContent)}`).not.toBe(
        true
      );
    }
    expect(await call('export_knowledge', {}, { outputPath: '../outside' })).toMatchObject({
      isError: true,
      structuredContent: {
        error: 'invalid_args',
        message: expect.stringContaining('agents cannot choose output locations')
      }
    });
    expect(await call('task_rollback', { task_id: 'test-task', include_user: true })).toMatchObject(
      {
        isError: true,
        structuredContent: { error: 'invalid_args' }
      }
    );
  } finally {
    await client.close();
    await server.close();
    await fixture.cleanup();
  }
});

it('confirms task rollback through the compiled MCP server and preserves user decisions', async () => {
  const fixture = await createFixtureGroup();
  const source = fixture.sources[0];
  const stateHome = fixture.registry.home;
  const taskId = 'compiled-maintenance-rollback';
  const cli = path.resolve('dist/bin/contextos.js');
  const env = {
    ...process.env,
    HOME: fixture.home,
    USERPROFILE: fixture.home,
    CONTEXTOS_SKIP_SETUP: '1',
    CONTEXTOS_EMBEDDINGS: '0',
    CONTEXTOS_AUTO_PATCH: '0',
    CONTEXTOS_MAINTENANCE_READONLY: '0'
  };
  const graph = new GraphStore({
    home: stateHome,
    resolve: (id) => {
      const resolved = fixture.registry.resolve(id);
      return { source: resolved, db: fixture.runtime.get(resolved).db.getInstance() };
    }
  });
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  try {
    const store = new KnowledgeStore(fixture.runtime.get(source).db);
    const agentRecordId = store.learnFact('Agent task record to remove', 'general', {
      taskId,
      author: 'test-agent',
      model: 'test-model'
    });
    const userRecord = graph.remember(
      {
        content: 'User decision to preserve during rollback',
        scope: 'view',
        scopeId: source.repoId,
        viewIds: [source.repoId],
        provenance: 'user',
        taskId,
        author: 'user',
        model: 'human'
      },
      [source.repoId]
    );
    const scopedRecords = listKnowledge({
      scope: {
        sources: [source],
        repoIds: [source.repoId],
        activeRepoId: source.repoId,
        workspaceId: fixture.group.id,
        groupId: fixture.group.id
      },
      home: stateHome,
      taskId
    });
    expect(scopedRecords.map((record) => record.id).sort()).toEqual(
      [agentRecordId, userRecord.id].sort()
    );

    client = new Client({ name: 'maintenance-test-agent', version: '1' });
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'serve', '--workspace', 'foundation-130', '--repo', source.repoId],
      cwd: source.rootPath,
      env: env as Record<string, string>,
      stderr: 'pipe'
    });
    await client.connect(transport);
    expect((await client.listTools()).tools.some((entry) => entry.name === 'ctx_maintain')).toBe(
      true
    );

    const selector = { repo: source.repoId };
    const helpReply = await client.callTool({
      name: 'ctx_maintain',
      arguments: { ...selector, action: 'help' }
    });
    expect(helpReply.structuredContent).toMatchObject({
      actions: expect.arrayContaining([
        expect.objectContaining({ action: 'task_rollback', kind: 'destructive' }),
        expect.objectContaining({ action: 'backup_create', kind: 'write' })
      ])
    });
    expect((helpReply.structuredContent as { actions: unknown[] }).actions).toHaveLength(17);

    const statusReply = await client.callTool({
      name: 'ctx_maintain',
      arguments: { ...selector, action: 'status' }
    });
    expect(statusReply.structuredContent).toMatchObject({
      staleCount: expect.any(Number),
      unverifiableCount: expect.any(Number),
      proposedAwaitingReviewCount: expect.any(Number),
      graph: 'ready',
      indexes: { ready: 1, selected: 1 },
      installedVersion: (JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string })
        .version,
      mutationsAllowed: true
    });
    expect(JSON.stringify(statusReply.structuredContent).length).toBeLessThan(1000);

    const tasksReply = await client.callTool({
      name: 'ctx_maintain',
      arguments: { ...selector, action: 'task_list', verbose: true }
    });
    expect(tasksReply.structuredContent).toMatchObject({
      tasks: [expect.objectContaining({ taskId, count: 2 })]
    });
    const previewReply = await client.callTool({
      name: 'ctx_maintain',
      arguments: {
        ...selector,
        action: 'task_rollback',
        args: { task_id: taskId, author: 'test-agent', model: 'test-model' }
      }
    });
    expect(previewReply.isError).not.toBe(true);
    const preview = previewReply.structuredContent as Record<string, unknown>;
    expect(preview).toMatchObject({
      preview: true,
      taskId,
      count: 1,
      skippedUserDecisions: 1
    });
    expect(typeof preview.confirmToken).toBe('string');
    expect(JSON.stringify(preview).length).toBeLessThan(2000);

    const result = await client.callTool({
      name: 'ctx_maintain',
      arguments: {
        ...selector,
        action: 'task_rollback',
        args: { task_id: taskId, author: 'test-agent', model: 'test-model' },
        confirm_token: preview.confirmToken
      }
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      taskId,
      count: 1,
      skippedUserDecisions: 1
    });

    const remaining = listKnowledge({
      scope: {
        sources: [source],
        repoIds: [source.repoId],
        activeRepoId: source.repoId,
        workspaceId: fixture.group.id,
        groupId: fixture.group.id
      },
      home: stateHome,
      taskId
    });
    expect(remaining.map((record) => record.id)).toEqual([userRecord.id]);
    expect(remaining.some((record) => record.id === agentRecordId)).toBe(false);

    const audit = fs
      .readFileSync(path.join(stateHome, 'knowledge-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit).toContainEqual(
      expect.objectContaining({
        operation: 'maintenance',
        action: 'task_rollback',
        author: 'test-agent',
        taskId,
        model: 'test-model'
      })
    );
    expect(audit).toContainEqual(
      expect.objectContaining({ operation: 'rollback', id: agentRecordId, reviewer: 'test-agent' })
    );
  } finally {
    await client?.close();
    await transport?.close().catch(() => {});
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
    graph.close();
    await fixture.cleanup();
  }
}, 90_000);
