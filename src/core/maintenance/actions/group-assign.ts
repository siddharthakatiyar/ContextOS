import { z } from 'zod';
import { WorkspaceRegistry } from '../../workspace/registry.js';
import { canonicalJson, digestRecordIds } from '../token.js';
import type { MaintenanceAction, MaintenanceArgs, MaintenanceContext } from '../types.js';
import { maintenanceArgs } from '../args.js';

const selectors = z.array(z.string().trim().min(1)).max(50).optional();

function parse(args: MaintenanceArgs) {
  const group = typeof args.group === 'string' ? args.group.trim() : '';
  return {
    group,
    add: (args.add as string[] | undefined) ?? [],
    remove: (args.remove as string[] | undefined) ?? []
  };
}

function plan(ctx: MaintenanceContext, args: MaintenanceArgs) {
  const { group, add, remove } = parse(args);
  const registry = new WorkspaceRegistry(ctx.home, { readonly: true });
  try {
    return registry.planGroupAssignment(group, add, remove);
  } finally {
    registry.close();
  }
}

/**
 * Create a group and add or remove already-registered projects. Reuses the registry code behind
 * `contextos group create/add/remove`. Agents cannot register new paths: only project names or IDs
 * that `contextos group add` / `project add` already registered resolve. Experimental.
 */
const groupAssign: MaintenanceAction = {
  name: 'group_assign',
  kind: 'destructive',
  argsSchema: maintenanceArgs({
    group: z.string().trim().min(1),
    add: selectors,
    remove: selectors
  }),
  summary: 'Preview then confirm creating a group and adding or removing registered projects.',
  preview(ctx, args) {
    const p = plan(ctx, args);
    const affectedRecordIds = [
      ...(p.group.exists ? [] : [`group:${p.group.name}`]),
      ...p.add
        .filter((a) => !a.alreadyMember)
        .map((a) => `membership:add:${p.group.name}:${a.projectId}`),
      ...p.remove.map((r) => `membership:remove:${p.group.name}:${r.projectId}`)
    ];
    return {
      affectedRecordIds,
      stateDigest: digestRecordIds([
        canonicalJson({ group: p.group, members: p.memberProjectIds }),
        ...affectedRecordIds
      ]),
      result: {
        group: p.group.name,
        createsGroup: !p.group.exists,
        add: p.add.filter((a) => !a.alreadyMember).map((a) => a.name),
        alreadyMembers: p.add.filter((a) => a.alreadyMember).map((a) => a.name),
        remove: p.remove.map((r) => r.name),
        note: 'Removing a project from a group keeps its indexes and knowledge.',
        ...(ctx.verbose ? { affectedIds: affectedRecordIds } : {})
      }
    };
  },
  run(ctx, args) {
    if (!ctx.preview) throw new Error('group_assign requires a verified confirmation preview.');
    const { group, add, remove } = parse(args);
    const registry = new WorkspaceRegistry(ctx.home);
    try {
      return registry.applyGroupAssignment(group, add, remove);
    } finally {
      registry.close();
    }
  }
};

export default groupAssign;
