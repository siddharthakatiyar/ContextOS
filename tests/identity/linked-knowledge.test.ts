import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { WorkspaceRuntime } from '../../src/core/workspace/runtime.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { ChunksRepo } from '../../src/core/storage/chunks-repo.js';
import { entityRef } from '../../src/core/workspace/identity.js';
import { verifyKnowledge } from '../../src/core/verify/index.js';
import { buildLinkScope, dedupeLinkedFacts } from '../../src/core/knowledge/link-scope.js';

const API = 'https://github.com/Acme/Api.git';
let temp: string;
let home: string;
let registry: WorkspaceRegistry;
let runtime: WorkspaceRuntime;
const servers: McpServer[] = [];
const clients: Client[] = [];

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function repository(name: string, remote?: string): string {
  const root = path.join(temp, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'policy.ts'),
    'export function retryPolicy() {\n  return "exponential backoff";\n}\nexport function auditPolicy() {\n  return "append only";\n}\n'
  );
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
  if (remote) git(root, 'remote', 'add', 'origin', remote);
  return root;
}
async function connect(cwd: string): Promise<Client> {
  const server = new McpServer({ name: 'linked-test', version: '1' });
  registerWorkspaceTools(server, runtime, { cwd, workspace: 'default' });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  servers.push(server);
  clients.push(client);
  return client;
}
const text = (result: unknown) => JSON.stringify(result);
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, text(result)).not.toBe(true);
  return result;
}
const context = async (client: Client, prompt: string, extra: Record<string, unknown> = {}) =>
  text(await call(client, 'get_context', { prompt, layers: ['repo'], ...extra }));
function rows(table: 'verified_facts' | 'verified_links') {
  const db = new Database(path.join(home, 'graph.db'), { readonly: true });
  try {
    return db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}
function cli(cwd: string, ...args: string[]): string {
  return execFileSync(process.execPath, [path.resolve('dist/bin/contextos.js'), ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: path.join(temp, 'home'),
      USERPROFILE: path.join(temp, 'home'),
      CONTEXTOS_SKIP_SETUP: '1',
      CONTEXTOS_EMBEDDINGS: '0'
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000
  });
}

let rootA: string;
let rootB: string;
let a: Client;
let b: Client;
const view = (root: string) => registry.resolve(root);
const chunkRef = (root: string, symbol: string) => {
  const source = view(root);
  const chunk = new ChunksRepo(runtime.get(source).db.getInstance()).findBySymbolName(symbol)[0];
  return {
    ref: entityRef(source.repoId, 'chunk', chunk.id),
    generation: source.generation,
    source
  };
};

beforeEach(async () => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-linked-')));
  home = path.join(temp, 'home', '.contextos');
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(temp, 'home'));
  vi.stubEnv('CONTEXTOS_EMBEDDINGS', '0');
  registry = new WorkspaceRegistry();
  runtime = new WorkspaceRuntime(registry);
  rootA = repository('one/api', API);
  rootB = repository('two/api', API);
  registry.register(rootA, { name: 'api' });
  registry.register(rootB, { name: 'api-2' });
  for (const root of [rootA, rootB]) await runtime.get(view(root)).index();
  registry.linkProjects('api', 'api-2');
  a = await connect(rootA);
  b = await connect(rootB);
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.close();
  await runtime.close();
  registry.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});

const DECISION = 'Retry policy decision: exponential backoff with jitter';
const FREE = 'Audit decision: write rollout notes before release';
async function saveEvidenceDecision(client: Client, root: string, content = DECISION) {
  const { ref, generation, source } = chunkRef(root, 'retryPolicy');
  return call(client, 'ctx_remember', {
    scope: 'project',
    provenance: 'user',
    content,
    evidence: [ref],
    expected_generations: { [source.repoId]: generation }
  });
}

