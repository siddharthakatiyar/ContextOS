import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isContextosCliScript, runsDaemonScript } from '../../src/cli/utils/daemon-process.js';

let temporary: string;
let script: string;
let link: string;
beforeEach(() => {
  temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-daemon-process-')));
  // npm global layout: <prefix>/bin/contextos -> ../lib/node_modules/<package>/dist/bin/contextos.js
  const packageRoot = path.join(
    temporary,
    'lib',
    'node_modules',
    '@siddharthakatiyar',
    'contextos'
  );
  script = path.join(packageRoot, 'dist', 'bin', 'contextos.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({ name: '@siddharthakatiyar/contextos' })
  );
  link = path.join(temporary, 'node prefix', 'bin', 'contextos');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), script), link);
});
afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

describe('daemon process identity', () => {
  it('recognizes the CLI through the npm bin symlink', () => {
    expect(isContextosCliScript(script)).toBe(true);
    expect(isContextosCliScript(link)).toBe(true);
    expect(isContextosCliScript('bin/contextos')).toBe(false);
    const other = path.join(temporary, 'other', 'bin', 'contextos');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, '');
    expect(isContextosCliScript(other)).toBe(false);
    const postinstall = path.join(
      path.dirname(path.dirname(path.dirname(script))),
      'scripts',
      'postinstall.mjs'
    );
    fs.mkdirSync(path.dirname(postinstall), { recursive: true });
    fs.writeFileSync(postinstall, '');
    const decoy = path.join(temporary, 'decoy', 'bin', 'contextos');
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.symlinkSync(postinstall, decoy);
    expect(isContextosCliScript(decoy)).toBe(false);
  });

  it('matches ps arguments that run the package script through a symlink', () => {
    expect(runsDaemonScript(`/usr/bin/node ${script} daemon start`, [script])).toBe(true);
    // The symlinked prefix contains a space; ps joins argv with spaces.
    expect(runsDaemonScript(`node ${link} daemon start --keep-existing`, [script])).toBe(true);
    expect(runsDaemonScript(`node ${link} daemon stop`, [script])).toBe(false);
    expect(runsDaemonScript(`node ${script} daemon starter`, [script])).toBe(false);
    expect(runsDaemonScript(`node /x/ daemon start/y ${script} daemon start`, [script])).toBe(true);
    expect(runsDaemonScript(`node /elsewhere/bin/contextos.js daemon start`, [script])).toBe(false);
  });
});
