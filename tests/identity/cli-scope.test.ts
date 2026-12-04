import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { WorkspaceRuntime } from '../../src/core/workspace/runtime.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { initializeProject } from '../../src/cli/commands/init.js';

let temp: string;
let home: string;
const API = 'https://github.com/Acme/Api.git';
const API_KEY = 'remote:v1:github.com/Acme/Api';
function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function repository(name: string, remote?: string): string {
  const root = path.join(temp, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'index.ts'), 'export const value = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
  if (remote) git(root, 'remote', 'add', 'origin', remote);
  return root;
}
function cli(...args: string[]): string {
  // The built CLI (CI builds before testing) starts much faster than transpiling through tsx.
  return execFileSync(process.execPath, [path.resolve('dist/bin/contextos.js'), ...args], {
    cwd: temp,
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
const register = async (root: string, options: Parameters<typeof initializeProject>[1] = {}) =>
  initializeProject(root, { index: false, integrations: false, ...options });

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-identity-cli-')));
  home = path.join(temp, 'home', '.contextos');
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(temp, 'home'));
  vi.stubEnv('CONTEXTOS_EMBEDDINGS', '0');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('registration-time linking', () => {
  it('suffixes a colliding clone name and prints the link hint when not linking', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    await register(repository('two/api', API));
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('registered this clone as api-2'))).toBe(true);
    expect(lines.some((line) => line.includes(`api-2 shares identity ${API_KEY} with api`))).toBe(
      true
    );
    expect(lines.some((line) => line.includes('contextos project link api-2 api'))).toBe(true);
    const registry = new WorkspaceRegistry(home);
    try {
      expect(registry.projectIdentity('api-2').linkGroup).toBeNull();
    } finally {
      registry.close();
    }
  });

  it('links on registration with --link', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    await register(repository('two/api', API), { link: true });
    const registry = new WorkspaceRegistry(home);
    try {
      expect(registry.projectIdentity('api-2')).toMatchObject({
        linkGroup: API_KEY,
        linkedProjects: [expect.objectContaining({ name: 'api' })]
      });
    } finally {
      registry.close();
    }
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.startsWith('Linked api-2 with api'))).toBe(true);
    expect(lines.some((line) => line.includes('contextos project link'))).toBe(false);
  });

  it('links on registration when the global config sets identity.autoLink', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ identity: { autoLink: true } })
    );
    await register(repository('one/api', API));
    await register(repository('two/api', API));
    const registry = new WorkspaceRegistry(home);
    try {
      expect(registry.projectIdentity('api').linkedProjects.map((p) => p.name)).toEqual(['api-2']);
    } finally {
      registry.close();
    }
  });

  it('does not let a repository config enable auto-linking', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    const attacker = repository('two/api', API);
    fs.mkdirSync(path.join(attacker, '.contextos'));
    fs.writeFileSync(
      path.join(attacker, '.contextos', 'config.json'),
      JSON.stringify({ identity: { autoLink: true } })
    );
    await register(attacker);
    const registry = new WorkspaceRegistry(home);
    try {
      expect(registry.projectIdentity('api-2').linkGroup).toBeNull();
    } finally {
      registry.close();
    }
  });

  it('still fails for an unrelated basename collision', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    await expect(
      register(repository('two/api', 'https://github.com/Other/Api.git'))
    ).rejects.toThrow(/Repository name already exists/);
  });
});

