import { z } from 'zod';
import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { promisify } from 'node:util';
import { getPackageVersion } from '../../../utils/version.js';
import { checkForUpdates } from '../../updater/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';

async function installedKind(home: string, version: string) {
  try {
    const { createUpgradeInstallPlan, findPackageRoot } =
      await import('../../../cli/commands/upgrade.js');
    const root = findPackageRoot(import.meta.dirname);
    // Source checkouts are identifiable without invoking npm.
    const local = createUpgradeInstallPlan(root, null, version, home);
    if (local.kind === 'source-checkout') return local.kind;
    try {
      const { stdout } = await promisify(execFile)(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        [
          'root',
          '-g',
          '--offline',
          '--no-update-notifier',
          '--logs-max=0',
          `--cache=${devNull}`,
          `--logs-dir=${devNull}`
        ],
        { cwd: home, timeout: 1500, shell: process.platform === 'win32' }
      );
      return createUpgradeInstallPlan(root, stdout.trim() || null, version, home).kind;
    } catch {
      return local.kind;
    }
  } catch {
    return 'unknown';
  }
}

const action: MaintenanceAction = {
  name: 'update_check',
  kind: 'read',
  argsSchema: maintenanceArgs({ check_registry: z.boolean().optional() }),
  summary: 'Report installed version and the contextos update command.',
  async run(ctx, args) {
    const installedVersion = getPackageVersion();
    const [installKind, registry] = await Promise.all([
      installedKind(ctx.home, installedVersion),
      args.check_registry === true ? checkForUpdates({ currentVersion: installedVersion }) : null
    ]);
    return {
      installedVersion,
      installKind,
      globalNpm: installKind === 'global-npm',
      clientsActive: true, // This request itself is an active MCP client.
      daemonActive: process.argv[2] === 'daemon' && process.argv[3] === 'start',
      command: 'contextos update',
      registryStatus: registry?.status ?? 'not_checked',
      ...(registry
        ? {
            latestVersion: registry.latestVersion ?? 'unknown',
            updateAvailable: registry.updateAvailable
          }
        : {}),
      ...(ctx.verbose && registry ? { checkedAt: registry.checkedAt } : {})
    };
  }
};

export default action;
