import { listTasks } from '../../knowledge/review.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, paginationArgs } from '../args.js';

const taskList: MaintenanceAction = {
  name: 'task_list',
  kind: 'read',
  argsSchema: maintenanceArgs(paginationArgs),
  summary: 'List task IDs and counts for saved knowledge.',
  run(ctx, args) {
    const tasks = listTasks({ scope: ctx.scope, home: ctx.home });
    const requestedLimit = args.limit;
    const limit =
      typeof requestedLimit === 'number' && Number.isSafeInteger(requestedLimit)
        ? Math.min(100, Math.max(1, requestedLimit))
        : 20;
    const requestedOffset = args.offset;
    const offset =
      typeof requestedOffset === 'number' && Number.isSafeInteger(requestedOffset)
        ? Math.max(0, requestedOffset)
        : 0;
    return {
      total: tasks.length,
      tasks: tasks.slice(offset, offset + limit).map((task) =>
        ctx.verbose
          ? task
          : {
              taskId: task.taskId,
              count: task.count,
              statuses: task.statuses,
              firstAt: task.firstAt,
              lastAt: task.lastAt
            }
      ),
      nextOffset: offset + limit < tasks.length ? offset + limit : null
    };
  }
};

export default taskList;
