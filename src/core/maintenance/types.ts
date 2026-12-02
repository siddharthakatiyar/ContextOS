import type { ContextOSConfig } from '../../config/types.js';
import type { RetrievalScope } from '../workspace/registry.js';
import type { KnowledgeWriteContext } from '../knowledge/write-context.js';
import type { ZodType } from 'zod';

/**
 * Action-module contract: export one MaintenanceAction from each action file and register it in
 * actions/index.ts. Actions receive the already-resolved ctx_review-compatible scope and the
 * current daemon context. Read actions must not mutate state; write actions must be safe to retry;
 * destructive actions must expose a preview whose affectedRecordIds are stable identifiers for
 * every record they may change. The framework binds that preview to a short-lived, one-use token
 * and passes the verified preview back on ctx.preview before run executes. File-producing actions
 * must write only below home/backups or home/exports and must reject arbitrary output paths from
 * agents. Never initialize or update ContextOS through an action; update checks are offline unless
 * explicitly requested and report the command for the user to run.
 */
export type MaintenanceActionKind = 'read' | 'write' | 'destructive';
export type MaintenanceArgs = Record<string, unknown>;

export interface MaintenancePreview {
  result: unknown;
  affectedRecordIds: string[];
  /** Optional fingerprints of the current rows and their intended changes. */
  stateDigest?: string;
}

export interface MaintenanceContext {
  home: string;
  scope: RetrievalScope;
  config: ContextOSConfig;
  writeContext: KnowledgeWriteContext;
  preview?: MaintenancePreview;
  verbose: boolean;
  actions: readonly Pick<MaintenanceAction, 'name' | 'kind' | 'summary'>[];
}

export interface MaintenanceAction {
  name: string;
  kind: MaintenanceActionKind;
  summary: string;
  argsSchema: ZodType<MaintenanceArgs>;
  preview?(
    ctx: MaintenanceContext,
    args: MaintenanceArgs
  ): MaintenancePreview | Promise<MaintenancePreview>;
  run(ctx: MaintenanceContext, args: MaintenanceArgs): unknown | Promise<unknown>;
}
