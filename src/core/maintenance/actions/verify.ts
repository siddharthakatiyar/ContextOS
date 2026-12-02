import { verifyKnowledge } from '../../verify/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, limitArg } from '../args.js';
import {
  evidenceOutcomes,
  knowledgeScope,
  readStoredKnowledge,
  resultLimit,
  verificationScope
} from './verification-report.js';

const verify: MaintenanceAction = {
  name: 'verify',
  kind: 'read',
  argsSchema: maintenanceArgs({ limit: limitArg }),
  summary: 'Check evidence for saved knowledge in selected views.',
  async run(ctx, args) {
    const limit = resultLimit(ctx, args);
    const report = await verifyKnowledge({ scope: verificationScope(ctx), dryRun: true });
    // Prefer findings over successful checks while preserving stable engine order per outcome.
    const priorities = ['stale', 'unverifiable', 'deferred', 'evidence moved', 'still-valid'];
    const items = [...report.items].sort(
      (a, b) => priorities.indexOf(a.outcome) - priorities.indexOf(b.outcome)
    );
    return {
      dryRun: true,
      knowledgeScope: knowledgeScope(ctx),
      storedKnowledge: readStoredKnowledge(ctx),
      evidenceOutcomes: evidenceOutcomes(report),
      items: items.slice(0, limit),
      omittedItems: Math.max(0, items.length - limit),
      ...(ctx.verbose ? { outcomeCounts: report.counts } : {})
    };
  }
};
export default verify;