describe('portable evidence across linked clones', () => {
  it('hides an evidence-bearing user fact in the clone that diverged, never mutating storage', async () => {
    await saveEvidenceDecision(a, rootA);
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    expect(await context(b, 'retry policy backoff jitter')).toContain(
      'exponential backoff with jitter'
    );
    expect(await context(b, 'audit rollout notes release')).toContain('write rollout notes');
    const before = rows('verified_facts');

    fs.writeFileSync(
      path.join(rootB, 'policy.ts'),
      'export function retryPolicy() {\n  return "linear backoff";\n}\nexport function auditPolicy() {\n  return "append only";\n}\n'
    );
    await runtime.get(view(rootB)).index(true);

    expect(await context(b, 'retry policy backoff jitter')).not.toContain('with jitter');
    expect(await context(b, 'retry policy backoff jitter', { include_stale: true })).toContain(
      'with jitter'
    );
    expect(await context(a, 'retry policy backoff jitter')).toContain('with jitter');
    expect(await context(b, 'audit rollout notes release')).toContain('write rollout notes');
    expect(await context(a, 'audit rollout notes release')).toContain('write rollout notes');

    // Cross-clone divergence is a read-time filter only.
    expect(rows('verified_facts')).toEqual(before);
    for (const scope of ['all', 'project:api', 'project:api-2']) await verifyKnowledge({ scope });
    const after = rows('verified_facts');
    expect(after.map((r) => [r.id, r.status])).toEqual(before.map((r) => [r.id, r.status]));
    const stored = after.find((r) => String(r.payload).includes('with jitter'))!;
    expect(stored.status).toBe('verified');
    expect(stored.stale_reason).toBeNull();
  }, 120_000);

  it('keeps code facts and verified links in their origin clone', async () => {
    const one = chunkRef(rootA, 'retryPolicy');
    const two = chunkRef(rootA, 'auditPolicy');
    await call(a, 'ctx_remember', {
      content: 'retryPolicy backoff implementation is exponential',
      evidence: [one.ref],
      expected_generations: { [one.source.repoId]: one.generation }
    });
    await call(a, 'ctx_link', {
      source: one.ref,
      target: two.ref,
      relationship: 'imports',
      rationale: 'Inspected both policy functions in the same module.',
      expected_generations: { [one.source.repoId]: one.generation }
    });
    expect(await context(a, 'retryPolicy backoff implementation exponential')).toContain(
      'implementation is exponential'
    );
    expect(await context(b, 'retryPolicy backoff implementation exponential')).not.toContain(
      'implementation is exponential'
    );
    const links = (await call(b, 'ctx_links', { project: 'api-2' })).structuredContent as {
      links: unknown[];
    };
    expect(links.links).toHaveLength(0);
    const own = (await call(a, 'ctx_links', { project: 'api' })).structuredContent as {
      links: unknown[];
    };
    expect(own.links).toHaveLength(1);
  }, 120_000);

  it('does not widen visibility for unlinked clones', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    registry.unlinkProject('api-2');
    expect(await context(b, 'audit rollout notes release')).not.toContain('write rollout notes');
    expect(await context(a, 'audit rollout notes release')).toContain('write rollout notes');
  }, 120_000);
});

