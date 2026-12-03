import fs from 'node:fs';
import { restoreBackup } from '../../backup/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, backupIdArg, limitArg } from '../args.js';
import { backupSummary, selectBackup } from './backup-summary.js';
import { resultLimit } from './verification-report.js';

function shellPath(value: string) {
  return /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

const backupRestorePreview: MaintenanceAction = {
  name: 'backup_restore_preview',
  kind: 'read',
  argsSchema: maintenanceArgs({ id: backupIdArg, limit: limitArg }),
  summary: 'Inspect restore destinations and show the offline restore command.',
  async run(ctx, args) {
    const limit = resultLimit(ctx, args);
    const backup = selectBackup(ctx.home, args.id);
    const preview = await restoreBackup(backup.directory, { home: ctx.home, dryRun: true });
    const destinations = preview.files.map((file, index) => ({
      path: file,
      kind: backup.manifest.databases[index].kind,
      operation: fs.existsSync(file) ? 'replace' : 'create'
    }));
    return {
      ...backupSummary(backup),
      dryRun: preview.dryRun,
      requiresDaemonStopped: true,
      note: 'Stop the ContextOS daemon and indexers before running the restore command.',
      command: `contextos backup restore ${shellPath(backup.directory)}`,
      destinations: destinations.slice(0, limit),
      omittedDestinations: Math.max(0, destinations.length - limit)
    };
  }
};

export default backupRestorePreview;
