import { z } from 'zod';
import { canonicalize, canonicalStringify } from '../../utils/canonical-json.js';
import { getContextOSHome } from '../../core/storage/database.js';
import { loadConfig } from '../../config/index.js';
import { resolveKnowledgeWriteContext } from '../../core/knowledge/write-context.js';
import {
  ConfirmationTokenService,
  digestRecordIds,
  canonicalJson,
  maintenanceActions,
  MaintenanceActionRegistry,
  type MaintenanceContext,
  type MaintenancePreview
} from '../../core/maintenance/index.js';
import { recordMaintenanceOperation } from '../../core/knowledge/audit.js';
import { VerificationStateChangedError } from '../../core/verify/index.js';
import type { WorkspaceKnowledgeContext } from '../tools/knowledge.js';
import {
  isMaintenanceActionUnavailable,
  MaintenanceActionNotAvailableError
} from '../../core/maintenance/actions/not-available.js';
import { maintenanceMutationPolicy } from '../../core/maintenance/policy.js';

const registry = new MaintenanceActionRegistry();
for (const action of maintenanceActions) registry.register(action);
// One random secret is retained for the lifetime of this daemon process.
const confirmationTokens = new ConfirmationTokenService();

function scopeKey(scope: MaintenanceContext['scope']): string {
  return canonicalJson({
    groupId: scope.groupId ?? scope.workspaceId ?? null,
    activeRepoId: scope.activeRepoId ?? null,
    repoIds: [...scope.repoIds].sort()
  });
}

function previewDigest(preview: MaintenancePreview): string {
  const ids = digestRecordIds(preview.affectedRecordIds);
  return preview.stateDigest === undefined ? ids : canonicalJson([ids, preview.stateDigest]);
}

function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value };
  return value as Record<string, unknown>;
}

function response(value: Record<string, unknown>, verbose: boolean, isError = false) {
  return {
    content: verbose ? [{ type: 'text' as const, text: canonicalStringify(value) }] : [],
    structuredContent: canonicalize(value),
    ...(isError ? { isError: true } : {})
  };
}

