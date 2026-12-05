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
    const held = tryAcquireSetupLease(`checkout:${roots[0]}`)!;
    const dead = spawnSync(process.execPath, ['-e', '0']);
    expect(dead.status).toBe(0);
    fs.writeFileSync(
      setupLeasePath(`checkout:${roots[1]}`),
      JSON.stringify({ pid: dead.pid, token: 'x'.repeat(32), startedAt: Date.now() })
    );
    const result = await upgradeExistingProjects({ log: vi.fn() });
    expect(result.updated).toEqual([roots[1]]);
    expect(completedRoots()).not.toContain(roots[0]);
    held.release();
    expect((await upgradeExistingProjects({ log: vi.fn() })).updated).toEqual([roots[0]]);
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
