import { Command } from 'commander';
import { WorkspaceRegistry } from '../../core/workspace/registry.js';
import { refreshWorkspaceDaemon } from '../../core/workspace/daemon.js';
import { initializeProject } from './init.js';
import { RepositoryRuntime } from '../../core/workspace/runtime.js';
import { execFileSync } from 'node:child_process';

export const repoCommand = new Command('project')
  .alias('repo')
  .description('Manage local repositories and group membership')
  .addHelpText(
    'after',
    '\nGroup selectors default to "default"; --group takes precedence over --workspace.'
  );
repoCommand
  .command('add <path>')
  .description('Register and index a local repository')
  .option('--group <name>', 'Group selector')
  .option('--workspace <name>', 'Alias for --group')
  .option('--name <name>', 'Unique repository display name')
  .option(
    '--link',
    'Link this project with other registered clones that share its remote or override identity (experimental)'
  )
  .option('--no-index', 'Register without indexing')
  .option('--no-integrations', 'Register without writing project instructions or client config')
  .action(
    async (
      root: string,
      opts: {
        workspace?: string;
        group?: string;
        name?: string;
        index: boolean;
        integrations?: boolean;
        link?: boolean;
      }
    ) => {
      await initializeProject(root, {
        ...opts,
        group: opts.group ?? opts.workspace ?? 'default'
      });
    }
  );
repoCommand
  .command('remove <repo>')
  .description('Detach group membership or explicitly purge project data')
  .option('--purge', 'Delete every stored view and knowledge record for this project')
  .option(
    '--force',
    'With --purge: also delete evidence-bearing project decisions that cannot move to a linked clone'
  )
  .option('--group <name>', 'Group selector')
  .option('--workspace <name>', 'Alias for --group')
  .action(
    async (
      selector: string,
      opts: { group?: string; workspace?: string; purge?: boolean; force?: boolean }
    ) => {
      const group = opts.group ?? opts.workspace ?? 'default';
      const registry = new WorkspaceRegistry();
      try {
        if (opts.purge) {
          const ids = registry.views(selector).map((view) => view.repoId);
          await refreshWorkspaceDaemon(group, 'quiesce', ids);
          try {
            registry.purgeProject(selector, { force: opts.force });
          } finally {
            await refreshWorkspaceDaemon(group, 'resume', ids);
          }
          console.log(`Purged ${selector}. Source files retained.`);
          return;
        }
        registry.remove(selector, group);
        await refreshWorkspaceDaemon(group);
        console.log(`Removed ${selector} from ${group}. Local data retained.`);
      } finally {
        registry.close();
      }
    }
  );
for (const command of ['list', 'status']) {
  const sub = repoCommand
    .command(command === 'status' ? 'status [repo]' : 'list')
    .description(
      command === 'status' ? 'Show repository indexing status' : 'List registered repositories'
    )
    .option('--group <name>', 'Group selector')
    .option('--workspace <name>', 'Alias for --group')
    .option('--json', 'Return JSON');
  const run = async (
    selector: string | undefined,
    opts: { group?: string; workspace?: string; json?: boolean }
  ) => {
    const group = opts.group ?? opts.workspace ?? 'default';
    const registry = new WorkspaceRegistry();
    try {
      registry.reconcile(undefined, { force: true });
      const sources = selector
        ? registry.select({ workspace: group, repo: [selector] }, process.cwd()).sources
        : registry.list(group);
      const checkouts = registry.list(group, true);
      const rows: Record<string, unknown>[] = [];
      for (const source of sources) {
        let runtime: RepositoryRuntime | undefined;
        try {
          if (source.state === 'unavailable' && source.lastError) throw new Error(source.lastError);
          runtime = new RepositoryRuntime(source, registry);
          rows.push({
            ...runtime.status(),
            checkoutCount: checkouts.filter((view) => view.projectId === source.projectId).length
          });
        } catch (error) {
          rows.push({
            ...source,
            state: 'unavailable',
            lastError: (error as Error).message,
            checkoutCount: checkouts.filter((view) => view.projectId === source.projectId).length
          });
        } finally {
          await runtime?.close();
        }
      }
      if (opts.json)
        console.log(
          JSON.stringify(
            {
              group,
              workspace: group,
              ready: rows.every((r) => r.state === 'ready'),
              repositories: rows
            },
            null,
            2
          )
        );
      else
        for (const row of rows)
          console.log(
            `${row.name}\t${row.repoId}\t${row.state}\t${row.checkoutCount} checkout${row.checkoutCount === 1 ? '' : 's'}\t${row.rootPath}${row.lastError ? `\t${row.lastError}` : ''}`
          );
    } finally {
      registry.close();
    }
  };
  if (command === 'status') sub.action(run);
  else sub.action((opts) => run(undefined, opts));
}

function rootCommit(root: string): string | undefined {
  try {
    return execFileSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000
    })
      .split('\n')
      .find(Boolean);
  } catch {
    return undefined;
  }
}