describe('review, scope, deduplication and forget across the link group', () => {
  it('lists, summarizes, dedupes and forgets across clones', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    await saveEvidenceDecision(a, rootA);
    const list = async (client: Client, extra: Record<string, unknown> = {}) =>
      (
        (await call(client, 'ctx_review', { action: 'list', ...extra })).structuredContent as {
          records: { id: string; content?: string }[];
        }
      ).records;
    expect((await list(b)).map((r) => r.content).sort()).toEqual([DECISION, FREE].sort());

    // B independently saves the identical evidence-free decision: shown once, B's own record.
    await call(b, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    const bProject = registry.projectIdentity('api-2').projectId;
    const merged = await list(b);
    expect(merged.filter((r) => r.content === FREE)).toHaveLength(1);
    const ownCopy = rows('verified_facts').find(
      (r) => String(r.payload).includes(bProject) && String(r.payload).includes(FREE)
    )!;
    expect(merged.find((r) => r.content === FREE)!.id).toBe(ownCopy.id);
    expect(await context(b, 'audit rollout notes release')).toContain('write rollout notes');

    // ctx_scope reads the same linked knowledge.
    const summary = (await call(b, 'ctx_scope', {})).structuredContent as {
      knowledgeSummary: { stale: number; proposed: number };
      projects: { name: string; identity: { linkedProjects: unknown[] } }[];
    };
    expect(summary.knowledgeSummary).toEqual({ stale: 0, proposed: 0 });
    expect(summary.projects.find((p) => p.name === 'api-2')!.identity.linkedProjects).toHaveLength(
      1
    );

    // ctx_forget from B removes the decision for the whole link group, duplicates included.
    expect((await call(b, 'ctx_forget', { id: ownCopy.id })).structuredContent).toMatchObject({
      removed: true
    });
    expect(rows('verified_facts').filter((r) => String(r.payload).includes(FREE))).toHaveLength(0);
    expect(await context(a, 'audit rollout notes release')).not.toContain('write rollout notes');

    // A fact owned by A can be forgotten from B (same logical project).
    const evidence = rows('verified_facts').find((r) => String(r.payload).includes(DECISION))!;
    expect((await call(b, 'ctx_forget', { id: evidence.id })).structuredContent).toMatchObject({
      removed: true
    });
    expect(rows('verified_facts')).toHaveLength(0);
  }, 120_000);

  it('hides a diverged cross-clone fact from ctx_review unless it is the reader own record', async () => {
    await saveEvidenceDecision(a, rootA);
    fs.writeFileSync(path.join(rootB, 'policy.ts'), 'export const retryPolicy = 2;\n');
    await runtime.get(view(rootB)).index(true);
    const list = async (client: Client) =>
      (
        (await call(client, 'ctx_review', { action: 'list' })).structuredContent as {
          records: { content?: string }[];
        }
      ).records;
    expect(await list(b)).toHaveLength(0);
    expect((await list(a)).map((r) => r.content)).toEqual([DECISION]);
  }, 120_000);
});

describe('linked knowledge review regressions', () => {
  const saveFree = (client: Client, extra: Record<string, unknown> = {}) =>
    call(client, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE, ...extra });
  const review = async (extra: Record<string, unknown> = {}) =>
    (await call(b, 'ctx_review', { action: 'list', verbose: true, ...extra })).structuredContent;
  const factRow = (root: string) => {
    const { projectId } = view(root);
    return rows('verified_facts').find(
      (row) => JSON.parse(row.payload as string).scopeId === projectId
    )!;
  };
  async function saveExpired(client: Client, root: string) {
    await saveFree(client, { expires_at: Date.now() + 60_000 });
    // Advance the stored expiry so both the MCP server and the CLI subprocess see it as elapsed.
    const db = new Database(path.join(home, 'graph.db'));
    try {
      db.prepare('UPDATE verified_facts SET expires_at=? WHERE id=?').run(
        Date.now() - 1,
        factRow(root).id
      );
    } finally {
      db.close();
    }
  }

  it('rechecks the same repository query after reader evidence changes before reindexing', async () => {
    await saveEvidenceDecision(a, rootA);
    const prompt = 'retry policy backoff jitter';
    expect(await context(b, prompt)).toContain('with jitter');
    fs.writeFileSync(path.join(rootB, 'policy.ts'), 'export const retryPolicy = 2;\n');
    expect(await context(b, prompt)).not.toContain('with jitter');
  });

  it('preserves destination code provenance and evidence on identity import conflicts', async () => {
    await saveFree(a);
    const { ref, generation, source } = chunkRef(rootB, 'retryPolicy');
    await saveFree(b, {
      provenance: 'code',
      evidence: [ref],
      expected_generations: { [source.repoId]: generation }
    });
    const before = factRow(rootB);
    const out = path.join(temp, 'a.json');
    cli(rootA, 'export', out);
    cli(rootB, 'import', out, '--by-identity');
    expect(factRow(rootB)).toEqual(before);
  });

  it('verifies reader evidence after the writer checkout goes offline', async () => {
    await saveEvidenceDecision(a, rootA);
    expect(await context(b, 'retry policy backoff jitter')).toContain('with jitter');
    fs.renameSync(rootA, path.join(temp, 'offline'));
    expect(await context(b, 'retry policy backoff jitter decision')).toContain('with jitter');
  });

  it('checks explicit identity imports even when the source and destination view IDs match', async () => {
    await saveEvidenceDecision(b, rootB);
    const out = path.join(temp, 'b.json');
    cli(rootB, 'export', out);
    const archive = JSON.parse(fs.readFileSync(out, 'utf8'));
    archive.projectIdentity.canonical = 'remote:v1:github.com/Other/Repo';
    fs.writeFileSync(out, JSON.stringify(archive));
    await call(b, 'ctx_forget', { id: factRow(rootB).id });
    expect(() => cli(rootB, 'import', out, '--by-identity')).toThrow(
      /no project identity matching/
    );
    expect(rows('verified_facts')).toHaveLength(0);
  });

  it('lists current CLI review records when an unselected linked writer has an expired decision', async () => {
    await saveExpired(a, rootA);
    const current = 'Audit decision: require a current approval';
    await saveFree(b, { content: current });
    const output = cli(rootB, 'review', 'list', '--scope', 'project:api-2', '--json');
    expect(text(JSON.parse(output))).toContain(current);
    expect(text(JSON.parse(output))).not.toContain(FREE);
    expect(factRow(rootA)).toBeDefined();
  });

  it('deduplicates equal decisions when both linked clones are selected', async () => {
    await saveFree(a);
    await saveFree(b);
    expect(await review({ all_repos: true })).toMatchObject({ total: 1 });
  });

  it('anchors review to the selected reader view while preserving ownership and evidence', async () => {
    await saveEvidenceDecision(a, rootA);
    const origin = view(rootA);
    expect(await review()).toMatchObject({
      records: [
        {
          scopeId: origin.projectId,
          viewIds: [view(rootB).repoId],
          evidence: [{ viewId: origin.repoId }],
          payload: { viewIds: [origin.repoId] }
        }
      ]
    });
  });

  it('finds a linked role by the reader repository name without role text overlap', async () => {
    const role = 'Handles confidential payroll reconciliation';
    await saveFree(a, { category: 'role', content: role });
    expect(await context(a, 'What does api do')).toContain(role);
    expect(await context(b, 'What does api-2 do')).toContain(role);
  });

  it('shows the surviving linked record when the reader copy expires', async () => {
    await saveFree(a);
    await saveExpired(b, rootB);
    expect(await review()).toMatchObject({ total: 1, records: [{ id: factRow(rootA).id }] });
  });
});

