import { DocPage } from '@/components/docs/doc-page';
import { buildMetadata } from '@/lib/seo';
import Link from 'next/link';

const path = '/docs/reference/mcp';
const description = 'Run routine ContextOS maintenance from your coding agent.';
export const metadata = buildMetadata({ title: 'MCP Tools', description, path });

const actions = [
  ['help', 'read', 'List maintenance actions and their kinds.'],
  ['status', 'read', 'Show index readiness, knowledge health, backup age and maintenance policy.'],
  ['task_list', 'read', 'List tasks with saved knowledge counts.'],
  [
    'task_rollback',
    'destructive',
    'Remove a task’s saved knowledge while preserving user decisions.'
  ],
  [
    'task_promote',
    'destructive',
    'Experimental: promote a merged task’s still-valid knowledge to project scope.'
  ],
  ['verify', 'read', 'Check saved knowledge against current evidence.'],
  ['verify_apply', 'destructive', 'Persist evidence verification changes.'],
  ['doctor', 'read', 'Inspect ContextOS health and get repair guidance.'],
  ['backup_create', 'write', 'Create a backup in the state directory’s backups/ folder.'],
  ['backup_list', 'read', 'List available ContextOS backups.'],
  ['backup_verify', 'read', 'Check a backup’s integrity.'],
  ['backup_restore_preview', 'read', 'Preview a restore and return the exact CLI command.'],
  ['infra_list', 'read', 'List imported infrastructure knowledge.'],
  ['infra_import', 'write', 'Import deterministic infrastructure facts and links.'],
  ['export_knowledge', 'write', 'Export saved knowledge in the state directory’s exports/ folder.'],
  ['update_check', 'read', 'Report the installed version and update command.'],
  [
    'group_assign',
    'destructive',
    'Experimental: create a group and add or remove registered projects.'
  ]
] as const;

export default function McpToolsDocs() {
  return (
    <DocPage
      title="MCP Tools"
      description={description}
      prev={{ title: 'CLI Commands', href: '/docs/reference/cli' }}
      next={{ title: 'Configuration', href: '/docs/reference/configuration' }}
    >
      <h2 id="ctx-maintain">
        <code>ctx_maintain</code>
      </h2>
      <p>
        After <code>contextos init</code>, start with the <code>status</code> action. Pass
        action-specific arguments in <code>args</code>. Scope selectors match{' '}
        <code>ctx_review</code> and <code>ctx_impact</code>, including <code>group</code>,{' '}
        <code>project</code>, <code>worktree</code>, <code>branch</code> and{' '}
        <code>all_worktrees</code>. Responses are compact by default. Pass{' '}
        <code>verbose: true</code> for details.
      </p>
      <pre>
        <code className="language-json">{'{"action":"status","project":"backend"}'}</code>
      </pre>
      <div className="overflow-x-auto">
        <table>
          <thead>
            <tr>
              <th scope="col">Action</th>
              <th scope="col">Kind</th>
              <th scope="col">Description</th>
            </tr>
          </thead>
          <tbody>
            {actions.map(([action, kind, summary]) => (
              <tr key={action}>
                <th scope="row">
                  <code>{action}</code>
                </th>
                <td>{kind}</td>
                <td>{summary}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Confirm destructive actions</h3>
      <ol>
        <li>
          Call the action without a token to get a dry-run preview. For <code>task_rollback</code>,
          pass the task ID in <code>args.task_id</code>. Review the preview with the user.
        </li>
        <li>
          After approval, repeat the same call with the returned <code>confirmToken</code> in{' '}
          <code>confirm_token</code>, keeping the arguments, scope and verbosity the same.
        </li>
      </ol>
      <p>
        A token can be used once within 10 minutes on the daemon that issued it. If the affected
        record IDs or the evidence verification plan change, the tool refuses execution and returns
        a fresh preview. Task rollback reports skipped user decisions.
      </p>
      <p>
        Write actions require no token. Write and destructive executions are audited with the
        resolved author, task and model when available. See{' '}
        <Link href="/docs/reference/configuration#agent-maintenance">
          agent maintenance configuration
        </Link>{' '}
        for read-only mode.
      </p>
      <h3 id="group-assign">
        Manage groups with <code>group_assign</code> (experimental)
      </h3>
      <p>
        <code>group_assign</code> creates a group and adds or removes projects, with the same
        preview and one-use token flow as other destructive actions. Pass <code>args</code> as{' '}
        <code>{'{"group":"backend","add":["api"],"remove":["old-api"]}'}</code>. Projects are named
        by project name or ID and must already be registered; agents cannot register new paths, so
        use <code>contextos group add</code> for that. Removing a project keeps its indexes and
        knowledge. It follows the maintenance read-only policy.
      </p>
      <h3>CLI-only operations</h3>
      <p>
        Initialization, updates and actual backup restores use the CLI. <code>update_check</code>{' '}
        reports the installed version and <code>contextos update</code>. It contacts the registry
        only when <code>args.check_registry</code> is <code>true</code>.{' '}
        <code>backup_restore_preview</code> returns the exact restore command. Stop the daemon
        before restoring.
      </p>
    </DocPage>
  );
}
