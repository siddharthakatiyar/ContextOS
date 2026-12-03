import { z } from 'zod';
import { deleteByTask } from '../../knowledge/review.js';
import type { MaintenanceAction, MaintenanceArgs, MaintenanceContext } from '../types.js';
import { maintenanceArgs } from '../args.js';

function taskId(args: MaintenanceArgs): string {
  if (Object.hasOwn(args, 'include_user'))
    throw new Error('include_user is not supported by MCP; user decisions are always skipped.');
  if (typeof args.task_id !== 'string' || !args.task_id.trim())
    throw new Error('task_rollback requires args.task_id.');
  return args.task_id;
}

const taskRollback: MaintenanceAction = {
  name: 'task_rollback',
  kind: 'destructive',
  argsSchema: maintenanceArgs({
    task_id: z.string().refine((id) => id.trim().length > 0, 'Task ID is required.')
  }),
  summary: 'Preview then confirm deletion of one task’s non-user knowledge.',
  preview(ctx: MaintenanceContext, args: MaintenanceArgs) {
    const id = taskId(args);
    const result = deleteByTask(id, { scope: ctx.scope, home: ctx.home, dryRun: true });
    const affectedRecordIds = result.records.map((record) => record.id);
    return {
      affectedRecordIds,
      result: {
        taskId: id,
        count: result.count,
        skippedUserDecisions: result.skipped.length,
        ...(ctx.verbose
          ? {
              affectedIds: affectedRecordIds,
              skipped: result.skipped.map((record) => ({ id: record.id, reason: record.reason }))
            }
          : {})
      }
    };
  },
  run(ctx, args) {
    const id = taskId(args);
    const expectedIds = ctx.preview?.affectedRecordIds;
    if (!expectedIds) throw new Error('task_rollback requires a verified confirmation preview.');
    const result = deleteByTask(id, {
      scope: ctx.scope,
      home: ctx.home,
      expectedIds,
      reviewer: ctx.writeContext.author
    });
    return {
      taskId: id,
      count: result.count,
      skippedUserDecisions: result.skipped.length,
      ...(ctx.verbose
        ? {
            deleted: result.records,
            skipped: result.skipped.map((record) => ({ id: record.id, reason: record.reason }))
          }
        : {})
    };
  }
};

export default taskRollback;