describe('link-scope helpers', () => {
  it('only expands linked projects and anchors cross-clone facts to the reader view', () => {
    const sources = [
      { repoId: 'v1', projectId: 'p1' },
      { repoId: 'v3', projectId: 'p3' }
    ];
    const groups: Record<string, string[]> = { p1: ['p1', 'p2'], p3: ['p3'] };
    const scope = buildLinkScope(sources, (id) => groups[id], 'v1');
    expect(scope.projectIds.sort()).toEqual(['p1', 'p2', 'p3']);
    expect(scope.anchors).toEqual({ p1: 'v1', p2: 'v1', p3: 'v3' });
    expect(scope.groups).toEqual([['p1', 'p2']]);
    const unlinked = buildLinkScope(sources, (id) => [id]);
    expect(unlinked.projectIds).toEqual(['p1', 'p3']);
    expect(unlinked.groups).toEqual([]);
  });
  it('never dedupes equal facts across unrelated projects', () => {
    const items = [
      { key: 'k', scopeId: 'p1', updatedAt: 1, eligible: true },
      { key: 'k', scopeId: 'p3', updatedAt: 2, eligible: true }
    ];
    const scope = buildLinkScope(
      [
        { repoId: 'v1', projectId: 'p1' },
        { repoId: 'v3', projectId: 'p3' }
      ],
      (id) => (id === 'p1' ? ['p1', 'p2'] : [id])
    );
    expect(dedupeLinkedFacts(items, (i) => i, scope)).toEqual(items);
  });
});

