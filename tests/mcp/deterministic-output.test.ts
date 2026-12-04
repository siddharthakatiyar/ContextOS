import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from '../../src/config/index.js';
import { getContextOSHome } from '../../src/core/storage/database.js';
import { WorkspaceRuntime } from '../../src/core/workspace/runtime.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { canonicalStringify } from '../../src/utils/canonical-json.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';

type Fixture = Awaited<ReturnType<typeof createFixtureGroup>>;
type Call = [tool: string, args: Record<string, unknown>];

afterEach(() => {
  vi.unstubAllEnvs();
  loadConfig({ forceReload: true });
});

/** A fresh runtime, MCP server and client over the same state directory: a daemon restart. */
async function restart(fixture: Fixture) {
  const runtime = new WorkspaceRuntime(fixture.registry, fixture.group.name);
  const server = new McpServer({ name: 'determinism', version: '1' });
  const client = new Client({ name: 'determinism-test', version: '1' });
  registerWorkspaceTools(server, runtime, {
    cwd: fixture.sources[0].rootPath,
    workspace: fixture.group.name
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      await runtime.close();
    }
  };
}

/** Run calls on a fresh server; returns each call's exact serialized result, keyed by index. */
async function run(fixture: Fixture, calls: Call[]): Promise<string[]> {
  const session = await restart(fixture);
  try {
    const out: string[] = [];
    for (const [name, args] of calls) {
      const result = await session.client.callTool({ name, arguments: args });
      out.push(
        canonicalStringify({ content: result.content, structured: result.structuredContent })
      );
    }
    return out;
  } finally {
    await session.close();
  }
}

function queries(group: string): Call[] {
  const prompt = 'how does service a call shared';
  return [
    ['get_context', { prompt, group }],
    ['get_context', { prompt, group, tier: 'full', max_tokens: 2000 }],
    ['get_context', { prompt: 'order queue consumer', group, tier: 'full', output_format: 'xml' }],
    ['get_context', { prompt: 'order queue consumer', group, tier: 'full', explain: true }],
    ['ctx_scope', { group, verbose: true, include_worktrees: true }],
    ['ctx_links', { group, verbose: true }],
    ['ctx_topics', { group }],
    ['ctx_symbol', { symbolName: 'consumeOrders', group }],
    ['ctx_read_file', { filePath: 'src/worker.ts', repo: 'service-b' }],
    ['ctx_expand', { paths: ['src/worker.ts'], terms: ['queue'], repo: 'service-b' }],
    ['ctx_review', { group, action: 'list' }]
  ];
}

describe('byte-stable output', () => {
  it('returns identical bytes for the same queries across a daemon restart', async () => {
    const fixture = await createFixtureGroup();
    try {
      // Read-only inspection calls only: no implicit feedback accumulates between runs.
      const calls = queries(fixture.group.name).filter(
        ([tool]) => tool !== 'ctx_read_file' && tool !== 'ctx_expand'
      );
      // The first retrieval of a group may persist exact import links (stored knowledge).
      // Output is stable once that state exists; deterministicOutput (below) never writes.
      await run(fixture, calls);
      const first = await run(fixture, calls);
      const second = await run(fixture, calls);
      const third = await run(fixture, calls);
      calls.forEach(([tool], index) => {
        expect(second[index], `${tool} #${index} second run`).toBe(first[index]);
        expect(third[index], `${tool} #${index} third run`).toBe(first[index]);
      });
      expect(first[0]).toContain('service-b');
    } finally {
      await fixture.cleanup();
    }
  });

  it('returns identical bytes for the same model hint and stays within the budget', async () => {
    const fixture = await createFixtureGroup();
    try {
      const group = fixture.group.name;
      const prompt = 'how does service a call shared';
      const call = (model?: string): Call => [
        'get_context',
        { prompt, group, tier: 'full', max_tokens: 600, ...(model ? { model } : {}) }
      ];
      await run(fixture, [call()]);
      for (const model of ['claude-sonnet-4', 'gpt-4', 'gemini-2.5-pro', 'unknown-model']) {
        const [a] = await run(fixture, [call(model)]);
        const [b] = await run(fixture, [call(model)]);
        expect(b, model).toBe(a);
        const tokens = (JSON.parse(a) as { structured?: { tokens?: number } }).structured?.tokens;
        expect(tokens ?? 0, model).toBeLessThanOrEqual(600);
      }
      // An unknown hint is the same as no hint.
      const [none] = await run(fixture, [call()]);
      const [unknown] = await run(fixture, [call('unknown-model')]);
      expect(unknown).toBe(none);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not depend on the wall clock', async () => {
    const fixture = await createFixtureGroup();
    try {
      const calls = queries(fixture.group.name).slice(0, 4);
      await run(fixture, calls);
      const now = Date.now();
      vi.useFakeTimers({ toFake: ['Date'], now });
      const first = await run(fixture, calls);
      vi.setSystemTime(now + 400 * 86_400_000);
      const later = await run(fixture, calls);
      vi.useRealTimers();
      expect(later).toEqual(first);
    } finally {
      vi.useRealTimers();
      await fixture.cleanup();
    }
  });

  it('with deterministicOutput, ignores feedback and session dedup state', async () => {
    const fixture = await createFixtureGroup();
    try {
      fs.writeFileSync(
        path.join(getContextOSHome(), 'config.json'),
        JSON.stringify({ deterministicOutput: true })
      );
      loadConfig({ forceReload: true });
      const group = fixture.group.name;
      const all = queries(group);
      const retrievals = all.filter(([tool]) => tool === 'get_context');
      const baseline = await run(fixture, retrievals);
      // Reading retrieved files records implicit feedback, which would normally change ranking.
      await run(fixture, all);
      // Order of calls in a session (which drives "already sent" dedup) must not matter.
      const reversed = await run(fixture, [...retrievals].reverse());
      expect((await run(fixture, retrievals)).join('\n')).toBe(baseline.join('\n'));
      expect([...reversed].reverse()).toEqual(baseline);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('canonicalStringify', () => {
  it('sorts keys at every depth, drops undefined and keeps array order', () => {
    expect(canonicalStringify({ b: 1, a: { d: undefined, c: [{ z: 1, y: 2 }, 3] } })).toBe(
      '{"a":{"c":[{"y":2,"z":1},3]},"b":1}'
    );
    expect(canonicalStringify({ a: 1, b: 2 })).toBe(canonicalStringify({ b: 2, a: 1 }));
  });
});
