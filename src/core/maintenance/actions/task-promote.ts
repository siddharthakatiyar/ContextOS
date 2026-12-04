import { z } from 'zod';
import {
  isPromotionAllowedForAgents,
  promoteOnMerge,
  type PromoteOnMergeReport
} from '../../knowledge/promote-on-merge.js';
import type { MaintenanceAction, MaintenanceArgs, MaintenanceContext } from '../types.js';
import { limitArg, maintenanceArgs } from '../args.js';

function parse(args: MaintenanceArgs) {
  if (typeof args.task_id !== 'string' || !args.task_id.trim())
    throw new Error('task_promote requires args.task_id.');
  if (typeof args.merge_commit !== 'string' || !args.merge_commit.trim())
    throw new Error('task_promote requires args.merge_commit.');
  return { taskId: args.task_id, mergeCommit: args.merge_commit };
}

function output(ctx: MaintenanceContext, report: PromoteOnMergeReport, limit: number) {
  const cap = <T>(items: T[]) => items.slice(0, limit);
  return {
    taskId: report.taskId,
    mergeCommit: report.mergeCommit,
    targetViewId: report.targetViewId,
    dryRun: report.dryRun,
    promotedCount: report.promoted.length,
    droppedCount: report.dropped.length,
    skippedCount: report.skipped.length,
    alreadyPromoted: report.alreadyPromoted,
    promoted: cap(report.promoted),
    dropped: cap(report.dropped),
    skipped: cap(report.skipped),
    ...(ctx.verbose ? {} : { omitted: Math.max(0, report.promoted.length - limit) })
  };
}

function limitOf(ctx: MaintenanceContext, args: MaintenanceArgs): number {
  if (args.limit === undefined) return ctx.verbose ? Infinity : 10;
  return args.limit as number;
}

const taskPromote: MaintenanceAction = {
  name: 'task_promote',
  kind: 'destructive',
  argsSchema: maintenanceArgs({
    task_id: z.string().refine((id) => id.trim().length > 0, 'Task ID is required.'),
    merge_commit: z.string().refine((rev) => rev.trim().length > 0, 'Merge commit is required.'),
    limit: limitArg
  }),
  summary:
    'Experimental. Preview then confirm promoting a task’s proposed knowledge to project scope after its merge; requires CONTEXTOS_ALLOW_AGENT_REVIEW=1 on the daemon.',
  preview(ctx, args) {
    const input = parse(args);
    const report = promoteOnMerge({
      ...input,
      scope: ctx.scope,
      home: ctx.home,
      reviewer: ctx.writeContext.author,
      dryRun: true
    });
    return {
      affectedRecordIds: report.promoted.map((item) => item.id),
      result: {
        ...output(ctx, report, limitOf(ctx, args)),
        promotionAllowed: isPromotionAllowedForAgents(),
        ...(isPromotionAllowedForAgents()
          ? {}
          : { policyReason: 'agent_review_disabled (set CONTEXTOS_ALLOW_AGENT_REVIEW=1)' })
      }
    };
  },
  run(ctx, args) {
    if (!isPromotionAllowedForAgents())
      throw new Error(
        'Agent review mutations are disabled. Set CONTEXTOS_ALLOW_AGENT_REVIEW=1 to allow task_promote.'
      );
    const expectedIds = ctx.preview?.affectedRecordIds;
    if (!expectedIds) throw new Error('task_promote requires a verified confirmation preview.');
    const report = promoteOnMerge({
      ...parse(args),
      scope: ctx.scope,
      home: ctx.home,
      reviewer: ctx.writeContext.author,
      expectedIds
    });
    return output(ctx, report, limitOf(ctx, args));
  }
};

export default taskPromote;