describe('purge of a linked project', () => {
  const saved = async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
  };
  it('re-homes evidence-free user facts to a surviving linked clone', async () => {
    await saved();
    await runtime.close();
    registry.purgeProject('api');
    const bProject = registry.projectIdentity('api-2').projectId;
    const [row] = rows('verified_facts');
    const payload = JSON.parse(row.payload as string);
    expect(payload).toMatchObject({ scope: 'project', scopeId: bProject });
    expect(payload.viewIds).toEqual([view(rootB).repoId]);
    expect(JSON.parse(row.identity as string)[1]).toBe(bProject);
    runtime = new WorkspaceRuntime(registry);
    const client = await connect(rootB);
    expect(await context(client, 'audit rollout notes release')).toContain('write rollout notes');
  }, 120_000);
  it('refuses to purge evidence-bearing decisions without --force and deletes them with it', async () => {
    await saved();
    await saveEvidenceDecision(a, rootA);
    await runtime.close();
    expect(() => registry.purgeProject('api')).toThrow(/--force/);
    expect(rows('verified_facts')).toHaveLength(2);
    registry.purgeProject('api', { force: true });
    const remaining = rows('verified_facts').map((r) => JSON.parse(r.payload as string).content);
    expect(remaining).toEqual([FREE]);
  }, 120_000);
  it('purges an unlinked project exactly as before', async () => {
    await saveEvidenceDecision(a, rootA);
    registry.unlinkProject('api-2');
    await runtime.close();
    registry.purgeProject('api');
    expect(rows('verified_facts')).toHaveLength(0);
  }, 120_000);
});

describe('export and import by identity', () => {
  const importBy = (file: string, ...extra: string[]) => cli(rootB, 'import', file, ...extra);
  it('records projectIdentity and remaps only evidence-free project decisions', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    await saveEvidenceDecision(a, rootA);
    await runtime.close();
    const out = path.join(temp, 'a.json');
    cli(rootA, 'export', out);
    const exported = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(exported.projectIdentity).toEqual({
      canonical: 'remote:v1:github.com/Acme/Api',
      kind: 'remote'
    });
    // The default import still refuses another repository.
    expect(() => importBy(out)).toThrow(/another repository/);
    importBy(out, '--by-identity');
    const bProject = registry.projectIdentity('api-2').projectId;
    const imported = rows('verified_facts')
      .map((r) => JSON.parse(r.payload as string))
      .filter((p) => p.scopeId === bProject);
    expect(imported.map((p) => p.content)).toEqual([FREE]);
    expect(imported[0].evidence).toEqual([]);
    expect(imported[0].viewIds).toEqual([view(rootB).repoId]);
  }, 180_000);
  it('rejects an export whose identity does not match', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    await runtime.close();
    const out = path.join(temp, 'a.json');
    cli(rootA, 'export', out);
    const exported = JSON.parse(fs.readFileSync(out, 'utf8'));
    exported.projectIdentity.canonical = 'remote:v1:github.com/Other/Repo';
    fs.writeFileSync(out, JSON.stringify(exported));
    expect(() => importBy(out, '--by-identity')).toThrow();
  }, 180_000);
  it('adds projectIdentity to ctx_maintain export_knowledge', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    const result = await call(a, 'ctx_maintain', { action: 'export_knowledge', args: {} });
    const file = result.structuredContent as { result?: { path?: string }; path?: string };
    const exportPath = file.result?.path ?? file.path;
    expect(exportPath).toBeTruthy();
    const exported = JSON.parse(fs.readFileSync(exportPath!, 'utf8'));
    expect(exported.projectIdentity).toMatchObject({ kind: 'remote' });
  }, 120_000);
});

describe('downgrade safety', () => {
  it('adds no graph or registry schema beyond part 1', async () => {
    await call(a, 'ctx_remember', { scope: 'project', provenance: 'user', content: FREE });
    const graph = new Database(path.join(home, 'graph.db'), { readonly: true });
    try {
      const names = (
        graph.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      expect(names).toEqual(['graph_metadata', 'verified_facts', 'verified_links']);
      expect(
        graph.prepare("SELECT value FROM graph_metadata WHERE key='schema_version'").get()
      ).toEqual({ value: 1 });
      const columns = (graph.pragma('table_info(verified_facts)') as { name: string }[]).map(
        (c) => c.name
      );
      expect(columns).not.toContain('link_group');
    } finally {
      graph.close();
    }
    const reg = new Database(path.join(home, 'registry.db'), { readonly: true });
    try {
      const projects = (reg.pragma('table_info(projects)') as { name: string }[]).length;
      expect(projects).toBe(6);
    } finally {
      reg.close();
    }
  }, 120_000);
});
