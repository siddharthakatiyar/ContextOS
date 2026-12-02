import { z } from 'zod';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBackup } from '../../backup/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';
import { backupSummary, sizeBytes } from './backup-summary.js';

const backupCreate: MaintenanceAction = {
  name: 'backup_create',
  kind: 'write',
  argsSchema: maintenanceArgs({ indexes: z.boolean().optional() }),
  summary: 'Save an online snapshot under the ContextOS state directory.',
  async run(ctx, args) {
    if (args.indexes !== undefined && typeof args.indexes !== 'boolean')
      throw new Error('args.indexes must be a boolean.');
    const backup = await createBackup({
      home: ctx.home,
      indexes: args.indexes as boolean | undefined,
      reuseIdentical: true
    });
    const sha256 = createHash('sha256')
      .update(fs.readFileSync(path.join(backup.directory, 'manifest.json')))
      .digest('hex');
    return {
      ...backupSummary(backup),
      sizeBytes: sizeBytes(backup),
      manifestSha256: sha256,
      ...(ctx.verbose ? { manifest: backup.manifest } : {})
    };
  }
};

export default backupCreate;
