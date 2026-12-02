import type { MaintenanceAction, MaintenanceActionKind } from '../types.js';

export class MaintenanceActionNotAvailableError extends Error {
  readonly code = 'not_available_yet';

  constructor(action: string) {
    super(`Maintenance action '${action}' is not available yet.`);
    this.name = 'MaintenanceActionNotAvailableError';
  }
}

const unavailableActions = new WeakSet<MaintenanceAction>();

export function isMaintenanceActionUnavailable(action: MaintenanceAction): boolean {
  return unavailableActions.has(action);
}

export function notAvailableAction(
  name: string,
  kind: MaintenanceActionKind,
  summary: string
): MaintenanceAction {
  const action: MaintenanceAction = {
    name,
    kind,
    summary,
    ...(kind === 'destructive'
      ? {
          preview() {
            throw new MaintenanceActionNotAvailableError(name);
          }
        }
      : {}),
    run() {
      throw new MaintenanceActionNotAvailableError(name);
    }
  };
  unavailableActions.add(action);
  return action;
}
