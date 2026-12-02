import type { MaintenanceAction } from '../types.js';

const help: MaintenanceAction = {
  name: 'help',
  kind: 'read',
  summary: 'List maintenance actions and one-line usage.',
  run(ctx) {
    return {
      actions: ctx.actions.map((action) => ({
        action: action.name,
        kind: action.kind,
        usage:
          action.name === 'task_rollback'
            ? 'ctx_maintain(action="task_rollback", args={"task_id":"..."})'
            : `ctx_maintain(action="${action.name}")`,
        summary: action.summary
      }))
    };
  }
};

export default help;
