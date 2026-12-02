import type { ContextOSConfig } from '../../config/types.js';

export interface MutationPolicy {
  allowed: boolean;
  reason?: 'config_readonly' | 'environment_readonly';
}

/** Environment policy is a daemon-level hard override; config defaults to allowing mutations. */
export function maintenanceMutationPolicy(
  config: Pick<ContextOSConfig, 'maintenance'>,
  env: NodeJS.ProcessEnv = process.env
): MutationPolicy {
  if (env.CONTEXTOS_MAINTENANCE_READONLY === '1')
    return { allowed: false, reason: 'environment_readonly' };
  if (config.maintenance?.allowAgentMutations === false)
    return { allowed: false, reason: 'config_readonly' };
  return { allowed: true };
}
