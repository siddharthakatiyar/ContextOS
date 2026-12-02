import { importInfra } from '../../infra/index.js';
import { withSessionEnvironment } from '../../knowledge/session-context.js';
import type { MaintenanceAction } from '../types.js';

const action: MaintenanceAction = {
  name: 'infra_import',
  kind: 'write',
  summary: 'Import infrastructure knowledge for the selected scope.',
  async run(ctx) {
    const report = await withSessionEnvironment({}, () =>
      importInfra({ scope: { home: ctx.home, viewIds: ctx.scope.repoIds } })
    );
    if (ctx.verbose) return report;
    return { views: report.views, skipped: report.skipped.length };
  }
};

export default action;
