import { z } from 'zod';

import type { WorkspaceToolContext } from '../workspace-tools.js';
export default function register(c: WorkspaceToolContext): void {
  const { response, failure, server, runtime, sent, cache, viewSchema, chooseView } = c;
  server.tool(
    'reindex_context',
    'Re-index one file after it changed, such as AGENTS.md, CLAUDE.md or documentation, so retrieval reflects the edit. Mutates the index only, never the file. path must be inside the selected project/worktree; layer is repo, workspace, global or session (default repo).',
    {
      path: z.string(),
      ...viewSchema,
      layer: z.enum(['global', 'workspace', 'repo', 'session']).optional().default('repo'),
      workspaceName: z.string().optional()
    },
    async (args) => {
      try {
        const source = chooseView(args, args.path);
        const result = await runtime.get(source).request({
          action: 'file',
          file: args.path,
          layer: args.layer,
          workspaceName: args.workspaceName
        });
        cache.clear();
        sent.invalidate();
        return response(JSON.stringify(result));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
