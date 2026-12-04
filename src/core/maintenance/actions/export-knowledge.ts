import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { GraphStore } from '../../knowledge/graph-store.js';
import { exportKnowledgeFacts } from '../../knowledge/transfer.js';
import { getPackageVersion } from '../../../utils/version.js';
import {
  assertNoSymlinkInPath,
  ensurePrivateStateDir,
  writePrivateStateFile
} from '../../../utils/secure-state.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs } from '../args.js';
import { WorkspaceRegistry } from '../../workspace/registry.js';

/** Portable identity of each exported project (RFC 0001); best effort and additive. */
function projectIdentities(
  home: string,
  projectIds: string[]
): Record<string, { canonical: string; kind: string }> {
  let registry: WorkspaceRegistry | undefined;
  try {
    registry = new WorkspaceRegistry(home, { readonly: true });
    return Object.fromEntries(
      projectIds.map((id) => {
        const { canonical, kind } = registry!.projectIdentity(id);
        return [id, { canonical, kind }];
      })
    );
  } catch {
    return {};
  } finally {
    registry?.close();
  }
}

const action: MaintenanceAction = {
  name: 'export_knowledge',
  kind: 'write',
  argsSchema: maintenanceArgs(),
  summary: 'Export knowledge under the ContextOS state directory.',
  run(ctx) {
    const indexes = new Map(ctx.scope.sources.map((source) => [source.repoId, source] as const));
    const opened = new Map<string, Database.Database>();
    const resolve = (id: string) => {
      const source = indexes.get(id);
      if (!source) throw new Error('Export view is outside the selected scope.');
      let db = opened.get(id);
      if (!db) {
        db = new Database(source.dbPath, { readonly: true, fileMustExist: true });
        opened.set(id, db);
      }
      return { source, db };
    };

    const viewIds = [...indexes.keys()].sort();
    const groupId = ctx.scope.groupId ?? ctx.scope.workspaceId;
    const projectIds = [...new Set(ctx.scope.sources.map((source) => source.projectId))].sort();
    const taskId = ctx.writeContext.taskId;
    const graph = new GraphStore({ home: ctx.home, resolve });
    let serialized: string;
    let counts: { facts: number; links: number; legacyFacts: number };
    try {
      graph.setTaskContext(taskId);
      const knowledge = graph.exportKnowledge(viewIds, false, { groupId, projectIds });
      const perView = Object.fromEntries(
        viewIds.map((id) => [
          id,
          exportKnowledgeFacts(resolve(id).db).filter(
            (fact) => !fact.namespace?.startsWith('task:') || fact.namespace === `task:${taskId}`
          )
        ])
      );
      counts = {
        facts: knowledge.facts.length,
        links: knowledge.links.length,
        legacyFacts: Object.values(perView).reduce((sum, facts) => sum + facts.length, 0)
      };
      const [single] = viewIds.length === 1 ? viewIds : [];
      const identities = projectIdentities(ctx.home, projectIds);
      serialized = JSON.stringify({
        version: getPackageVersion(),
        scope: { groupId, projectIds, viewIds },
        ...(projectIds.length === 1 && identities[projectIds[0]]
          ? { projectIdentity: identities[projectIds[0]] }
          : {}),
        ...(Object.keys(identities).length ? { projectIdentities: identities } : {}),
        ...(single ? { repository: { repo_id: single } } : {}),
        data: {
          knowledge,
          ...(single
            ? { chunks: [], files: [], relationships: [], knowledge_facts: perView[single] }
            : { knowledge_facts_by_view: perView })
        }
      });
    } finally {
      graph.close();
      for (const db of opened.values()) db.close();
    }

    const directory = ensurePrivateStateDir(path.join(ctx.home, 'exports'));
    const digest = createHash('sha256').update(serialized).digest('hex');
    const filename = `knowledge-${digest}.json`;
    const output = assertNoSymlinkInPath(path.join(directory, filename));
    const temporary = fs.mkdtempSync(path.join(directory, '.export-'));
    try {
      const staged = path.join(temporary, filename);
      writePrivateStateFile(staged, serialized);
      fs.renameSync(staged, output);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
    return { path: output, counts, ...(ctx.verbose ? { viewIds, groupId, projectIds } : {}) };
  }
};

export default action;
