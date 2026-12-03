import { listBackups } from '../../backup/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, limitArg } from '../args.js';
import { backupSummary } from './backup-summary.js';
import { resultLimit } from './verification-report.js';

const backupList: MaintenanceAction = {
  name: 'backup_list',
  kind: 'read',
  argsSchema: maintenanceArgs({ limit: limitArg }),
  summary: 'List backups in the ContextOS state directory.',
  run(ctx, args) {
    const limit = resultLimit(ctx, args);
    const backups = listBackups(ctx.home);
    return {
      total: backups.length,
      backups: backups.slice(0, limit).map((backup) => ({
        ...backupSummary(backup),
        ...(ctx.verbose ? { manifest: backup.manifest } : {})
      }))
    };
  }
};

export default backupList;
