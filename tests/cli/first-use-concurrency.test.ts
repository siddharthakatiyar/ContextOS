import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { upgradeExistingProjects } from '../../src/cli/utils/installation-setup.js';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { setupLeasePath, tryAcquireSetupLease } from '../../src/core/updater/setup-lease.js';

const SRC = path.resolve('src/cli/utils/installation-setup.ts');
const TSX = path.resolve('node_modules/.bin/tsx');

describe('first-use setup under concurrency', () => {
  let temporary: string;
  let home: string;
  let roots: string[];
  const lockFile = () => path.join(home, '.contextos', 'upgrade.lock');
  const stateFile = () => path.join(home, '.contextos', 'installation-setup.json');
  const completedRoots = (): string[] =>
    (JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as { roots: string[] }).roots;
  function registeredRoots(): string[] {
    const db = new Database(path.join(home, '.contextos', 'registry.db'), { readonly: true });
    try {
      return (
        db.prepare('SELECT root_path FROM repositories').all() as { root_path: string }[]
      ).map((row) => row.root_path);
    } finally {
      db.close();
    }
  }
  function register(count: number) {
    const registry = new WorkspaceRegistry();
    for (let index = 0; index < count; index++) {
      const dir = path.join(temporary, `repo-${index}`);
      fs.mkdirSync(dir);
      execFileSync('git', ['init', '-q'], { cwd: dir });
      registry.register(dir);
      roots.push(dir);
    }
    registry.close();
  }
  function projectIdOf(root: string): string {
    const registry = new WorkspaceRegistry();
    try {
      return registry.active(root)!.projectId;
    } finally {
      registry.close();
    }
  }
  beforeEach(() => {
    temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-firstuse-')));
    home = path.join(temporary, 'home');
    fs.mkdirSync(home);
    roots = [];
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('CONTEXTOS_SKIP_SETUP', '0');
    for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'COPILOT_HOME'])
      vi.stubEnv(name, '');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  it('holds the global lock only briefly and never during per-checkout work', async () => {
    register(12);
    const events: [string, number][] = [];
    const lockedDuringCheckout: boolean[] = [];
    const started = performance.now();
    const result = await upgradeExistingProjects({
      log: vi.fn(),
      onPhase: (event) => {
        events.push([event, performance.now()]);
        if (event === 'checkout-start') lockedDuringCheckout.push(fs.existsSync(lockFile()));
      }
    });
    const total = performance.now() - started;
    expect(result.errors).toEqual([]);
    expect(result.updated.sort()).toEqual([...roots].sort());
    expect(lockedDuringCheckout).toHaveLength(12);
    expect(lockedDuringCheckout.every((locked) => !locked)).toBe(true);
    const held =
      events.find(([event]) => event === 'lock-released')![1] -
      events.find(([event]) => event === 'lock-acquired')![1];
    // Before the split the lock covered the whole run (held ~= total).
    expect(held).toBeLessThan(total / 4);
  });

  it('does each checkout once, registers each once and leaves no lock or lease behind', async () => {
    register(10);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => upgradeExistingProjects({ log: vi.fn() }))
    );
    expect(results.flatMap((result) => result.errors)).toEqual([]);
    const updated = results.flatMap((result) => result.updated);
    expect(updated.sort()).toEqual([...roots].sort());
    expect(new Set(updated).size).toBe(updated.length);
    expect(registeredRoots().sort()).toEqual([...roots].sort());
    expect(completedRoots().sort()).toEqual([...roots].sort());
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(fs.readdirSync(path.join(home, '.contextos', 'setup-leases'))).toEqual([]);
    // Every view is fully registered, none half-initialised.
    const registry = new WorkspaceRegistry();
    expect(registry.listAll().every((view) => view.state !== 'registering')).toBe(true);
    registry.close();
    // A later launch has nothing to do.
    expect((await upgradeExistingProjects({ log: vi.fn() })).updated).toEqual([]);
  });

  it('registers a missing checkout exactly once when sessions race on first use', async () => {
    const dir = path.join(temporary, 'legacy');
    fs.mkdirSync(path.join(dir, '.contextos'), { recursive: true });
    const workspaces = { default: { repos: [dir] } };
    fs.mkdirSync(path.join(home, '.contextos'));
    fs.writeFileSync(path.join(home, '.contextos', 'workspaces.json'), JSON.stringify(workspaces));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => upgradeExistingProjects({ log: vi.fn() }))
    );
    expect(results.flatMap((result) => result.errors)).toEqual([]);
    expect(registeredRoots()).toEqual([dir]);
  });

  it('skips a checkout leased by a live session and redoes one leased by a dead process', async () => {
    register(2);
    const held = tryAcquireSetupLease(`project:${projectIdOf(roots[0])}`)!;
    const dead = spawnSync(process.execPath, ['-e', '0']);
    expect(dead.status).toBe(0);
    fs.writeFileSync(
      setupLeasePath(`project:${projectIdOf(roots[1])}`),
      JSON.stringify({ pid: dead.pid, token: 'x'.repeat(32), startedAt: Date.now() })
    );
    const result = await upgradeExistingProjects({ log: vi.fn() });
    expect(result.updated).toEqual([roots[1]]);
    expect(completedRoots()).not.toContain(roots[0]);
    held.release();
    expect((await upgradeExistingProjects({ log: vi.fn() })).updated).toEqual([roots[0]]);
  });

  it('serialises sessions on different worktrees of one project (lease is per project)', async () => {
    const main = path.join(temporary, 'main');
    fs.mkdirSync(main);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { cwd: main });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const sibling = path.join(temporary, 'sibling');
    git('worktree', 'add', '-q', sibling);
    const registry = new WorkspaceRegistry();
    registry.register(main);
    registry.register(sibling);
    registry.close();
    roots.push(main, sibling);
    expect(projectIdOf(main)).toBe(projectIdOf(sibling));

    // A session working on `main` holds the project lease: a session on `sibling` must not touch
    // the shared files, even though its own checkout has no lease of its own.
    const held = tryAcquireSetupLease(`project:${projectIdOf(main)}`)!;
    const skipped = await upgradeExistingProjects({ log: vi.fn() });
    expect(skipped.updated).toEqual([]);
    expect(fs.existsSync(path.join(sibling, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(main, 'AGENTS.md'))).toBe(false);
    held.release();

    // Racing sessions refresh each worktree once and leave intact files and no temp files.
    const results = await Promise.all(
      Array.from({ length: 4 }, () => upgradeExistingProjects({ log: vi.fn() }))
    );
    expect(results.flatMap((result) => result.errors)).toEqual([]);
    expect(completedRoots().sort()).toEqual([main, sibling].sort());
    for (const dir of [main, sibling]) {
      expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8').length).toBeGreaterThan(0);
      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    }
  });

  it('lets exactly one of many concurrent reclaimers take a dead lease', async () => {
    const dead = spawnSync(process.execPath, ['-e', '0']);
    const key = 'project:reclaim-race';
    fs.mkdirSync(path.dirname(setupLeasePath(key)), { recursive: true });
    fs.writeFileSync(
      setupLeasePath(key),
      JSON.stringify({ pid: dead.pid, token: 'd'.repeat(32), startedAt: Date.now() })
    );
    const go = path.join(temporary, 'go');
    const lease = path.resolve('src/core/updater/setup-lease.ts');
    const script = `import fs from 'node:fs';
      import { tryAcquireSetupLease } from ${JSON.stringify(lease)};
      while (!fs.existsSync(${JSON.stringify(go)})) {}
      const owner = tryAcquireSetupLease(${JSON.stringify(key)});
      fs.writeSync(1, owner ? 'OWNER' : 'NONE');
      if (owner) await new Promise((resolve) => setTimeout(resolve, 2500));`;
    const file = path.join(temporary, 'reclaim.mts');
    fs.writeFileSync(file, script);
    const outputs = Array.from({ length: 8 }, () => {
      const child = spawn(TSX, [file], {
        env: { ...process.env, HOME: home },
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return new Promise<string>((resolve) => {
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk));
        child.on('exit', () => resolve(out));
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.writeFileSync(go, '');
    const seen = await Promise.all(outputs);
    expect(seen.filter((out) => out === 'OWNER')).toHaveLength(1);
    expect(seen.filter((out) => out === 'NONE')).toHaveLength(7);
  }, 60_000);

  it('lets exactly one of many concurrent reclaimers through a dead reclaim guard', async () => {
    const dead = spawnSync(process.execPath, ['-e', '0']);
    const key = 'project:reclaim-guard-race';
    fs.mkdirSync(path.dirname(setupLeasePath(key)), { recursive: true });
    fs.writeFileSync(
      setupLeasePath(key),
      JSON.stringify({ pid: dead.pid, token: 'd'.repeat(32), startedAt: Date.now() })
    );
    fs.writeFileSync(
      `${setupLeasePath(key)}.reclaim`,
      JSON.stringify({ pid: dead.pid, token: 'g'.repeat(32), startedAt: Date.now() })
    );
    const go = path.join(temporary, 'go');
    const lease = path.resolve('src/core/updater/setup-lease.ts');
    const script = `import fs from 'node:fs';
      import { tryAcquireSetupLease } from ${JSON.stringify(lease)};
      while (!fs.existsSync(${JSON.stringify(go)})) {}
      const owner = tryAcquireSetupLease(${JSON.stringify(key)});
      fs.writeSync(1, owner ? 'OWNER' : 'NONE');
      if (owner) await new Promise((resolve) => setTimeout(resolve, 2500));`;
    const file = path.join(temporary, 'reclaim.mts');
    fs.writeFileSync(file, script);
    const outputs = Array.from({ length: 8 }, () => {
      const child = spawn(TSX, [file], {
        env: { ...process.env, HOME: home },
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return new Promise<string>((resolve) => {
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk));
        child.on('exit', () => resolve(out));
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.writeFileSync(go, '');
    const seen = await Promise.all(outputs);
    expect(seen.filter((out) => out === 'OWNER')).toHaveLength(1);
    expect(seen.filter((out) => out === 'NONE')).toHaveLength(7);
  }, 60_000);

  it('takes over a reclaim guard left by a dead reclaimer at once, but never a live one', () => {
    const key = 'project:guard';
    const file = setupLeasePath(key);
    const guard = `${file}.reclaim`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', '0']);
    const record = (pid: number, token: string) =>
      JSON.stringify({ pid, token, startedAt: Date.now() });
    fs.writeFileSync(file, record(dead.pid!, 'd'.repeat(32)));
    // A live reclaimer (this process) holds the guard: nobody may take the dead lease meanwhile.
    fs.writeFileSync(guard, record(process.pid, 'g'.repeat(32)));
    expect(tryAcquireSetupLease(key)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(guard, 'utf8')).token).toBe('g'.repeat(32));
    // Its holder died: the guard and the dead lease are cleared and the lease taken, with no wait.
    fs.writeFileSync(guard, record(dead.pid!, 'h'.repeat(32)));
    const lease = tryAcquireSetupLease(key)!;
    expect(lease).toBeDefined();
    expect(fs.existsSync(guard)).toBe(false);
    lease.release();
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it('does not delete a live lease that replaced the dead one it was about to reclaim', () => {
    const key = 'project:replaced';
    const file = setupLeasePath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', '0']);
    fs.writeFileSync(
      file,
      JSON.stringify({ pid: dead.pid, token: 'd'.repeat(32), startedAt: Date.now() })
    );
    const first = tryAcquireSetupLease(key)!;
    expect(first).toBeDefined();
    // A second reclaimer that judged the old file dead must find the live lease instead.
    expect(tryAcquireSetupLease(key)).toBeUndefined();
    first.release();
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  it('never loses a roots entry when many sessions record completion at once', async () => {
    register(8);
    await Promise.all(Array.from({ length: 8 }, () => upgradeExistingProjects({ log: vi.fn() })));
    expect(completedRoots().sort()).toEqual([...roots].sort());
  });

  // tsx relays a child's fatal signal as a 128+n exit code.
  const killedBy = (
    exit: { code: number | null; signal: string | null },
    signal: string,
    code: number
  ) => exit.signal === signal || exit.code === code;

  function runChild(script: string): Promise<{ code: number | null; signal: string | null }> {
    const file = path.join(temporary, 'child.mts');
    fs.writeFileSync(file, script);
    return new Promise((resolve) => {
      const child = spawn(TSX, [file], {
        env: { ...process.env, HOME: home, CONTEXTOS_SKIP_SETUP: '0' },
        stdio: 'ignore'
      });
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  it('recovers after a process is killed in the middle of per-checkout setup', async () => {
    register(6);
    const crashed = await runChild(
      `import { upgradeExistingProjects } from ${JSON.stringify(SRC)};
       let started = 0;
       await upgradeExistingProjects({
         log() {},
         onPhase(event) { if (event === 'checkout-start' && ++started === 3) process.kill(process.pid, 'SIGKILL'); }
       });`
    );
    expect(killedBy(crashed, 'SIGKILL', 137)).toBe(true);
    // Two checkouts finished; the third's lease is left behind by the dead process.
    expect(completedRoots()).toHaveLength(2);
    expect(fs.existsSync(lockFile())).toBe(false);
    const result = await upgradeExistingProjects({ log: vi.fn() });
    expect(result.errors).toEqual([]);
    expect(result.updated).toHaveLength(4);
    expect(completedRoots().sort()).toEqual([...roots].sort());
    expect(registeredRoots().sort()).toEqual([...roots].sort());
  }, 60_000);

  it('releases the global lock when terminated while holding it', async () => {
    register(2);
    const terminated = await runChild(
      `import { upgradeExistingProjects } from ${JSON.stringify(SRC)};
       await upgradeExistingProjects({
         log() {},
         async onPhase(event) {
           if (event === 'lock-acquired') {
             process.kill(process.pid, 'SIGTERM');
             await new Promise((resolve) => setTimeout(resolve, 30_000));
           }
         }
       });`
    );
    expect(killedBy(terminated, 'SIGTERM', 143)).toBe(true);
    expect(fs.existsSync(lockFile())).toBe(false);
    expect((await upgradeExistingProjects({ log: vi.fn() })).updated).toHaveLength(2);
  }, 60_000);
});
