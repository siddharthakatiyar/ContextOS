import { listInfra } from '../../infra/index.js';
import type { MaintenanceAction } from '../types.js';
import { maintenanceArgs, paginationArgs } from '../args.js';

const action: MaintenanceAction = {
  name: 'infra_list',
  kind: 'read',
  argsSchema: maintenanceArgs(paginationArgs),
  summary: 'List imported infrastructure knowledge.',
  run(ctx, args) {
    const records = listInfra({ home: ctx.home, viewIds: ctx.scope.repoIds });
    const offset =
      typeof args.offset === 'number' && Number.isSafeInteger(args.offset)
        ? Math.max(0, args.offset)
        : 0;
    const limit =
      typeof args.limit === 'number' && Number.isSafeInteger(args.limit)
        ? Math.min(100, Math.max(1, args.limit))
        : 20;
    return {
      total: records.length,
      nextOffset: offset + limit < records.length ? offset + limit : null,
      records: records.slice(offset, offset + limit).map((record) =>
        ctx.verbose
          ? record
          : {
              id: record.id,
              kind: record.kind,
              status: record.status,
              viewIds: record.viewIds,
              content: record.content,
              source: record.source,
              target: record.target,
              rationale: record.payload?.rationale
            }
      )
    };
  }
};

export default action;
