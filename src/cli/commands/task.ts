import { Command } from 'commander';
import { printTable } from '../utils/table.js';
import { deleteByTask, listTasks, reviewScope } from '../../core/knowledge/review.js';
import { promoteOnMerge } from '../../core/knowledge/promote-on-merge.js';
export const taskCommand = new Command('task').description(
  'Inspect task writes and roll them back'
);
const scope = (c: Command) =>
  c
    .option('--scope <selector>', 'Select repository, project, group or all')
    .option('--json', 'Print JSON');
function run(action: () => void) {
  try {
    action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
scope(taskCommand.command('list')).action((o: { scope?: string; json?: boolean }) =>
  run(() => {
    const rows = listTasks({ scope: reviewScope(o.scope) });
    if (o.json) console.log(JSON.stringify(rows, null, 2));
    else
      printTable(
        ['TASK', 'STATUS', 'AUTHOR', 'COUNT'],
        rows.map((r) => [
          r.taskId,
          Object.keys(r.statuses).join(', '),
          r.authors.join(', '),
          r.count
        ])
      );
  })
);
scope(
  taskCommand
    .command('rollback <taskId>')
    .option('--dry-run')
    .option('--include-user', 'Also delete user decisions')
    .option('--yes', 'Confirm deletion of the printed records')
).action(
  (
    id: string,
    o: {
      scope?: string;
      dryRun?: boolean;
      yes?: boolean;
      json?: boolean;
      includeUser?: boolean;
    }
  ) =>
    run(() => {
      const options = { scope: reviewScope(o.scope), includeUser: o.includeUser };
      const preview = deleteByTask(id, { ...options, dryRun: true });
      // Emit the exact preview before consent checking or mutation. JSON mode
      // streams one object so stdout remains parseable after success or failure.
      if (o.json) process.stdout.write(`{"preview":${JSON.stringify(preview)}`);
      else console.log(JSON.stringify(preview, null, 2));
      try {
        if (o.dryRun || !o.yes) {
          if (o.json) console.log(',"dryRun":true}');
          else console.log('dry run — re-run with --yes to delete');
          return;
        }
        const result = deleteByTask(id, {
          ...options,
          expectedIds: preview.records.map((r) => r.id)
        });
        if (o.json) console.log(`,"result":${JSON.stringify(result)}}`);
        else console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        if (o.json)
          console.log(
            `,"error":${JSON.stringify(error instanceof Error ? error.message : String(error))}}`
          );
        throw error;
      }
    })
);
scope(
  taskCommand
    .command('promote <taskId>')
    .description(
      'Experimental: re-verify a task’s proposed knowledge against its merge commit and promote what still holds to project scope'
    )
    .requiredOption(
      '--merge-commit <rev>',
      'Commit that merged the task (a registered view must be at it)'
    )
    .option('--dry-run', 'Verify and report without writing')
    .option(
      '--expired-grace-hours <n>',
      'Also consider task records that expired at most n hours ago (default and effective maximum 168; 0 disables)'
    )
    .option('--yes', 'Apply the promotion (without it the command only previews)')
).action(
  (
    id: string,
    o: {
      scope?: string;
      mergeCommit: string;
      expiredGraceHours?: string;
      dryRun?: boolean;
      yes?: boolean;
      json?: boolean;
    }
  ) =>
    run(() => {
      const apply = Boolean(o.yes) && !o.dryRun;
      const base = {
        taskId: id,
        mergeCommit: o.mergeCommit,
        scope: reviewScope(o.scope),
        ...(o.expiredGraceHours !== undefined
          ? { expiredGraceHours: Number(o.expiredGraceHours) }
          : {})
      };
      const preview = promoteOnMerge({ ...base, dryRun: true });
      const report = apply
        ? promoteOnMerge({ ...base, expectedIds: preview.promoted.map((p) => p.id) })
        : preview;
      if (o.json) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(JSON.stringify(report, null, 2));
        if (!apply) console.log('dry run — re-run with --yes to promote');
      }
    })
);
