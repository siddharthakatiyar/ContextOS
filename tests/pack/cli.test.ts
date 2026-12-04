import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { makeFixture, type Fixture } from './helpers.js';

// Uses the built CLI (CI builds before testing). HOME is a temp directory, never the real one.
let f: Fixture;
let userHome: string;
let request: string;

function cli(args: string[], input?: string) {
  return spawnSync(process.execPath, [path.resolve('dist/bin/contextos.js'), ...args], {
    cwd: f.dir,
    env: {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      CONTEXTOS_SKIP_SETUP: '1',
      CONTEXTOS_EMBEDDINGS: '0'
    },
    input,
    encoding: 'utf8',
    timeout: 60_000
  });
}

beforeEach(() => {
  f = makeFixture();
  userHome = path.join(f.dir, 'user');
  const registry = new WorkspaceRegistry(path.join(userHome, '.contextos'));
  const source = registry.register(f.repo);
  const identity = registry.projectIdentity(source.projectId).canonical;
  registry.close();
  request = path.join(f.dir, 'request.json');
  fs.writeFileSync(request, JSON.stringify(f.request({ project: identity })));
});
afterEach(() => f.cleanup());

describe('contextos pack (CLI)', () => {
  it('builds a packet from a file or stdin, byte-identically, and verifies it offline', () => {
    const fromFile = cli(['pack', request]);
    expect(fromFile.status, fromFile.stderr).toBe(0);
    const fromStdin = cli(['pack'], fs.readFileSync(request, 'utf8'));
    expect(fromStdin.stdout).toBe(fromFile.stdout);
    expect(JSON.parse(fromFile.stdout)).toMatchObject({ schema: 'contextos.pack/v1' });

    const packet = path.join(f.dir, 'packet.json');
    fs.writeFileSync(packet, fromFile.stdout);
    const ok = cli(['pack', 'verify', packet, '--repo', f.repo]);
    expect(ok.status, ok.stdout).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, failures: [] });

    fs.writeFileSync(packet, fromFile.stdout.replace('rotateRefreshToken', 'rotateRefreshTokeN'));
    const bad = cli(['pack', 'verify', packet, '--repo', f.repo]);
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout).ok).toBe(false);
  }, 120_000);

  it('reports errors as JSON with a non-zero exit', () => {
    const result = cli(['pack'], '{"schema":"nope"}');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('invalid_request');
    const unknown = cli(['pack'], JSON.stringify(f.request({ project: 'nobody' })));
    expect(JSON.parse(unknown.stdout).error.code).toBe('project_not_found');
  }, 60_000);
});
