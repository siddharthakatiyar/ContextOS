import type { MaintenanceAction } from './types.js';

export class MaintenanceActionRegistry {
  private readonly actions = new Map<string, MaintenanceAction>();

  register(action: MaintenanceAction): void {
    if (!/^[a-z][a-z0-9_]*$/.test(action.name))
      throw new Error(`Invalid maintenance action name: ${action.name}`);
    if (this.actions.has(action.name))
      throw new Error(`Duplicate maintenance action: ${action.name}`);
    if (action.kind === 'destructive' && !action.preview)
      throw new Error(`Destructive action ${action.name} must provide a preview.`);
    this.actions.set(action.name, action);
  }

  get(name: string): MaintenanceAction {
    const action = this.actions.get(name);
    if (!action) throw new Error(`Unknown maintenance action: ${name}`);
    return action;
  }

  list(): MaintenanceAction[] {
    return [...this.actions.values()];
  }
}