describe('project identity commands', () => {
  it('shows, overrides, links and unlinks through the CLI', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    await register(repository('two/api', API));

    const shown = JSON.parse(cli('project', 'identity', 'api-2', '--json'));
    expect(shown).toMatchObject({ canonical: API_KEY, kind: 'remote', linkGroup: null });
    expect(shown.rootCommit).toMatch(/^[0-9a-f]{40}$/);

    expect(cli('project', 'link', 'api', 'api-2')).toContain('Linked api and api-2');
    expect(cli('project', 'link', 'api', 'api-2')).toContain('already linked');
    const linked = JSON.parse(cli('project', 'identity', 'api', '--json'));
    expect(linked.linkGroup).toBe(API_KEY);
    expect(linked.linkedProjects).toEqual([expect.objectContaining({ name: 'api-2' })]);
    expect(cli('project', 'identity', 'api')).toContain('Linked projects: api-2');

    expect(cli('project', 'identity', 'set', 'api', 'team/api')).toContain('override:v1:team/api');
    const mismatch = JSON.parse(cli('project', 'identity', 'api', '--json'));
    expect(mismatch).toMatchObject({ canonical: 'override:v1:team/api', kind: 'override' });
    expect(mismatch.hints.join('\n')).toContain('differs from the canonical identity');
    expect(cli('project', 'identity', 'unset', 'api')).toContain(API_KEY);

    expect(cli('project', 'unlink', 'api-2')).toContain('Unlinked api-2');
    expect(cli('project', 'unlink', 'api-2')).toContain('not linked');
    expect(() => cli('project', 'link', 'api', 'missing')).toThrow();
  }, 120_000);

  it('rejects linking clones that do not share an identity', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API), { name: 'api' });
    await register(repository('web', 'https://github.com/Acme/Web.git'));
    let message = '';
    try {
      cli('project', 'link', 'api', 'web');
    } catch (error) {
      message = String((error as { stderr?: string }).stderr);
    }
    expect(message).toContain('must share the same remote or override identity');
  }, 60_000);

  it('prints the link hint from contextos status for unlinked matching clones', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await register(repository('one/api', API));
    await register(repository('two/api', API));
    expect(cli('status')).toContain('contextos project link');
    cli('project', 'link', 'api', 'api-2');
    expect(cli('status')).not.toContain('contextos project link');
  }, 120_000);
});

describe('ctx_scope identity', () => {
  let registry: WorkspaceRegistry;
  let runtime: WorkspaceRuntime;
  let server: McpServer;
  let client: Client;
  beforeEach(async () => {
    registry = new WorkspaceRegistry();
    runtime = new WorkspaceRuntime(registry);
    for (const [root, name] of [
      [repository('one/api', API), undefined],
      [repository('two/api', API), undefined],
      [repository('plain'), undefined]
    ] as const)
      await runtime.get(registry.register(root, { name })).index();
    server = new McpServer({ name: 'identity-test', version: '1' });
    registerWorkspaceTools(server, runtime, {
      cwd: path.join(temp, 'one', 'api'),
      workspace: 'default'
    });
    client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
  });
  afterEach(async () => {
    await client.close();
    await server.close();
    await runtime.close();
    registry.close();
  });

  it('reports canonical identity, kind, link group and linked projects per project', async () => {
    const identities = async () => {
      const scope = await client.callTool({ name: 'ctx_scope', arguments: {} });
      const projects = (
        scope.structuredContent as {
          projects: { name: string; identity: Record<string, unknown> }[];
        }
      ).projects;
      return Object.fromEntries(projects.map((p) => [p.name, p.identity]));
    };
    const before = await identities();
    expect(before.api).toEqual({
      canonical: API_KEY,
      kind: 'remote',
      linkGroup: null,
      linkedProjects: []
    });
    expect(before['api-2']).toMatchObject({ canonical: API_KEY, kind: 'remote' });
    expect(before.plain).toMatchObject({ kind: 'local', linkGroup: null });

    registry.linkProjects('api', 'api-2');
    const after = await identities();
    expect(after.api).toEqual({
      canonical: API_KEY,
      kind: 'remote',
      linkGroup: API_KEY,
      linkedProjects: [{ projectId: registry.project('api-2').id, name: 'api-2' }]
    });
    const verbose = await client.callTool({ name: 'ctx_scope', arguments: { verbose: true } });
    const catalog = (
      verbose.structuredContent as { catalog: { projects: { name: string; identity: unknown }[] } }
    ).catalog;
    expect(catalog.projects.find((p) => p.name === 'api')?.identity).toMatchObject({
      linkGroup: API_KEY
    });
  }, 60_000);
});
