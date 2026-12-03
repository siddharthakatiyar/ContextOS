import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildExecutionEnv,
  registerExecuteTool,
  hardenedGitArgs,
  repoScriptsAllowed,
  validateGitBranchArgs,
  validateSymlinkFollowOptions,
  validateTscArgs
} from '../../src/mcp/tools/execute.js';
import { validateCommandArguments } from '../../src/utils/command-guard.js';

describe('ctx_execute repo-script gate (execAllowRepoScripts)', () => {
  const orig = process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
  afterEach(() => {
    if (orig === undefined) delete process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
    else process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = orig;
  });

  it('defaults to disabled when the env var is unset', () => {
    delete process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
    expect(repoScriptsAllowed()).toBe(false);
  });

  it('is disabled by CONTEXTOS_EXEC_ALLOW_SCRIPTS=0', () => {
    process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = '0';
    expect(repoScriptsAllowed()).toBe(false);
  });

  it('is disabled by CONTEXTOS_EXEC_ALLOW_SCRIPTS=false', () => {
    process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = 'false';
    expect(repoScriptsAllowed()).toBe(false);
  });

  it('is enabled by CONTEXTOS_EXEC_ALLOW_SCRIPTS=1', () => {
    process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = '1';
    expect(repoScriptsAllowed()).toBe(true);
  });

  it('loads the repository script policy from the workspace root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-config-'));
    const previousRoot = process.env.CONTEXTOS_REPO_ROOT;
    try {
      fs.mkdirSync(path.join(root, '.contextos'));
      fs.writeFileSync(
        path.join(root, '.contextos', 'config.json'),
        JSON.stringify({ execAllowRepoScripts: true })
      );
      process.env.CONTEXTOS_REPO_ROOT = root;
      delete process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
      expect(repoScriptsAllowed()).toBe(true);
    } finally {
      if (previousRoot === undefined) delete process.env.CONTEXTOS_REPO_ROOT;
      else process.env.CONTEXTOS_REPO_ROOT = previousRoot;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('confines npm prefix values in equals and split forms', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-root-'));
    fs.mkdirSync(path.join(root, 'inside'));
    try {
      expect(validateCommandArguments(root, root, ['test', '--prefix=../outside'])).toContain(
        'traversal'
      );
      expect(validateCommandArguments(root, root, ['test', '--prefix', '../outside'])).toContain(
        'traversal'
      );
      expect(validateCommandArguments(root, root, ['test', '--runner-root=..'])).toContain(
        'traversal'
      );
      expect(validateCommandArguments(root, root, ['test', '-p../outside'])).toContain('traversal');
      expect(validateCommandArguments(root, root, ['test', '-C../outside'])).toContain('traversal');
      expect(validateCommandArguments(root, root, ['test', '--prefix=inside'])).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects global/script-shell execution switches', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-root-'));
    try {
      expect(validateCommandArguments(root, root, ['test', '--global'])).toContain('not allowed');
      expect(validateCommandArguments(root, root, ['test', '--script-shell=sh'])).toContain(
        'not allowed'
      );
      expect(validateCommandArguments(root, root, ['test', '--', '--run'])).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects recursive symlink-follow options, including combined short flags', () => {
    expect(validateSymlinkFollowOptions('find', ['-L', '.'])).toMatch(/symlink/i);
    expect(validateSymlinkFollowOptions('find', ['-follow', '.'])).toMatch(/symlink/i);
    expect(validateSymlinkFollowOptions('grep', ['-nR', 'needle', '.'])).toMatch(/symlink/i);
    expect(
      validateSymlinkFollowOptions('grep', ['--dereference-recursive', 'needle', '.'])
    ).toMatch(/symlink/i);
    expect(validateSymlinkFollowOptions('ls', ['-aL', '.'])).toMatch(/symlink/i);
    expect(validateSymlinkFollowOptions('tree', ['-al', '.'])).toMatch(/symlink/i);
    expect(validateSymlinkFollowOptions('ls', ['-la', '.'])).toBeNull();
    expect(validateSymlinkFollowOptions('grep', ['-r', 'needle', '.'])).toBeNull();
  });

  it('enforces prefix and symlink confinement through the registered handler', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-handler-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-handler-outside-'));
    const previousRoot = process.env.CONTEXTOS_REPO_ROOT;
    const previousScripts = process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
      fs.symlinkSync(outside, path.join(root, 'linked'), 'dir');
      process.env.CONTEXTOS_REPO_ROOT = root;
      process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = '1';

      let handler:
        | ((input: {
            command: string;
            cwd?: string;
          }) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>)
        | undefined;
      const server = {
        tool: (...args: unknown[]) => {
          handler = args[3] as typeof handler;
        }
      };
      registerExecuteTool(server as never);
      expect(handler).toBeDefined();

      const outsidePrefix = await handler!({ command: 'npm test --prefix=../outside', cwd: root });
      expect(outsidePrefix.isError).toBe(true);
      expect(outsidePrefix.content[0]?.text).toContain('traversal');

      const symlinkPath = await handler!({ command: 'cat linked/secret.txt', cwd: root });
      expect(symlinkPath.isError).toBe(true);
      expect(symlinkPath.content[0]?.text).toContain('traversal');
    } finally {
      if (previousRoot === undefined) delete process.env.CONTEXTOS_REPO_ROOT;
      else process.env.CONTEXTOS_REPO_ROOT = previousRoot;
      if (previousScripts === undefined) delete process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
      else process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS = previousScripts;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  describe('execution environment', () => {
    const previous = new Map<string, string | undefined>();
    const keys = ['NODE_OPTIONS', 'npm_config_prefix', 'AWS_SECRET_ACCESS_KEY', 'PATH'];

    beforeEach(() => {
      for (const key of keys) previous.set(key, process.env[key]);
    });

    afterEach(() => {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it('removes ambient runtime and secret variables while pinning npm paths', () => {
      process.env.NODE_OPTIONS = '--require=outside.js';
      process.env.npm_config_prefix = '/outside';
      process.env.AWS_SECRET_ACCESS_KEY = 'secret';
      const env = buildExecutionEnv('/workspace');

      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.npm_config_prefix).toBe('/workspace');
      expect(env.npm_config_global).toBe('false');
      expect(env.npm_config_userconfig).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
    });
  });
});

describe('ctx_execute write and mutation guards', () => {
  type Handler = (input: {
    command: string;
    cwd?: string;
  }) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
  let root: string;
  let handler: Handler;
  const previous = new Map<string, string | undefined>();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-exec-guards-'));
    for (const key of ['CONTEXTOS_REPO_ROOT', 'CONTEXTOS_EXEC_ALLOW_SCRIPTS']) {
      previous.set(key, process.env[key]);
    }
    process.env.CONTEXTOS_REPO_ROOT = root;
    delete process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
    const server = {
      tool: (...args: unknown[]) => {
        handler = args[3] as Handler;
      }
    };
    registerExecuteTool(server as never, root);
  });

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['-fprint', '-fprint0', '-fprintf', '-fls', '-FPRINT'])(
    'rejects find %s, which writes to a file',
    async (flag) => {
      const result = await handler({ command: `find . ${flag} out.txt`, cwd: root });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('Dangerous find flags');
      expect(fs.existsSync(path.join(root, 'out.txt'))).toBe(false);
    }
  );

  it('rejects tree -o, including combined short flags', async () => {
    for (const command of ['tree -o out.txt', 'tree -ao out.txt']) {
      const result = await handler({ command, cwd: root });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('tree -o');
    }
    expect(fs.existsSync(path.join(root, 'out.txt'))).toBe(false);
  });

  describe('git branch', () => {
    it.each([
      ['branch'],
      ['branch', '-a'],
      ['branch', '-vv'],
      ['branch', '--show-current'],
      ['branch', '--list', 'feat/*'],
      ['branch', '--contains', 'abc123'],
      ['branch', '--merged', 'main'],
      ['branch', '--sort=-committerdate', '--format=%(refname)']
    ])('allows listing: %j', (...args) => {
      expect(validateGitBranchArgs(args)).toBeNull();
    });

    it.each([
      ['branch', '-D', 'main'],
      ['branch', '-d', 'old'],
      ['branch', '-m', 'old', 'new'],
      ['branch', '-f', 'main', 'HEAD'],
      ['branch', '--delete', 'old'],
      ['branch', '--force', 'x'],
      ['branch', '--set-upstream-to=origin/main'],
      ['branch', '-u', 'origin/main'],
      ['branch', '--unset-upstream'],
      ['branch', '--edit-description'],
      ['branch', 'new-branch'],
      ['branch', '-v', 'new-branch'],
      ['branch', '--', 'x']
    ])('rejects mutation: %j', (...args) => {
      expect(validateGitBranchArgs(args)).toEqual(expect.any(String));
    });

    it('is enforced through the handler without touching refs', async () => {
      const result = await handler({ command: 'git branch -D main', cwd: root });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('git branch');
    });
  });

  it('rejects git options that run external programs', async () => {
    for (const command of [
      'git diff --ext-diff',
      'git log -p --textconv',
      'git diff --no-index a b'
    ]) {
      const result = await handler({ command, cwd: root });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('not allowed');
    }
  });

  it('injects hardening options ahead of the git subcommand and its arguments', () => {
    expect(hardenedGitArgs(['status', '--short'])).toEqual([
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.pager=cat',
      'status',
      '--short'
    ]);
    expect(hardenedGitArgs(['diff', '--', 'a.txt'])).toEqual([
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.pager=cat',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--',
      'a.txt'
    ]);
    expect(hardenedGitArgs(['log', '-1'])).toContain('--no-textconv');
  });

  describe('tsc', () => {
    it('requires --noEmit unless repository scripts are allowed', () => {
      expect(validateTscArgs([], false)).toContain('--noEmit');
      expect(validateTscArgs(['-p', 'tsconfig.json'], false)).toContain('--noEmit');
      expect(validateTscArgs(['--noEmit'], false)).toBeNull();
      expect(validateTscArgs(['-p', 'tsconfig.json', '--noEmit'], false)).toBeNull();
      expect(validateTscArgs(['--noEmit', 'false'], false)).toContain('--noEmit');
      expect(validateTscArgs(['--noEmit=false'], false)).toContain('--noEmit');
    });

    it('rejects build and file-writing options without the script opt-in', () => {
      for (const flag of [
        '--build',
        '-b',
        '--incremental',
        '--composite',
        '--outDir',
        '--outFile',
        '--declarationDir',
        '--generateTrace',
        '--tsBuildInfoFile'
      ]) {
        expect(validateTscArgs(['--noEmit', flag, 'x'], false)).toContain('can write files');
      }
    });

    it('allows emit when repository scripts are enabled', () => {
      expect(validateTscArgs([], true)).toBeNull();
      expect(validateTscArgs(['--build'], true)).toBeNull();
    });

    it('is enforced through the handler', async () => {
      const result = await handler({ command: 'tsc', cwd: root });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('--noEmit');
    });
  });
});
