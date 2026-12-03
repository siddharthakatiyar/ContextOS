import { describe, expect, it } from 'vitest';
import { workspaceToolCatalog } from '../../src/mcp/tool-catalog.js';
import { workspaceToolRegistry } from '../../src/mcp/tool-registry.js';
import { TOOL_ANNOTATIONS } from '../../src/mcp/tool-annotations.js';

const READ_ONLY = [
  'ctx_read_file',
  'ctx_expand',
  'ctx_symbol',
  'ctx_topics',
  'ctx_scope',
  'ctx_links',
  'ctx_trace',
  'ctx_resolve_import',
  'ctx_contract',
  'ctx_impact',
  'contextos_status',
  'get_status'
];
const DESTRUCTIVE = ['ctx_execute', 'ctx_forget', 'ctx_unlink', 'ctx_review', 'ctx_maintain'];

describe('MCP tool annotations', () => {
  it.each([false, true])('annotates every served tool (legacy=%s)', async (legacy) => {
    const { tools } = await workspaceToolCatalog(legacy);
    const missing = tools.filter((tool) => !tool.annotations).map((tool) => tool.name);
    expect(missing).toEqual([]);
    for (const tool of tools) expect(tool.annotations).toEqual(TOOL_ANNOTATIONS[tool.name]);
  });

  it('has an entry for every registered tool name and no stale entries', async () => {
    const standard = (await workspaceToolCatalog(true)).tools.map((tool) => tool.name);
    for (const entry of workspaceToolRegistry) {
      if (standard.includes(entry.name)) expect(TOOL_ANNOTATIONS[entry.name]).toBeDefined();
    }
    for (const name of Object.keys(TOOL_ANNOTATIONS)) expect(standard).toContain(name);
  });

  it('marks inspection tools read-only and non-destructive', async () => {
    const { tools } = await workspaceToolCatalog(false);
    for (const name of READ_ONLY) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it('flags removal, review, maintenance and command execution as destructive', async () => {
    const { tools } = await workspaceToolCatalog(false);
    for (const name of DESTRUCTIVE) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it('never claims a state-changing tool is read-only', async () => {
    const { tools } = await workspaceToolCatalog(true);
    for (const name of ['get_context', 'ctx_remember', 'ctx_link', 'reindex_context']) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(false);
    }
  });
});
