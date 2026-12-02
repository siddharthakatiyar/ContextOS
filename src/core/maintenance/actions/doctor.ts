import { z } from 'zod';
import path from 'node:path';
import { collectDoctorReport, type DoctorCheck } from '../../../cli/commands/doctor.js';
import { DIAGNOSTIC_CLIENTS, type DiagnosticClient } from '../../../cli/utils/agent-diagnostics.js';
import type { StalenessSummary } from '../../verify/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';
import { knowledgeScope, storedKnowledge, verificationScope } from './verification-report.js';

const fixHints: Record<string, string> = {
  'agent-scope': 'Check the repository selector and registered checkout.',
  'agent-readiness': 'Check indexing progress with ctx_maintain status.',
  'agent-instructions': 'Check the discovered instruction paths and ContextOS guidance.',
  'agent-mcp-registration': 'Correct the ContextOS server registration in the client settings.',
  'agent-mcp-target': 'Align the client server target with the selected checkout.',
  'agent-permissions': 'Review the client’s ContextOS tool approval settings.',
  'mcp-config': 'Correct the malformed project MCP configuration.',
  'mcp-root': 'Set CONTEXTOS_REPO_ROOT to the selected checkout’s absolute path.',
  'mcp-version': 'Point the MCP server entry at the installed ContextOS script.',
  'daemon-pid': 'Restart the ContextOS MCP connection to refresh the daemon process.',
  'index-database': 'Use reindex_context to rebuild the affected view when needed.',
  'index-status': 'Address the reported indexing errors, then retry with reindex_context.',
  'knowledge-freshness': 'Run ctx_maintain verify, then review a verify_apply preview.'
};

function issue(check: DoctorCheck) {
  return {
    id: check.id,
    status: check.status,
    summary: check.summary,
    fixHint: fixHints[check.id.split(':')[0]] ?? 'Review the reported ContextOS configuration.'
  };
}

const doctor: MaintenanceAction = {
  name: 'doctor',
  kind: 'read',
  argsSchema: maintenanceArgs({
    client: z.enum(DIAGNOSTIC_CLIENTS).optional(),
    noninteractive: z.boolean().optional()
  }),
  summary: 'Diagnose local ContextOS health and show fixes.',
  async run(ctx, args) {
    const client = args.client as DiagnosticClient | undefined;
    if (client !== undefined && !DIAGNOSTIC_CLIENTS.includes(client))
      throw new Error('args.client must name a supported ContextOS client.');
    if (args.noninteractive !== undefined && typeof args.noninteractive !== 'boolean')
      throw new Error('args.noninteractive must be a boolean.');
    const view =
      ctx.scope.sources.find((source) => source.repoId === ctx.scope.activeRepoId) ??
      ctx.scope.sources[0];
    if (!view) throw new Error('doctor requires a selected ContextOS view.');
    const report = await collectDoctorReport({
      cwd: view.rootPath,
      homeDirectory: path.dirname(ctx.home),
      client,
      noninteractive: args.noninteractive === true,
      probeSocket: false,
      verificationScope: verificationScope(ctx),
      viewDatabasePath: view.dbPath
    });
    const freshness = report.checks.find((check) => check.id === 'knowledge-freshness');
    const details = freshness?.details as StalenessSummary | undefined;
    return {
      diagnosticViewId: view.repoId,
      knowledgeScope: knowledgeScope(ctx),
      storedKnowledge: details ? storedKnowledge(details) : null,
      daemonSocketProbe: 'skipped',
      summary: report.summary,
      issues: report.checks
        .filter((check) => check.status === 'fail' || check.status === 'warn')
        .map(issue),
      ...(ctx.verbose ? { report } : {})
    };
  }
};

export default doctor;
