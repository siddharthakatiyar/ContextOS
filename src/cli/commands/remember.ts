import { Command } from 'commander';
import { proposeFact } from '../../core/knowledge/propose.js';
import type { ScopeSelectors } from '../../core/workspace/registry.js';

interface Options {
  project?: string;
  view?: string;
  level?: string;
  category?: string;
  text?: string;
  proposed?: boolean;
  author?: string;
  taskId?: string;
  model?: string;
  evidence?: string[];
  json?: boolean;
}

export const rememberCommand = new Command('remember')
  .description(
    'Propose a fact for human review (agents and tools). Always saved as proposed; accept it with `contextos review accept`'
  )
  .option('--project <selector>', 'Project name, path or id (default: the project in the cwd)')
  .option('--view <id>', 'Exact view (branch/worktree) id; default: the active view of the project')
  .option('--level <level>', 'project (default) or view', 'project')
  .option('--category <category>', 'Fact category, for example lesson', 'general')
  .option('--text <text>', 'The fact text (default: standard input)')
  .option('--proposed', 'Required acknowledgement: the fact is saved as proposed, never verified')
  .option('--author <author>', 'Who is writing (default: CONTEXTOS_AUTHOR)')
  .option('--task-id <id>', 'Task the fact came from (default: CONTEXTOS_TASK_ID)')
  .option('--model <model>', 'Model that wrote it (default: CONTEXTOS_MODEL)')
  .option(
    '--evidence <chunk-ref>',
    'Qualified chunk reference in the selected view; repeatable. Optional',
    (value: string, previous: string[] = []) => [...previous, value]
  )
  .option('--json', 'Print JSON')
  .action(async (o: Options) => {
    try {
      if (!o.proposed)
        throw new Error(
          'contextos remember only writes proposals: pass --proposed. Verified knowledge is created by review, not by this command.'
        );
      if (o.project && o.view) throw new Error('Use --project or --view, not both.');
      if (o.level !== 'project' && o.level !== 'view')
        throw new Error('--level must be project or view.');
      let text = o.text;
      if (text === undefined && !process.stdin.isTTY) {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        text = Buffer.concat(chunks).toString('utf8');
      }
      if (!text?.trim()) throw new Error('Provide the fact with --text or on standard input.');
      const scope: ScopeSelectors = o.view
        ? { repo: [o.view] }
        : o.project
          ? { project: [o.project] }
          : {};
      const result = proposeFact({
        content: text,
        category: o.category,
        scope,
        level: o.level,
        author: o.author,
        taskId: o.taskId,
        model: o.model,
        evidence: o.evidence
      });
      if (o.json) console.log(JSON.stringify(result, null, 2));
      else
        console.log(
          `${result.existing ? 'Already proposed' : 'Proposed'} ${result.id} (${result.scope} scope, ${result.evidence} evidence). Review: contextos review list --status proposed`
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (o.json) console.log(JSON.stringify({ error: message }));
      else console.error(message);
      process.exitCode = 1;
    }
  });
