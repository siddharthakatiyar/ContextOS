import type { WorkspaceRegistry } from '../../core/workspace/registry.js';
import { readIdentityConfig } from '../../core/workspace/project-identity.js';

export interface IdentityOutcome {
  canonical: string;
  kind: 'override' | 'remote' | 'local';
  linkGroup: string | null;
  linked: string[];
  messages: string[];
}

/** `contextos project link` hint for projects that share a canonical identity but are not linked. */
export function identityHints(registry: WorkspaceRegistry, projectIds: string[]): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const projectId of projectIds) {
    const identity = registry.projectIdentity(projectId);
    const name = registry.project(projectId).name;
    const unlinked = registry
      .matchingProjects(projectId)
      .filter(
        (other) =>
          !identity.linkGroup ||
          !identity.linkedProjects.some((linked) => linked.projectId === other.id)
      );
    if (!unlinked.length) continue;
    const id = [projectId, ...unlinked.map((p) => p.id)].sort().join(':');
    if (seen.has(id)) continue;
    seen.add(id);
    hints.push(
      `${name} shares identity ${identity.canonical} with ${unlinked.map((p) => p.name).join(', ')}. To share project knowledge between these clones run: contextos project link ${name} ${unlinked[0].name}`
    );
  }
  return hints;
}

/**
 * Apply the registration-time linking policy: `--link` or global `identity.autoLink` links the
 * new project with every project that shares its canonical identity; otherwise print a hint.
 */
export function applyIdentityPolicy(
  registry: WorkspaceRegistry,
  project: { projectId: string; name: string },
  options: { link?: boolean } = {}
): IdentityOutcome {
  const projectId = project.projectId;
  const messages: string[] = [];
  const linked: string[] = [];
  const matches = registry.matchingProjects(projectId);
  if (matches.length && (options.link || readIdentityConfig(registry.home).autoLink)) {
    const result = registry.linkMatchingProjects(projectId);
    linked.push(...result.linked.map((p) => p.name));
    if (result.linked.length) messages.push(`Linked ${project.name} with ${linked.join(', ')}.`);
    for (const skipped of result.skipped)
      messages.push(`Did not link ${skipped.project.name}: ${skipped.reason}`);
  }
  messages.push(...identityHints(registry, [projectId]));
  const identity = registry.projectIdentity(projectId);
  return {
    canonical: identity.canonical,
    kind: identity.kind,
    linkGroup: identity.linkGroup,
    linked,
    messages
  };
}
