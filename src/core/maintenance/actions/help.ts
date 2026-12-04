import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';

const help: MaintenanceAction = {
  name: 'help',
  kind: 'read',
  argsSchema: maintenanceArgs(),
  summary: 'List maintenance actions and one-line usage.',
  run(ctx) {
    return {
      actions: ctx.actions.map((action) => ({
        action: action.name,
        kind: action.kind,
        usage:
          action.name === 'task_rollback'
            ? 'ctx_maintain(action="task_rollback", args={"task_id":"..."})'
            : action.name === 'task_promote'
              ? 'ctx_maintain(action="task_promote", args={"task_id":"...","merge_commit":"<sha>"})'
              : action.name === 'group_assign'
                ? 'ctx_maintain(action="group_assign", args={"group":"...","add":["project"],"remove":["project"]})'
                : `ctx_maintain(action="${action.name}")`,
        summary: action.summary
      }))
    };
  }
};

export default help;
