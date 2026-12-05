import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';

let temp: string;
let registry: WorkspaceRegistry;
function repository(name: string): string {
  const root = path.join(temp, name);
  fs.mkdirSync(root, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'i'
  );
  return root;
}

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-selector-')));
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(temp, 'home'));
  registry = new WorkspaceRegistry(path.join(temp, 'home', '.contextos'));
});
afterEach(() => {
  registry.close();
  vi.restoreAllMocks();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('WorkspaceRegistry.project selector resolution', () => {
  it('resolves the selector path at most once per call, however many projects exist', () => {
    const roots = Array.from({ length: 6 }, (_, i) => repository(`repo-${i}`));
    const sources = roots.map((root) => registry.register(root));
    const spy = vi.spyOn(fs, 'realpathSync');
    for (const source of sources) {
      spy.mockClear();
      expect(registry.project(source.projectId).id).toBe(source.projectId);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      spy.mockClear();
      expect(registry.project(source.name).id).toBe(source.projectId);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    }
  });

  it('resolves a path with one realpath call regardless of how many projects exist', () => {
    const roots = Array.from({ length: 8 }, (_, i) => repository(`repo-${i}`));
    const sources = roots.map((root) => registry.register(root));
    const spy = vi.spyOn(fs, 'realpathSync');
    expect(registry.project(roots[7]).id).toBe(sources[7].projectId);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('keeps a moved checkout resolving to its own project and never to another one', () => {
    const a = repository('a');
    const b = repository('b');
    const sourceA = registry.register(a);
    const sourceB = registry.register(b);
    expect(registry.project(a).id).toBe(sourceA.projectId);
    const moved = path.join(temp, 'a-moved');
    fs.renameSync(a, moved);
    // The registered path is unchanged and nothing is remembered about it: it still names project A
    // (now unavailable), the new location is unknown, and project B is unaffected.
    expect(registry.project(a).id).toBe(sourceA.projectId);
    expect(() => registry.project(moved)).toThrow(/Unknown repository\/project/);
    expect(registry.project(b).id).toBe(sourceB.projectId);
  });

  it('resolves a path that is later replaced by a symlink to another project', () => {
    const a = repository('a');
    const b = repository('b');
    const sourceA = registry.register(a);
    const sourceB = registry.register(b);
    expect(registry.project(a).id).toBe(sourceA.projectId);
    fs.renameSync(a, path.join(temp, 'a-old'));
    fs.symlinkSync(b, a);
    expect(registry.project(a).id).toBe(sourceB.projectId);
  });

  it('follows a symlink that is retargeted between calls', () => {
    const one = repository('one');
    const two = repository('two');
    const first = registry.register(one);
    const second = registry.register(two);
    const link = path.join(temp, 'link');
    fs.symlinkSync(one, link);
    expect(registry.project(link).id).toBe(first.projectId);
    fs.unlinkSync(link);
    fs.symlinkSync(two, link);
    expect(registry.project(link).id).toBe(second.projectId);
  });

  it('keeps the original precedence when a relative path collides with another project name', () => {
    // Project "alpha" lives at <temp>/cwd/repo; project "repo" lives at <temp>/other/repo. From
    // <temp>/cwd the selector "repo" is both alpha's relative path and the other project's name.
    // Projects are checked in name order against ID, name and path, so alpha wins.
    const alphaRoot = repository(path.join('cwd', 'repo'));
    const otherRoot = repository(path.join('other', 'repo'));
    const alpha = registry.register(alphaRoot, { name: 'alpha' });
    const other = registry.register(otherRoot, { name: 'repo' });
    const previous = process.cwd();
    process.chdir(path.join(temp, 'cwd'));
    try {
      expect(registry.project('repo').id).toBe(alpha.projectId);
    } finally {
      process.chdir(previous);
    }
    expect(registry.project('repo').id).toBe(other.projectId);
  });
});
