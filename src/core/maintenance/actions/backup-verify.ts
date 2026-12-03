import { verifyBackup } from '../../backup/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, backupIdArg, limitArg } from '../args.js';
import { backupSummary, selectBackup } from './backup-summary.js';
import { resultLimit } from './verification-report.js';

const backupVerify: MaintenanceAction = {
  name: 'backup_verify',
  kind: 'read',
  argsSchema: maintenanceArgs({ id: backupIdArg, limit: limitArg }),
  summary: 'Check a saved backup’s checksums and SQLite integrity.',
  run(ctx, args) {
    const limit = resultLimit(ctx, args);
    const backup = selectBackup(ctx.home, args.id);
    const { ok, errors, manifest } = verifyBackup(backup.directory);
    return {
      ...backupSummary(backup),
      ok,
      errorCount: errors.length,
      errors: errors.slice(0, limit),
      ...(ctx.verbose ? { manifest } : {})
    };
  }
};

export default backupVerify;
