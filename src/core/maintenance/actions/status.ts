import fs from 'node:fs';
import path from 'node:path';
import { getStalenessSummary, verifyKnowledge } from '../../verify/index.js';
import { listKnowledge } from '../../knowledge/review.js';
import { listBackups } from '../../backup/index.js';
import { getPackageVersion } from '../../../utils/version.js';
import { maintenanceMutationPolicy } from '../policy.js';
import type { MaintenanceAction } from '../types.js';

const status: MaintenanceAction = {
  name: 'status',
  kind: 'read',
  summary: 'Show verification, review, backup, graph and index readiness.',
  async run(ctx) {
    const graphPath = path.join(ctx.home, 'graph.db');
    let lastVerifySweepAt: number | null = null;
    let staleCount = 0;
    let unverifiableCount = 0;
    if (fs.existsSync(graphPath)) {
      const selected = { home: ctx.home, viewIds: ctx.scope.repoIds };
      const freshness = getStalenessSummary(selected);
      const sweep = await verifyKnowledge({ scope: selected, dryRun: true });
      lastVerifySweepAt = freshness.lastSweepAt;
      staleCount = sweep.counts.stale;
      unverifiableCount = sweep.counts.unverifiable;
    }
    const proposedAwaitingReviewCount = listKnowledge({
      scope: ctx.scope,
      home: ctx.home,
      status: 'proposed'
    }).length;
    const backup = listBackups(ctx.home)[0];
    const backupAt = backup ? Date.parse(backup.manifest.completedAt) : NaN;
    const indexesReady = ctx.scope.sources.filter(
      (source) => source.state === 'ready' && fs.existsSync(source.dbPath)
    ).length;
    return {
      lastVerifySweepAt,
      staleCount,
      unverifiableCount,
      proposedAwaitingReviewCount,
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
