import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false
};
/** Writes ContextOS state or files, but never removes or overwrites existing data. */
const ADDITIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false
};
/** Can remove or overwrite saved knowledge, index data or files. */
const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false
};

/**
 * Behaviour hints clients use to decide what to auto-approve or to flag. They are hints, not
 * enforcement; the handlers remain the security boundary. Tools missing from this map advertise
 * no annotations, so every tool in the registry should have an entry (see the registry test).
 */
export const TOOL_ANNOTATIONS: Readonly<Record<string, ToolAnnotations>> = {
  // Read-only inspection.
  ctx_read_file: READ_ONLY,
  ctx_expand: READ_ONLY,
  ctx_symbol: READ_ONLY,
  ctx_topics: READ_ONLY,
  ctx_scope: READ_ONLY,
  ctx_links: READ_ONLY,
  ctx_trace: READ_ONLY,
  ctx_resolve_import: READ_ONLY,
  ctx_contract: READ_ONLY,
  ctx_impact: READ_ONLY,
  contextos_status: READ_ONLY,
  get_status: READ_ONLY,
  get_neighbors: READ_ONLY,
  get_symbol: READ_ONLY,
  ctx_list_topics: READ_ONLY,
  ctx_read_topic: READ_ONLY,
  // Contacts the package registry, so it is open-world.
  contextos_update_status: { ...READ_ONLY, openWorldHint: true },
  // Retrieval can record exact local-import links and implicit feedback.
  get_context: { ...ADDITIVE, idempotentHint: true },
  // Additive knowledge and session writes.
  ctx_remember: ADDITIVE,
  ctx_link: ADDITIVE,
  learn_fact: ADDITIVE,
  save_context: ADDITIVE,
  rate_chunk: ADDITIVE,
  reindex_context: { ...ADDITIVE, idempotentHint: true },
  // Removal and mixed-mode tools.
  ctx_forget: { ...DESTRUCTIVE, idempotentHint: true },
  ctx_unlink: { ...DESTRUCTIVE, idempotentHint: true },
  forget_fact: { ...DESTRUCTIVE, idempotentHint: true },
  ctx_review: DESTRUCTIVE,
  ctx_maintain: DESTRUCTIVE,
  ctx_execute: DESTRUCTIVE
};

type ToolFn = (...args: unknown[]) => unknown;

/**
 * Return a server whose tool registrations carry the annotations above. Registrations that already
 * declare their own annotations are left unchanged.
 */
export function withToolAnnotations(server: McpServer): McpServer {
  const originalTool = server.tool.bind(server) as unknown as ToolFn;
  const originalRegisterTool = server.registerTool.bind(server) as unknown as ToolFn;
  // Registration-only facade, matching how the workspace context already wraps the server.
  return {
    server: server.server,
    tool: (name: string, description: string, ...rest: unknown[]) => {
      const annotations = TOOL_ANNOTATIONS[name];
      // Signature: tool(name, description, schema, handler). Annotations go before the handler.
      if (!annotations || rest.length !== 2) return originalTool(name, description, ...rest);
      return originalTool(name, description, rest[0], annotations, rest[1]);
    },
    registerTool: (name: string, config: Record<string, unknown>, handler: unknown) => {
      const annotations = TOOL_ANNOTATIONS[name];
      return originalRegisterTool(
        name,
        annotations && !config.annotations ? { ...config, annotations } : config,
        handler
      );
    }
  } as unknown as McpServer;
}
