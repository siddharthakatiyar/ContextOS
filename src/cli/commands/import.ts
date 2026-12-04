import { importKnowledgeFacts } from '../../core/knowledge/transfer.js';
import { withTransferGraph } from '../utils/knowledge-transfer.js';
import { Command } from 'commander';
import { DB } from '../../core/storage/database.js';
import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import ora from 'ora';
import { getErrorMessage } from '../../utils/errors.js';

function canonicalImportPath(input: string): string {
  let ancestor = input;
  const missing: string[] = [];
  while (true) {
    try {
      fs.lstatSync(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    missing.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), ...missing);
}

function dbLocal(db: import('better-sqlite3').Database): string | undefined {
  return (
    db.prepare("SELECT value FROM repository_metadata WHERE key='repo_id'").get() as
      { value: string } | undefined
  )?.value;
}

export const importCommand = new Command('import')
  .description('Import a ContextOS graph from a JSON file')
  .argument('<infile>', 'Input JSON file path')
  .option(
    '--by-identity',
    'Match the export to this project by its canonical identity and import only evidence-free project decisions (experimental)'
  )
  .action(async (infile: string, opts: { byIdentity?: boolean }) => {
    const db = new DB();
    const spinner = ora('Importing graph data...').start();

    try {
      const inPath = path.resolve(process.cwd(), infile);
      if (!fs.existsSync(inPath)) {
        throw new Error(`File not found: ${infile}`);
      }

      const fileData = fs.readFileSync(inPath, 'utf8');
      const importData = JSON.parse(fileData);

      if (opts.byIdentity && importData?.data) {
        const destination = dbLocal(db.getInstance());
        if (destination && importData.repository?.repo_id !== destination) {
          const result = withTransferGraph(
            destination,
            (graph, registry) => {
              const project = registry.resolve(destination).projectId;
              const identity = registry.projectIdentity(project);
              const incoming = importData.projectIdentity as { canonical?: unknown } | undefined;
              if (
                identity.kind === 'local' ||
                typeof incoming?.canonical !== 'string' ||
                incoming.canonical !== identity.canonical
              )
                throw new Error(
                  'The export has no project identity matching this project (remote or override identity required). Use `contextos project identity` and `contextos project identity set` to align them.'
                );
              const facts = importData.data.knowledge?.facts;
              if (facts !== undefined && !Array.isArray(facts))
                throw new Error('Invalid exported knowledge facts.');
              return graph.importFactsByIdentity(facts ?? [], {
                projectId: project,
                viewId: destination
              });
            },
            db.getInstance()
          );
          spinner.succeed(
            `Imported ${result?.imported ?? 0} evidence-free project decision(s) by identity; skipped ${result?.skipped ?? 0} evidence-bearing or non-project record(s) from ${chalk.green(infile)}`
          );
          return;
        }
      }
      if (
        !importData?.data ||
        !['files', 'chunks', 'relationships'].every(
          (table) =>
            Array.isArray(importData.data[table]) &&
            importData.data[table].every(
              (row: unknown) => row !== null && typeof row === 'object' && !Array.isArray(row)
            )
        )
      ) {
        throw new Error('Invalid export format');
      }

      const dbInstance = db.getInstance();
      const local = dbInstance
        .prepare("SELECT value FROM repository_metadata WHERE key='repo_id'")
        .get() as { value: string } | undefined;
      const root = dbInstance
        .prepare("SELECT value FROM repository_metadata WHERE key='root_path'")
        .get() as { value: string } | undefined;
      const incomingIds = new Set<string>(
        [
          importData.repository?.repo_id,
          ...['files', 'chunks', 'relationships', 'knowledge_facts'].flatMap((table) =>
            (importData.data[table] ?? []).map((row: { repo_id?: string }) => row.repo_id)
          )
        ].filter(Boolean)
      );
      if (incomingIds.size && (incomingIds.size !== 1 || !local || !incomingIds.has(local.value))) {
        throw new Error(
          'This export belongs to another repository. Import into its registered repository to preserve provenance; unrelated indexes cannot be merged.'
        );
      }
      if (!local || !root)
        throw new Error('The destination repository has no registered identity.');
      const canonicalRoot = fs.realpathSync(root.value);
      const validatePath = (value: unknown): string => {
        if (typeof value !== 'string' || !value || value.includes('\0'))
          throw new Error(
            'Invalid export format: repository source paths must be nonempty strings.'
          );
        const resolved = path.resolve(canonicalRoot, value);
        const canonical = canonicalImportPath(resolved);
        if (!canonical.startsWith(canonicalRoot + path.sep))
          throw new Error(
            'This export contains source paths outside the destination repository. Import into its original repository to preserve provenance.'
          );
        return resolved;
      };
      for (const file of importData.data.files)
        if (file.layer !== 'global') file.path = validatePath(file.path);
      for (const chunk of importData.data.chunks)
        if (chunk.layer !== 'global') chunk.source_file = validatePath(chunk.source_file);

      dbInstance.transaction(() => {
        if (
          importData.data.knowledge_facts !== undefined &&
          !Array.isArray(importData.data.knowledge_facts)
        )
          throw new Error('Invalid exported knowledge facts.');
        importKnowledgeFacts(dbInstance, importData.data.knowledge_facts);
        // Insert Files
        const insertFile = dbInstance.prepare(`
          INSERT INTO files (repo_id,
            path, layer, workspace_name, hash, last_indexed, importance, chunk_count
          ) VALUES ((SELECT value FROM repository_metadata WHERE key='repo_id'),
            @path, @layer, @workspace_name, @hash, @last_indexed, @importance, @chunk_count
          ) ON CONFLICT(path) DO UPDATE SET
            layer = excluded.layer,
            workspace_name = excluded.workspace_name,
            hash = excluded.hash,
            last_indexed = excluded.last_indexed,
            importance = excluded.importance,
            chunk_count = excluded.chunk_count
        `);
        for (const file of importData.data.files) {
          insertFile.run(file);
        }

        // Insert Chunks
        const insertChunk = dbInstance.prepare(`
          INSERT INTO chunks (
            id, source_file, layer, workspace_name, section_title, section_depth,
            content, summary, keywords, hash, importance, token_count,
            file_type, language, symbol_name, symbol_kind, parent_symbol, start_line, end_line, file_stem, repo_id,
            created_at, updated_at
          ) VALUES (
            @id, @source_file, @layer, @workspace_name, @section_title, @section_depth,
            @content, @summary, @keywords, @hash, @importance, @token_count,
            @file_type, @language, @symbol_name, @symbol_kind, @parent_symbol, @start_line, @end_line, @file_stem, @repo_id,
            @created_at, @updated_at
          ) ON CONFLICT(id) DO UPDATE SET
            source_file = excluded.source_file,
            layer = excluded.layer,
            workspace_name = excluded.workspace_name,
            section_title = excluded.section_title,
            section_depth = excluded.section_depth,
            content = excluded.content,
            summary = excluded.summary,
            keywords = excluded.keywords,
            hash = excluded.hash,
            importance = excluded.importance,
            token_count = excluded.token_count,
            file_type = excluded.file_type,
            language = excluded.language,
            symbol_name = excluded.symbol_name,
            symbol_kind = excluded.symbol_kind,
            parent_symbol = excluded.parent_symbol, start_line = excluded.start_line,
            end_line = excluded.end_line, file_stem = excluded.file_stem, repo_id = excluded.repo_id,
            updated_at = excluded.updated_at
        `);
        for (const chunk of importData.data.chunks) {
          insertChunk.run({
            parent_symbol: null,
            start_line: null,
            end_line: null,
            file_stem: null,
            ...chunk,
            repo_id: local.value
          });
        }

        // Insert Relationships
        const insertRel = dbInstance.prepare(`
          INSERT INTO relationships (repo_id,
            source, target, relationship_type, weight, source_chunk_id, layer, created_at
          ) VALUES ((SELECT value FROM repository_metadata WHERE key='repo_id'),
            @source, @target, @relationship_type, @weight, @source_chunk_id, @layer, @created_at
          ) ON CONFLICT(source, target, relationship_type, source_chunk_id) DO UPDATE SET
            weight = excluded.weight,
            source_chunk_id = excluded.source_chunk_id,
            layer = excluded.layer
        `);
        for (const rel of importData.data.relationships) {
          insertRel.run(rel);
        }
        if (importData.data.knowledge)
          withTransferGraph(
            local.value,
            (graph, registry) => {
              const source = registry.resolve(local.value);
              const groupIds = registry
                .groups()
                .filter((group) =>
                  registry
                    .list(group.id, true)
                    .some((member) => member.projectId === source.projectId)
                )
                .map((group) => group.id);
              graph.importKnowledge(importData.data.knowledge, [local.value], {
                projectIds: [source.projectId],
                groupIds
              });
            },
            dbInstance
          );
      })();

      spinner.succeed(
        `Imported ${importData.data.chunks.length} chunks, ${importData.data.relationships.length} relationships, and ${importData.data.files.length} files from ${chalk.green(infile)}`
      );
    } catch (error) {
      spinner.fail(`Import failed: ${getErrorMessage(error)}`);
      process.exitCode = 1;
    } finally {
      db.close();
    }
  });
