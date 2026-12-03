import {
  getStalenessSummary,
  type StalenessSummary,
  type VerificationReport
} from '../../verify/index.js';
import type { MaintenanceArgs, MaintenanceContext } from '../types.js';

export function verificationScope(ctx: MaintenanceContext) {
  return { home: ctx.home, viewIds: ctx.scope.repoIds };
}

export function knowledgeScope(ctx: MaintenanceContext) {
  return {
    groupId: ctx.scope.groupId ?? ctx.scope.workspaceId ?? null,
    viewIds: ctx.scope.repoIds,
    records: 'facts and links touching selected views, plus legacy facts in those views'
  };
}

export function storedKnowledge(freshness: StalenessSummary) {
  return {
    total: freshness.total,
    byStatus: freshness.byStatus,
    needsReview: freshness.needsReview,
    lastSweepAt: freshness.lastSweepAt,
    sweepOverdue: freshness.sweepOverdue
  };
}

export function readStoredKnowledge(ctx: MaintenanceContext) {
  return storedKnowledge(getStalenessSummary(verificationScope(ctx)));
}

export function resultLimit(ctx: MaintenanceContext, args: MaintenanceArgs): number {
  if (args.limit === undefined) return ctx.verbose ? Infinity : 10;
  const limit = args.limit;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)
    throw new Error('args.limit must be a non-negative integer.');
  return limit;
}

export function evidenceOutcomes(report: VerificationReport) {
  const needsReview = report.items.filter(
    (item) => item.outcome === 'unverifiable' && item.reason !== undefined
  ).length;
  return {
    checked: report.checked,
    valid: report.counts['still-valid'] + report.counts['evidence moved'],
    stale: report.counts.stale,
    unverifiable: report.counts.unverifiable - needsReview,
    needsReview,
    deferred: report.counts.deferred
  };
}
