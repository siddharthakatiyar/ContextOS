import { Command } from 'commander';
import { WorkspaceRegistry } from '../../core/workspace/registry.js';

/** Experimental (RFC 0006): views pinned to an exact commit, built from Git objects. */
export const commitCommand = new Command('commit').description(
  'Experimental: index and query a view pinned to an exact commit SHA (read from Git objects)'
);

interface CommonOptions {
  project?: string;
  json?: boolean;
}

function withProject<T>(
  opts: CommonOptions,
  run: (target: { projectId: string; root: string }) => Promise<T> | T
): Promise<T> {
  const registry = new WorkspaceRegistry();
  return (async () => {
    try {
      const view = opts.project ? registry.resolve(opts.project) : registry.active(process.cwd());
      if (!view)
        throw new Error('No registered project here. Run `contextos init` or pass --project.');
      return await run({ projectId: view.projectId, root: view.rootPath });
    } finally {
      registry.close();
    }
  })();
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

commitCommand
  .command('index')
  .description('Index the exact tree of a commit (no checkout). Reused if already indexed.')
  .argument('<rev>', 'Commit SHA or any revision that resolves to one; it is pinned to its SHA')
  .option('--project <project>', 'Select a project')
  .option('--force', 'Re-index even if the view is already complete')
  .option('--json', 'Return JSON')
  .action(async (rev: string, opts: CommonOptions & { force?: boolean }) => {
    const { indexCommitView } = await import('../../core/commit-view/index.js');
    const result = await withProject(opts, (target) =>
      indexCommitView(target, rev, { force: opts.force })
    );
    if (opts.json) return print(result);
    console.log(
      `${result.reused ? 'Reused' : 'Indexed'} ${result.commit}: ${result.files} files, ${result.chunks} chunks` +
        (result.reused ? '' : `, ${result.skipped} skipped`)
    );
  });

commitCommand
  .command('list')
  .description('List pinned commit views of a project')
  .option('--project <project>', 'Select a project')
  .option('--json', 'Return JSON')
  .action(async (opts: CommonOptions) => {
    const { listCommitViews } = await import('../../core/commit-view/index.js');
    const views = await withProject(opts, (target) => listCommitViews(target.projectId));
    if (opts.json) return print(views);
    for (const view of views)
      console.log(`${view.commit}\t${view.files} files\t${view.chunks} chunks`);
  });

commitCommand
  .command('query')
  .description(
    'Retrieve context at an exact commit; each chunk carries commit, path, blob and hash'
  )
  .argument('<rev>', 'Commit SHA (or revision resolving to one); must be indexed already')
  .argument('<prompt>', 'The query')
  .option('--project <project>', 'Select a project')
  .option('--max-tokens <number>', 'Compiled context token budget')
  .option('--json', 'Return JSON')
  .action(async (rev: string, prompt: string, opts: CommonOptions & { maxTokens?: string }) => {
    const { queryCommitView } = await import('../../core/commit-view/index.js');
    const maxTokens = opts.maxTokens ? Number(opts.maxTokens) : undefined;
    if (
      maxTokens !== undefined &&
      (!Number.isInteger(maxTokens) || maxTokens <= 0 || maxTokens > 8000)
    )
      throw new Error('--max-tokens must be an integer between 1 and 8000');
    const result = await withProject(opts, (target) =>
      queryCommitView(target, rev, prompt, { maxTokens })
    );
    if (opts.json) return print(result);
    console.log(`Commit: ${result.commit}`);
    console.log(result.context);
  });

commitCommand
  .command('verify')
  .description("Re-read a pinned view's blobs from Git and confirm the index matches those bytes")
  .argument('<rev>', 'Commit SHA (or revision resolving to one)')
  .option('--project <project>', 'Select a project')
  .option('--json', 'Return JSON')
  .action(async (rev: string, opts: CommonOptions) => {
    const { verifyCommitView } = await import('../../core/commit-view/index.js');
    const result = await withProject(opts, (target) => verifyCommitView(target, rev));
    if (opts.json) print(result);
    else {
      console.log(
        `${result.ok ? 'OK' : 'MISMATCH'} ${result.commit}: ${result.checked} files checked`
      );
      for (const m of result.mismatches) console.log(`  ${m.path}: ${m.reason}`);
    }
    if (!result.ok) process.exitCode = 1;
  });

commitCommand
  .command('remove')
  .description('Delete a pinned commit view (branch and worktree views are unaffected)')
  .argument('<rev>', 'Commit SHA (or revision resolving to one)')
  .option('--project <project>', 'Select a project')
  .action(async (rev: string, opts: CommonOptions) => {
    const { removeCommitView } = await import('../../core/commit-view/index.js');
    const commit = await withProject(opts, (target) => removeCommitView(target, rev));
    console.log(`Removed pinned view ${commit}`);
  });
