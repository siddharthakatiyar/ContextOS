import type { RepositorySource } from '../workspace/registry.js';

/**
 * Read-time view of a selection widened by explicit project links (RFC 0001).
 * `own` are the projects the reader selected; `anchors` maps every readable project (own or
 * linked) to the reader's view that anchors its project-scope facts.
 */
export interface LinkedReader {
  own: string[];
  anchors: Record<string, string>;
  /** Link groups (each includes its selected member) used for read-time deduplication. */
  groups?: string[][];
}
export interface LinkScope extends LinkedReader {
  /** Selected projects plus every linked clone. */
  projectIds: string[];
  groups: string[][];
}

/**
 * Expand the selected projects with their link groups. With no links this is exactly the
 * selected project set, so unlinked behaviour is unchanged. Cross-clone project facts anchor
 * to the reader's active view in the group, falling back to the first selected view in it.
 */
export function buildLinkScope(
  sources: Pick<RepositorySource, 'repoId' | 'projectId'>[],
  groupOf: (projectId: string) => string[],
  activeRepoId?: string
): LinkScope {
  const own = [...new Set(sources.map((source) => source.projectId))];
  const anchors: Record<string, string> = {};
  for (const projectId of own)
    anchors[projectId] = sources.find((source) => source.projectId === projectId)!.repoId;
  const projectIds = [...own];
  const groups: string[][] = [];
  for (const projectId of own) {
    let group: string[];
    try {
      group = [...new Set([projectId, ...groupOf(projectId)])];
    } catch {
      group = [projectId];
    }
    if (group.length < 2) continue;
    groups.push(group);
    const anchor =
      sources.find((s) => s.repoId === activeRepoId && group.includes(s.projectId)) ??
      sources.find((s) => group.includes(s.projectId))!;
    for (const member of group) {
      if (anchors[member] === undefined) anchors[member] = anchor.repoId;
      if (!projectIds.includes(member)) projectIds.push(member);
    }
  }
  return { own, anchors, groups, projectIds };
}

/** Identity used to collapse equal project-scope user facts held by linked clones. */
export function linkedFactKey(fact: {
  content: string;
  namespace?: string;
  identityKey?: string;
  author?: string | null;
}): string {
  const ns = fact.namespace && fact.namespace !== 'project' ? fact.namespace : '';
  return JSON.stringify(
    fact.identityKey
      ? ['named', fact.author ?? '', fact.identityKey, ns]
      : ['content', fact.content.trim().toLocaleLowerCase(), ns]
  );
}

/**
 * Read-time deduplication of equal facts owned by different linked clones: prefer the
 * reader's own record, otherwise the latest `updatedAt`. Order of first appearance is kept.
 */
export function dedupeLinkedFacts<T>(
  items: T[],
  describe: (item: T) => {
    key: string;
    scopeId: string;
    updatedAt: number;
    eligible: boolean;
  },
  linked: Pick<LinkedReader, 'own' | 'groups'> | undefined
): T[] {
  if (!linked?.groups?.length) return items;
  // Only clones in the same link group are the same logical project.
  const groupKey = (d: { key: string; scopeId: string }) => {
    const index = linked.groups!.findIndex((group) => group.includes(d.scopeId));
    return index < 0 ? undefined : `${index}:${d.key}`;
  };
  const winners = new Map<string, T>();
  const better = (a: T, b: T): boolean => {
    const da = describe(a);
    const db = describe(b);
    const ownA = linked.own.includes(da.scopeId);
    const ownB = linked.own.includes(db.scopeId);
    if (ownA !== ownB) return ownA;
    return da.updatedAt > db.updatedAt;
  };
  const keyOf = (item: T) => {
    const d = describe(item);
    return d.eligible ? groupKey(d) : undefined;
  };
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const current = winners.get(key);
    if (!current || better(item, current)) winners.set(key, item);
  }
  return items.filter((item) => {
    const key = keyOf(item);
    return key === undefined || winners.get(key) === item;
  });
}
