import fs from 'node:fs';
import path from 'node:path';
import { verifyKnowledge } from '../../verify/index.js';
import { listBackups } from '../../backup/index.js';
import { getPackageVersion } from '../../../utils/version.js';
import { maintenanceMutationPolicy } from '../policy.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';
import {
  evidenceOutcomes,
  knowledgeScope,
  readStoredKnowledge,
  verificationScope
} from './verification-report.js';

const status: MaintenanceAction = {
  name: 'status',
  kind: 'read',
  argsSchema: maintenanceArgs(),
  summary: 'Show verification, review, backup, graph and index readiness.',
  async run(ctx) {
    const graphPath = path.join(ctx.home, 'graph.db');
    const stored = readStoredKnowledge(ctx);
    const outcomes = evidenceOutcomes(
      await verifyKnowledge({ scope: verificationScope(ctx), dryRun: true })
    );
    const backup = listBackups(ctx.home)[0];
    const backupAt = backup ? Date.parse(backup.manifest.completedAt) : NaN;
    const indexesReady = ctx.scope.sources.filter(
      (source) => source.state === 'ready' && fs.existsSync(source.dbPath)
    ).length;
    return {
      lastVerifySweepAt: stored.lastSweepAt,
      staleCount: outcomes.stale,
      unverifiableCount: outcomes.unverifiable,
      proposedAwaitingReviewCount: stored.byStatus.proposed,
      knowledgeScope: knowledgeScope(ctx),
      storedKnowledge: stored,
      evidenceOutcomes: outcomes,
      lastBackup: backup
        ? {
            completedAt: backup.manifest.completedAt,
            ageMs: Number.isFinite(backupAt) ? Math.max(0, Date.now() - backupAt) : null
          }
        : null,
      graph: fs.existsSync(graphPath) ? 'ready' : 'missing',
      indexes: { ready: indexesReady, selected: ctx.scope.sources.length },
      installedVersion: getPackageVersion(),
      mutationsAllowed: maintenanceMutationPolicy(ctx.config).allowed
    };
  }
};

export default status;
