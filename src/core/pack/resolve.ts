import { WorkspaceRegistry } from '../workspace/registry.js';
import { resolveCommit } from '../commit-view/git-objects.js';
import { PackError } from './types.js';
import type { PackTarget } from './build.js';

/**
 * Pick the local project and checkout to pack from. `project` is a canonical identity (RFC 0001)
 * or a local selector (id, name, path). Among projects sharing a canonical identity, the first
 * (by project id) whose checkout holds the commit is used; ties inside a project break by
 * view id. The packet records the canonical identity, so the choice does not show in it.
 */
export function resolvePackTarget(
  project: string,
  commit: string,
  home?: string,
  registry = new WorkspaceRegistry(home)
): PackTarget {
  try {
    const identities = registry.projectIdentities();
    let matches = identities.filter((i) => i.canonical === project);
    if (matches.length === 0) {
      try {
        const selected = registry.project(project);
        matches = identities.filter((i) => i.projectId === selected.id);
      } catch {
        /* Reported below. */
      }
    }
    if (matches.length === 0)
      throw new PackError('project_not_found', `No registered project matches "${project}".`);
    const sources = registry.listAll();
    for (const identity of [...matches].sort((a, b) => (a.projectId < b.projectId ? -1 : 1))) {
      const roots = sources
        .filter((s) => s.projectId === identity.projectId)
        .sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
      for (const source of roots) {
        try {
          resolveCommit(source.rootPath, commit);
        } catch {
          continue;
        }
        return {
          projectId: identity.projectId,
          root: source.rootPath,
          identity: identity.canonical,
          home
        };
      }
    }
    throw new PackError('commit_not_found', `No checkout of "${project}" has commit ${commit}.`);
  } finally {
    registry.close();
  }
}
