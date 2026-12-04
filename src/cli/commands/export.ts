import { exportKnowledgeFacts } from '../../core/knowledge/transfer.js';
import { withTransferGraph } from '../utils/knowledge-transfer.js';
import { Command } from 'commander';
import { DB } from '../../core/storage/database.js';
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import ora from 'ora';
import { getErrorMessage } from '../../utils/errors.js';
import { getPackageVersion } from '../../utils/version.js';

export const exportCommand = new Command('export')
  .description('Export the ContextOS graph to a JSON file for sharing')
  .argument('<outfile>', 'Output JSON file path')
  .action(async (outfile: string) => {
    const db = new DB();
    const spinner = ora('Exporting graph data...').start();

    try {
      const dbInstance = db.getInstance();

      const chunks = dbInstance.prepare('SELECT * FROM chunks').all();
      const relationships = dbInstance.prepare('SELECT * FROM relationships').all();
      const files = dbInstance.prepare('SELECT * FROM files').all();

      const repoId = (
        dbInstance.prepare("SELECT value FROM repository_metadata WHERE key='repo_id'").get() as
          { value: string } | undefined
      )?.value;
      const exported = withTransferGraph(
        repoId,
        (graph, registry) => {
          // Portable project identity lets `import --by-identity` match another clone (RFC 0001).
          let projectIdentity: { canonical: string; kind: string } | undefined;
          try {
            const { canonical, kind } = registry.projectIdentity(
              registry.resolve(repoId!).projectId
            );
            projectIdentity = { canonical, kind };
          } catch {
            /* identity is additive; export without it */
          }
          return { knowledge: graph.exportKnowledge([repoId!]), projectIdentity };
        },
        dbInstance
      );
      const knowledge = exported?.knowledge;
      const exportData = {
        version: getPackageVersion(),
        exportedAt: Date.now(),
        ...(exported?.projectIdentity ? { projectIdentity: exported.projectIdentity } : {}),
        repository: Object.fromEntries(
          (
            dbInstance.prepare('SELECT key, value FROM repository_metadata').all() as {
              key: string;
              value: string;
            }[]
          ).map((row) => [row.key, row.value])
        ),
        data: {
          chunks,
          relationships,
          files,
          knowledge_facts: exportKnowledgeFacts(dbInstance),
          knowledge
        }
      };

      const outPath = path.resolve(process.cwd(), outfile);
      fs.writeFileSync(outPath, JSON.stringify(exportData, null, 2));

      spinner.succeed(
        `Exported ${chunks.length} chunks, ${relationships.length} relationships, and ${files.length} files to ${chalk.green(outfile)}`
      );
    } catch (error) {
      spinner.fail(`Export failed: ${getErrorMessage(error)}`);
      process.exitCode = 1;
    } finally {
      db.close();
    }
  });
