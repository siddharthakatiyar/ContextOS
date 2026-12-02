import fs from 'node:fs';
import path from 'node:path';
import { listBackups, type BackupManifest } from '../../backup/index.js';

export function backupSummary(backup: { directory: string; manifest: BackupManifest }) {
  return {
    id: path.basename(backup.directory),
    path: backup.directory,
    scope: backup.manifest.scope,
    completedAt: backup.manifest.completedAt,
    databases: backup.manifest.databases.length,
    indexes: backup.manifest.indexes
  };
}

export function selectBackup(home: string, id: unknown) {
  if (id !== undefined && (typeof id !== 'string' || !id || id !== path.basename(id)))
    throw new Error('args.id must be a backup ID from backup_list, or latest.');
  const backups = listBackups(home);
  const selected =
    id === undefined || id === 'latest'
      ? backups[0]
      : backups.find((backup) => path.basename(backup.directory) === id);
  if (!selected) throw new Error('No matching backup was found in the ContextOS state directory.');
  return selected;
}

export function sizeBytes(backup: { directory: string; manifest: BackupManifest }) {
  return ['manifest.json', ...backup.manifest.databases.map((db) => db.file)].reduce(
    (total, file) => total + fs.statSync(path.join(backup.directory, file)).size,
    0
  );
}