function describeIdentity(
  registry: WorkspaceRegistry,
  selector: string | undefined,
  json: boolean | undefined
): void {
  const projectId = selector
    ? registry.project(selector).id
    : (registry.active(process.cwd())?.projectId ??
      (() => {
        throw new Error('Not inside a registered project. Pass a project name or ID.');
      })());
  registry.reconcile(projectId);
  const project = registry.project(projectId);
  const identity = registry.projectIdentity(projectId);
  const hints: string[] = [];
  if (identity.linkGroup && identity.linkGroup !== identity.canonical)
    hints.push(
      identity.kind === 'local'
        ? `Linked in group ${identity.linkGroup}, but this project no longer has a remote or override identity. Links are kept; run \`contextos project unlink ${project.name}\` or restore the remote.`
        : `Link group ${identity.linkGroup} differs from the canonical identity ${identity.canonical} (the remote or override changed after linking). Links are kept; run \`contextos project link\` with a matching clone to realign, or \`contextos project unlink ${project.name}\`.`
    );
  for (const other of registry.caseMismatchedRemotes(projectId))
    hints.push(
      `${other.project.name} has remote ${other.remote}, which differs from this project's remote only by path case. If they are the same repository, run \`contextos project identity set ${project.name} <value>\` on both.`
    );
  const root = rootCommit(project.rootPath);
  if (json) {
    console.log(
      JSON.stringify(
        { project: project.name, ...identity, rootCommit: root ?? null, hints },
        null,
        2
      )
    );
    return;
  }
  console.log(`${project.name} (${project.id})`);
  console.log(`Canonical identity: ${identity.canonical} [${identity.kind}]`);
  if (identity.keys.override)
    console.log(`  override: ${identity.keys.override} (${identity.sources.override ?? 'user'})`);
  if (identity.keys.remote)
    console.log(
      `  remote:   ${identity.keys.remote}${identity.sources.remote ? ` (remote ${identity.sources.remote})` : ''}`
    );
  console.log(`  local:    ${identity.keys.local}`);
  console.log(
    identity.linkGroup
      ? `Link group: ${identity.linkGroup}${identity.linkedProjects.length ? `\nLinked projects: ${identity.linkedProjects.map((p) => p.name).join(', ')}` : ' (no other members)'}`
      : 'Link group: none (not linked)'
  );
  if (root)
    console.log(`Root commit: ${root} (diagnostic only; forks and templates share root commits)`);
  for (const hint of hints) console.log(`Hint: ${hint}`);
}

const identityCommand = repoCommand
  .command('identity')
  .description('Show or set the identity used to recognize the same repository (experimental)')
  .argument('[project]', 'Project name, ID, or path (default: the current project)')
  .option('--json', 'Return JSON')
  .action((selector: string | undefined, opts: { json?: boolean }) => {
    const registry = new WorkspaceRegistry();
    try {
      describeIdentity(registry, selector, opts.json);
    } finally {
      registry.close();
    }
  });
identityCommand
  .command('set <project> <value>')
  .description('Override the project identity with override:v1:<value> (stored locally only)')
  .action((selector: string, value: string) => {
    const registry = new WorkspaceRegistry();
    try {
      const identity = registry.setIdentityOverride(selector, value);
      console.log(`Identity of ${selector} is now ${identity.canonical}.`);
      if (identity.linkGroup && identity.linkGroup !== identity.canonical)
        console.log(
          `Note: link group ${identity.linkGroup} no longer matches; run \`contextos project identity ${selector}\` for details.`
        );
    } finally {
      registry.close();
    }
  });
identityCommand
  .command('unset <project>')
  .description('Remove the identity override')
  .action((selector: string) => {
    const registry = new WorkspaceRegistry();
    try {
      const identity = registry.unsetIdentityOverride(selector);
      registry.reconcile(identity.projectId);
      console.log(
        `Identity of ${selector} is now ${registry.projectIdentity(selector).canonical}.`
      );
    } finally {
      registry.close();
    }
  });
repoCommand
  .command('link <project> <other>')
  .description(
    'Link two clones that share a remote or override identity so they are one link group (experimental)'
  )
  .action((selector: string, other: string) => {
    const registry = new WorkspaceRegistry();
    try {
      for (const name of [selector, other]) registry.reconcile(registry.project(name).id);
      const result = registry.linkProjects(selector, other);
      console.log(
        result.changed
          ? `Linked ${selector} and ${other} (link group ${result.group}).`
          : `${selector} and ${other} are already linked (link group ${result.group}).`
      );
    } finally {
      registry.close();
    }
  });
repoCommand
  .command('unlink <project>')
  .description(
    'Remove a project from its link group; indexes and knowledge are kept (experimental)'
  )
  .action((selector: string) => {
    const registry = new WorkspaceRegistry();
    try {
      console.log(
        registry.unlinkProject(selector)
          ? `Unlinked ${selector}.`
          : `${selector} is not linked to any other project.`
      );
    } finally {
      registry.close();
    }
  });
