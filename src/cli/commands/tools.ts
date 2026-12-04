import { Command } from 'commander';
import {
  PROFILES,
  PROVIDER_IDS,
  checkCatalog,
  flattenOptionsFor,
  flattenTool,
  toProviderTools,
  type ProviderId
} from '../../mcp/schema-compat.js';

export const toolsCommand = new Command('tools').description(
  'Experimental: print or validate the MCP tool catalog for a provider function-calling API'
);

toolsCommand
  .command('schema')
  .description('Print the tool catalog in a provider function-calling format (experimental)')
  .requiredOption('--provider <id>', `one of: ${PROVIDER_IDS.join(', ')}`)
  .option('--flat', 'flatten unions, additionalProperties, $ref and formats (lossy, opt-in)')
  .option('--legacy', 'include the deprecated legacy tools')
  .option('--check', 'validate against the provider rules and exit 1 on violations')
  .action(async (opts: { provider: string; flat?: boolean; legacy?: boolean; check?: boolean }) => {
    if (!(PROVIDER_IDS as readonly string[]).includes(opts.provider))
      throw new Error(
        `Unknown provider "${opts.provider}". Use one of: ${PROVIDER_IDS.join(', ')}`
      );
    const provider = opts.provider as ProviderId;
    const { workspaceToolCatalog } = await import('../../mcp/tool-catalog.js');
    const catalog = await workspaceToolCatalog(Boolean(opts.legacy));
    let tools = catalog.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>
    }));
    if (opts.flat) tools = tools.map((t) => flattenTool(t, flattenOptionsFor(provider)));
    if (opts.check) {
      const violations = checkCatalog(tools, provider);
      process.stdout.write(
        `${PROFILES[provider].label}: ${violations.length} violation(s)${opts.flat ? ' (flat)' : ''}\n`
      );
      for (const v of violations)
        process.stdout.write(`  ${v.tool}${v.path} [${v.rule}] ${v.message}\n`);
      if (violations.length > 0) process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify(toProviderTools(tools, provider), null, 2)}\n`);
  });
