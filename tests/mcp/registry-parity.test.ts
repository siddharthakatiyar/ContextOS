import fs from 'node:fs';
import crypto from 'node:crypto';
import { expect, it } from 'vitest';
import { workspaceToolCatalog } from '../../src/mcp/tool-catalog.js';
import { workspaceToolRegistry } from '../../src/mcp/tool-registry.js';
import { loadCommands } from '../../src/cli/command-registry.js';

// Originally captured from unmodified main/1.2.5 registrations; ordered tool names have never
// changed. Hashes were regenerated for the MCP tool-audit change, which added MCP annotations and
// rewrote some descriptions. Hash the serialized full tool definitions as well as comparing ordered
// names, allowing only new optional write params.
const baseline = JSON.parse(
  fs.readFileSync(new URL('../fixtures/tool-catalog-125.json', import.meta.url), 'utf8')
);
it.each([false, true])(
  'preserves ordered tool names and catalog bytes (legacy=%s)',
  async (legacy) => {
    const catalog = await workspaceToolCatalog(legacy);
    const tools = (JSON.parse(JSON.stringify(catalog.tools)) as typeof catalog.tools).filter(
      (t) => !['ctx_review', 'ctx_maintain'].includes(t.name)
    );
    for (const tool of tools) {
      if (['ctx_links', 'get_context', 'ctx_trace'].includes(tool.name)) {
        delete tool.inputSchema.properties?.include_stale;
        if (tool.name === 'get_context') {
          delete tool.inputSchema.properties?.verbose;
          // Additive optional model hint for token budgeting.
          delete tool.inputSchema.properties?.model;
        }
        delete tool.inputSchema.properties?.task_id;
      }
      if (
        [
          'ctx_remember',
          'ctx_link',
          'learn_fact',
          'ctx_forget',
          'ctx_unlink',
          'forget_fact'
        ].includes(tool.name)
      ) {
        for (const field of ['author', 'task_id', 'model', 'status', 'namespace', 'expires_at'])
          delete tool.inputSchema.properties?.[field];
      }
      if (['get_context', 'ctx_links', 'ctx_trace'].includes(tool.name))
        delete tool.inputSchema.properties?.include_proposed;
    }
    expect(
      tools
        .filter((tool) => tool.name !== 'ctx_impact')
        .map((tool) => ({
          name: tool.name,
          sha256: crypto.createHash('sha256').update(JSON.stringify(tool)).digest('hex')
        }))
    ).toEqual(baseline[legacy ? 'legacy' : 'standard']);
    expect(new Set(workspaceToolRegistry.map((entry) => entry.name)).size).toBe(
      workspaceToolRegistry.length
    );
    expect(catalog.tools.some((tool) => tool.name === 'ctx_maintain')).toBe(true);
    expect(
      tools.every((tool) => workspaceToolRegistry.some((entry) => entry.name === tool.name))
    ).toBe(true);
  }
);
it('keeps the existing CLI commands in their original relative order', async () => {
  const original = [
    'init',
    'setup',
    'enable',
    'serve',
    'query',
    'workspace',
    'watch',
    'export',
    'import',
    'analytics',
    'status',
    'verify',
    'doctor',
    'reindex',
    'clean',
    'daemon',
    'visualize',
    'upgrade',
    'updates',
    'project',
    'group',
    'worktree'
  ];
  const names = (await loadCommands()).map((command) => command.name());
  expect(names.filter((name) => original.includes(name))).toEqual(original);
});