function errorCode(error: unknown): string {
  if (error instanceof MaintenanceActionNotAvailableError) return error.code;
  return 'maintenance_error';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOutputLocationKey(key: string): boolean {
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2');
  return /(?:^|[^a-z0-9])(?:out|path|file|dir|output|destination)(?:$|[^a-z0-9])/i.test(words);
}

function tokenErrorReason(reason: string): string {
  const messages: Record<string, string> = {
    invalid_token: 'Confirmation token is invalid.',
    expired: 'Confirmation token expired; request a fresh preview.',
    used: 'Confirmation token was already used; request a fresh preview.',
    wrong_action: 'Confirmation token is for a different action.',
    args_mismatch: 'Action arguments changed; request a fresh preview.',
    scope_mismatch: 'Selected scope changed; request a fresh preview.',
    state_changed: 'Affected records changed after preview; a fresh preview is included.'
  };
  return messages[reason] ?? 'Confirmation token could not be validated.';
}

export default function register(c: WorkspaceKnowledgeContext): void {
  const input = {
    ...c.selectors,
    action: z.enum([
      'help',
      'status',
      'task_list',
      'task_rollback',
      'task_promote',
      'verify',
      'verify_apply',
      'doctor',
      'backup_create',
      'backup_list',
      'backup_verify',
      'backup_restore_preview',
      'infra_list',
      'infra_import',
      'export_knowledge',
      'update_check',
      'group_assign'
    ]),
    args: z.record(z.string(), z.unknown()).optional().default({}),
    confirm_token: z.string().optional(),
    verbose: z.boolean().optional().default(false)
  };
  c.server.registerTool(
    'ctx_maintain',
    {
      description:
        "Run ContextOS maintenance. Start with action=status, or action=help for each action's kind and args. Read-only: status, task_list, verify, doctor, backup_list, backup_verify, backup_restore_preview, infra_list, update_check. Writes: backup_create, export_knowledge, infra_import. Destructive: task_rollback, task_promote (experimental: re-verify a task's proposed knowledge against the commit that merged it and promote what still holds to project scope; args {task_id, merge_commit}; refused unless the daemon runs with CONTEXTOS_ALLOW_AGENT_REVIEW=1), verify_apply, group_assign (experimental: create a group and add or remove already-registered projects by name or ID; args {group, add?, remove?}). A destructive call first returns a dry-run preview and a one-use confirmToken; show the preview to the user, get their explicit approval, then repeat the identical call with confirm_token. Never approve on the user's behalf: the token proves the preview is current, not that a person approved it. Output locations cannot be chosen (keys such as path, file, dir, out are rejected). Mutations can be disabled with CONTEXTOS_MAINTENANCE_READONLY=1 or maintenance.allowAgentMutations=false. Action-specific parameters go in args.",
      // Keep unrecognized keys so the handler can return a structured invalid_args error.
      inputSchema: z.looseObject(input)
    },
    async (raw) => {
      const { verbose, action: actionName } = raw;
      try {
        const action = registry.get(actionName);
        const extraKeys = Object.keys(raw).filter((key) => !Object.hasOwn(input, key));
        const locationKey = [...extraKeys, ...Object.keys(raw.args)].find(isOutputLocationKey);
        if (locationKey)
          return response(
            { error: 'invalid_args', message: 'ContextOS agents cannot choose output locations.' },
            verbose,
            true
          );
        if (extraKeys.length)
          return response(
            { error: 'invalid_args', message: `Unknown tool arguments: ${extraKeys.join(', ')}.` },
            verbose,
            true
          );
        const parsedArgs = action.argsSchema.safeParse(raw.args);
        if (!parsedArgs.success)
          return response(
            {
              error: 'invalid_args',
              message: parsedArgs.error.issues
                .map((issue) => `${['args', ...issue.path].join('.')}: ${issue.message}`)
                .join(' ')
            },
            verbose,
            true
          );
        const args = parsedArgs.data;
        if (isMaintenanceActionUnavailable(action))
          throw new MaintenanceActionNotAvailableError(action.name);
        const scope = c.scopeFor(raw as Record<string, unknown>);
        const selected =
          scope.sources.find((source) => source.repoId === scope.activeRepoId) ?? scope.sources[0];
        const config = loadConfig({ cwd: selected?.rootPath, forceReload: true });
        const clientName = c.server.server?.getClientVersion()?.name;
        const writeContext = resolveKnowledgeWriteContext({
          author: typeof args.author === 'string' ? args.author : undefined,
          taskId: typeof args.task_id === 'string' ? args.task_id : undefined,
          model: typeof args.model === 'string' ? args.model : undefined
        });
        writeContext.author ??= clientName ?? 'mcp-client';
        const baseContext: MaintenanceContext = {
          home: getContextOSHome(),
          scope,
          config,
          writeContext,
          verbose,
          actions: registry.list().map(({ name, kind, summary }) => ({ name, kind, summary }))
        };

        if (action.kind === 'destructive') {
          const policy = maintenanceMutationPolicy(config);
          if (!raw.confirm_token) {
            const preview = (await action.preview!(baseContext, args)) as MaintenancePreview;
            const output = objectValue(preview.result);
            if (!policy.allowed)
              return response(
                { preview: true, ...output, mutationsAllowed: false, policyReason: policy.reason },
                verbose
              );
            const confirmToken = confirmationTokens.issue({
              action: action.name,
              args: { args, verbose },
              scope: scopeKey(scope),
              digest: previewDigest(preview)
            });
            return response({ preview: true, ...output, confirmToken }, verbose);
          }
          if (!policy.allowed)
            return response(
              {
                error: 'mutations_disabled',
                message: 'Maintenance mutations are disabled by policy.',
                policyReason: policy.reason
              },
              verbose,
              true
            );

          const preview = (await action.preview!(baseContext, args)) as MaintenancePreview;
          const expected = {
            action: action.name,
            args: { args, verbose },
            scope: scopeKey(scope),
            digest: previewDigest(preview)
          };
          const checked = confirmationTokens.consume(String(raw.confirm_token), expected);
          if (!checked.ok) {
            const output = objectValue(preview.result);
            const changed = checked.reason === 'state_changed';
            const confirmToken = changed ? confirmationTokens.issue(expected) : undefined;
            return response(
              {
                error: checked.reason,
                message: tokenErrorReason(checked.reason),
                ...(changed ? { preview: true, ...output, confirmToken } : {})
              },
              verbose,
              true
            );
          }

          const context: MaintenanceContext = { ...baseContext, preview };
          recordMaintenanceOperation(action.name, writeContext, context.home);
          try {
            return response(objectValue(await action.run(context, args)), verbose);
          } catch (error) {
            if (
              error instanceof VerificationStateChangedError ||
              errorMessage(error).includes('Task writes changed after preview')
            ) {
              const refreshed = (await action.preview!(baseContext, args)) as MaintenancePreview;
              const nextToken = confirmationTokens.issue({
                action: action.name,
                args: { args, verbose },
                scope: scopeKey(scope),
                digest: previewDigest(refreshed)
              });
              return response(
                {
                  error: 'state_changed',
                  message: tokenErrorReason('state_changed'),
                  preview: true,
                  ...objectValue(refreshed.result),
                  confirmToken: nextToken
                },
                verbose,
                true
              );
            }
            throw error;
          }
        }

        if (action.kind === 'write' && !maintenanceMutationPolicy(config).allowed) {
          const policy = maintenanceMutationPolicy(config);
          return response(
            {
              error: 'mutations_disabled',
              message: 'Maintenance mutations are disabled by policy.',
              policyReason: policy.reason
            },
            verbose,
            true
          );
        }
        if (action.kind === 'write')
          recordMaintenanceOperation(action.name, writeContext, baseContext.home);
        return response(objectValue(await action.run(baseContext, args)), verbose);
      } catch (error) {
        const code = errorCode(error);
        return response({ error: code, message: errorMessage(error) }, verbose, true);
      }
    }
  );
}
