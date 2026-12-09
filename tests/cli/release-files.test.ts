import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { getPackageVersion } from '../../src/utils/version.js';
import { createBackup } from '../../src/core/backup/index.js';
import {
  agentInstructionsBlock,
  installAgentInstructions
} from '../../src/cli/utils/agent-instructions.js';
import { globalInstructionsBlock } from '../../src/cli/utils/global-agent-setup.js';

it('ships consistent 1.3.2 metadata and generated project/global guidance', async () => {
  const fixture = await createFixtureGroup();
  try {
    expect(getPackageVersion()).toBe('1.3.2');
    const lock = JSON.parse(
      fs.readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')
    );
    expect([lock.version, lock.packages[''].version, lock.packages.docs.version]).toEqual([
      '1.3.2',
      '1.3.2',
      '1.3.2'
    ]);
    const docs = JSON.parse(
      fs.readFileSync(new URL('../../docs/package.json', import.meta.url), 'utf8')
    );
    expect(docs.version).toBe('1.3.2');
    const sbom = JSON.parse(
      fs.readFileSync(new URL('../../docs/sbom.cdx.json', import.meta.url), 'utf8')
    );
    expect(sbom.metadata.component.version).toBe('1.3.2');
    expect(sbom.components).toContainEqual(
      expect.objectContaining({ 'bom-ref': 'docs@1.3.2', version: '1.3.2' })
    );
    expect(JSON.stringify(sbom)).not.toMatch(/(?:contextos|docs)@(?:1\.2\.5|1\.3\.0|1\.3\.1)/);
    const notices = fs.readFileSync(
      new URL('../../THIRD-PARTY-NOTICES.md', import.meta.url),
      'utf8'
    );
    expect(notices).toContain('@siddharthakatiyar/contextos@1.3.2');
    expect(notices).toContain('docs@1.3.2');
    const backup = await createBackup({ home: path.join(fixture.home, '.contextos') });
    expect(backup.manifest.contextosVersion).toBe('1.3.2');
    const root = fixture.sources.find((s) => s.name === 'service-a')!.rootPath;
    installAgentInstructions(root);
    expect(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toContain(
      agentInstructionsBlock()
    );
    for (const block of [agentInstructionsBlock(), globalInstructionsBlock()]) {
      expect(block).toContain('instructions v1.3.1');
      for (const term of [
        'ctx_review',
        'ctx_impact',
        'include_stale',
        'include_proposed',
        'task_id',
        'author',
        'model',
        'knowledge.review',
        'CONTEXTOS_REVIEW_MODE',
        'CONTEXTOS_ALLOW_AGENT_REVIEW',
        'ctx_maintain. Start with status',
        'verify, doctor, backup_create or infra_import',
        'Use help for the action list and kinds.',
        'task_rollback or verify_apply',
        'show the dry-run summary to the user and obtain approval',
        'confirmToken as confirm_token',
        'Review a refreshed preview before confirming it.',
        'Never roll back user decisions.',
        'Leave contextos init and contextos update to the user.',
        'Share the command from update_check or backup_restore_preview',
        'have the user stop the daemon before restoring.'
      ])
        expect(block).toContain(term);
      expect(block).not.toContain('Use the CLI for maintenance');
    }
  } finally {
    await fixture.cleanup();
  }
});

it('locks patched cross-spawn for the root and docs workspace production graph', () => {
  const lock = JSON.parse(
    fs.readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')
  );
  expect(lock.packages.docs).toBeDefined();
  const entries = Object.entries(lock.packages).filter(([name]) =>
    name.endsWith('node_modules/cross-spawn')
  );
  expect(entries.length).toBeGreaterThan(0);
  for (const [, pkg] of entries) {
    const { version } = pkg as { version: string };
    const [major, minor] = version.split('.').map(Number);
    // GHSA-ghv9-86vm-4v8m affects all 7.0.x releases.
    expect(major > 7 || (major === 7 && minor >= 1)).toBe(true);
  }
});
