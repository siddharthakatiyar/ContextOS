import {
  verifyKnowledgeWithPlan,
  type VerificationItem,
  type VerificationReport
} from '../../verify/index.js';
import type { MaintenanceAction, MaintenanceContext } from '../types.js';
import { maintenanceArgs, limitArg } from '../args.js';
import {
  evidenceOutcomes,
  knowledgeScope,
  resultLimit,
  verificationScope
} from './verification-report.js';

function output(
  ctx: MaintenanceContext,
  report: VerificationReport,
  affectedItems: VerificationItem[],
  limit: number
) {
  const counts = { markStale: 0, reverify: 0, flagNeedsReview: 0, refreshProposedEvidence: 0 };
  for (const item of affectedItems) {
    if (item.outcome === 'stale') counts.markStale++;
    else if (item.outcome === 'unverifiable') counts.flagNeedsReview++;
    else if (item.status === 'proposed') counts.refreshProposedEvidence++;
    else counts.reverify++;
  }
  return {
    dryRun: report.dryRun,
    knowledgeScope: knowledgeScope(ctx),
    evidenceOutcomes: evidenceOutcomes(report),
    changes: counts,
    affectedCount: affectedItems.length,
    items: affectedItems.slice(0, limit),
    omittedItems: Math.max(0, affectedItems.length - limit)
  };
}

const verifyApply: MaintenanceAction = {
  name: 'verify_apply',
  kind: 'destructive',
  argsSchema: maintenanceArgs({ limit: limitArg }),
  summary: 'Preview and confirm evidence verification changes.',
  async preview(ctx, args) {
    const limit = resultLimit(ctx, args);
    const { report, plan, affectedItems } = await verifyKnowledgeWithPlan({
      scope: verificationScope(ctx)
    });
    return { ...plan, result: output(ctx, report, affectedItems, limit) };
  },
  async run(ctx, args) {
    const limit = resultLimit(ctx, args);
    if (!ctx.preview?.stateDigest) throw new Error('verify_apply requires a confirmation preview.');
    const { report, affectedItems } = await verifyKnowledgeWithPlan(
      { scope: verificationScope(ctx) },
      { affectedRecordIds: ctx.preview.affectedRecordIds, stateDigest: ctx.preview.stateDigest }
    );
    return output(ctx, report, affectedItems, limit);
  }
};

export default verifyApply;
