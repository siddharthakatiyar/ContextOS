import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { readIdentityConfig } from '../../src/core/workspace/project-identity.js';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';

let temp: string;
let home: string;
let repo: string;
const write = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
};
beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-identity-config-')));
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(temp, 'user'));
  home = path.join(temp, 'user', '.contextos');
  fs.mkdirSync(home, { recursive: true });
  repo = path.join(temp, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('identity config trust boundary', () => {
  it('defaults to no auto-linking and the origin remote', () => {
    expect(loadConfig({ cwd: repo, forceReload: true }).identity).toEqual({
      autoLink: false,
      remote: 'origin'
    });
    expect(readIdentityConfig(home)).toEqual({ autoLink: false, remote: 'origin' });
  });

  it('ignores every identity.* key in the repository config, with a warning', () => {
    write(path.join(repo, '.contextos', 'config.json'), {
      identity: { autoLink: true, remote: 'attacker' }
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = loadConfig({ cwd: repo, forceReload: true });
    expect(config.identity).toEqual({ autoLink: false, remote: 'origin' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring identity.*'));
    // The registry never reads repository files for identity settings.
    expect(readIdentityConfig(home)).toEqual({ autoLink: false, remote: 'origin' });
  });

  it('does not let the repository config override trusted global identity settings', () => {
    write(path.join(home, 'config.json'), { identity: { autoLink: true, remote: 'upstream' } });
    write(path.join(repo, '.contextos', 'config.json'), {
      identity: { autoLink: false, remote: 'attacker' }
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(loadConfig({ cwd: repo, forceReload: true }).identity).toEqual({
      autoLink: true,
      remote: 'upstream'
    });
  });

  it('honors identity.autoLink and identity.remote from the global config', () => {
    write(path.join(home, 'config.json'), { identity: { autoLink: true, remote: 'upstream' } });
    expect(loadConfig({ cwd: repo, forceReload: true }).identity).toEqual({
      autoLink: true,
      remote: 'upstream'
    });
    expect(readIdentityConfig(home)).toEqual({ autoLink: true, remote: 'upstream' });
  });

  it('honors identity.remote, but not identity.autoLink, from the per-project config', () => {
    const registry = new WorkspaceRegistry(home);
    let projectId: string;
    try {
      projectId = registry.register(repo).projectId;
    } finally {
      registry.close();
    }
    write(path.join(home, 'projects', projectId, 'config.json'), {
      identity: { autoLink: true, remote: 'fork' }
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(loadConfig({ cwd: repo, forceReload: true }).identity).toEqual({
      autoLink: false,
      remote: 'fork'
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('identity.autoLink'));
    expect(readIdentityConfig(home, projectId)).toEqual({ autoLink: false, remote: 'fork' });
  });

  it('prefers the per-project remote over the global one', () => {
    write(path.join(home, 'config.json'), { identity: { remote: 'upstream' } });
    write(path.join(home, 'projects', 'p1', 'config.json'), { identity: { remote: 'fork' } });
    expect(readIdentityConfig(home, 'p1').remote).toBe('fork');
    expect(readIdentityConfig(home, 'other').remote).toBe('upstream');
  });

  it('ignores remote names that are not safe Git remote names', () => {
    write(path.join(home, 'config.json'), { identity: { remote: '--upload-pack=x' } });
    expect(readIdentityConfig(home).remote).toBe('origin');
  });
});
