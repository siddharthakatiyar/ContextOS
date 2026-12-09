import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { verifiedDaemonProcess } from './daemon-process.js';
export { verifiedDaemonProcess } from './daemon-process.js';
import { WorkspaceRegistry } from '../../core/workspace/registry.js';
import { WorkspaceRuntime } from '../../core/workspace/runtime.js';
import { discoverProject } from '../../core/workspace/discovery.js';
import { getPackageVersion } from '../../utils/version.js';
import { assertNoSymlinkInPath, writePrivateStateFile } from '../../utils/secure-state.js';
import {
  createUpgradeLock,
  UpgradeLockHeldError,
  getActiveUpgradeToken,
  waitForUpgradeToFinish
} from '../../core/updater/upgrade-lock.js';
import { acquireSetupLease, tryAcquireSetupLease } from '../../core/updater/setup-lease.js';
import { requestDaemon } from '../commands/upgrade.js';
import { refreshProjectSetup } from '../commands/init.js';

const SETUP_REVISION = '1';
const STOP_TIMEOUT_MS = 120_000;

interface SetupState {
  revision: string;
  roots: string[];
}
export interface InstallationSetupResult {
  updated: string[];
  unavailable: string[];
  errors: { root: string; error: string }[];
}
export interface InstallationSetupOptions {
  cwd?: string;
  index?: boolean;
  log?: (message: string) => void;
  preserveActiveClients?: boolean;
  /** Test and benchmark hook: called at lock-acquired, lock-released and checkout-start. */
  onPhase?: (event: 'lock-acquired' | 'lock-released' | 'checkout-start') => void | Promise<void>;
}

/** Discover only prior registrations and legacy state; never crawl the user's home. */
export function existingProjectRoots(cwd?: string, home = os.homedir()): string[] {
  const roots = new Set<string>();
  const state = path.join(home, '.contextos');
  const registry = path.join(state, 'registry.db');
  let importLegacy = true;
  if (fs.existsSync(registry)) {
    assertNoSymlinkInPath(registry);
    const db = new Database(registry, { readonly: true });
    try {
      const hasMetadata = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='registry_metadata' AND type='table'")
        .get();
      if (hasMetadata)
        importLegacy = !db
          .prepare("SELECT 1 FROM registry_metadata WHERE key='legacy_imported' AND value='1'")
          .get();
      const migrated =
        hasMetadata &&
        db
          .prepare("SELECT 1 FROM registry_metadata WHERE key='groups_migrated' AND value='1'")
          .get();
      for (const table of migrated ? ['repositories'] : ['repositories', 'legacy_repositories']) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(table))
          continue;
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        const active = columns.some((column) => column.name === 'active');
        const filter = active
          ? ' WHERE active=1 AND worktree_id IN (SELECT id FROM worktrees WHERE removed=0)'
          : '';
        for (const row of db.prepare(`SELECT root_path FROM ${table}${filter}`).all() as {
          root_path: string;
        }[])
          roots.add(row.root_path);
      }
    } finally {
      db.close();
    }
  }
  const legacy = path.join(state, 'workspaces.json');
  if (importLegacy && fs.existsSync(legacy)) {
    assertNoSymlinkInPath(legacy);
    const workspaces = JSON.parse(fs.readFileSync(legacy, 'utf8')) as Record<
      string,
      { repos?: string[] }
    >;
    for (const workspace of Object.values(workspaces))
      for (const root of workspace.repos ?? []) roots.add(root);
  }
  if (cwd) {
    try {
      const canonical = fs.realpathSync(cwd);
      const discovery = discoverProject(canonical);
      const root =
        discovery.worktrees
          .filter(
            (tree) => canonical === tree.rootPath || canonical.startsWith(tree.rootPath + path.sep)
          )
          .sort((a, b) => b.rootPath.length - a.rootPath.length)[0]?.rootPath ?? canonical;
      if (fs.existsSync(path.join(root, '.contextos', 'index.db'))) {
        roots.add(root);
      }
    } catch {
      // Missing paths are retained when registered, but never guessed from parents.
    }
  }
  return [
    ...new Set(
      [...roots].map((root) => {
        try {
          return fs.realpathSync(root);
        } catch {
          return path.resolve(root);
        }
      })
    )
  ];
}

function readState(file: string, revision: string): Set<string> {
  try {
    assertNoSymlinkInPath(file);
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as SetupState;
    return new Set(state.revision === revision ? state.roots : []);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError)
      return new Set();
    throw error;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface InstallationDaemonAdapters {
  alive(pid: number): boolean;
  verified(pid: number): boolean;
  request: typeof requestDaemon;
  terminate(pid: number): void;
  wait(pid: number): Promise<boolean>;
}
const daemonAdapters: InstallationDaemonAdapters = {
  alive,
  verified: verifiedDaemonProcess,
  request: requestDaemon,
  terminate: (pid) => process.kill(pid, 'SIGTERM'),
  async wait(pid) {
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (alive(pid) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    return !alive(pid);
  }
};

/** Gracefully drain old daemons; verify both their control protocol and process identity. */
export async function stopInstallationDaemon(
  projectDir: string,
  pidFile: string,
  token: string,
  restartCurrentVersion: boolean,
  adapters = daemonAdapters,
  preserveActiveClients = false
): Promise<boolean> {
  assertNoSymlinkInPath(pidFile);
  if (!fs.existsSync(pidFile)) return true;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid daemon PID: ${pidFile}`);
  if (!adapters.alive(pid)) return true;
  if (!adapters.verified(pid))
    throw new Error(`Cannot verify ContextOS daemon PID ${pid}; stop it manually before retrying.`);
  const version = await adapters.request(projectDir, 'get-version', token, undefined, 3000);
  if (!version.ok || !version.version)
    throw new Error(
      `Cannot verify daemon control for PID ${pid}; stop it manually before retrying.`
    );
  if (!restartCurrentVersion && version.version === getPackageVersion()) return true;
  const response = await adapters.request(
    projectDir,
    'prepare-upgrade',
    token,
    version.version,
    STOP_TIMEOUT_MS
  );
  // Older daemons refuse control shutdown with attached MCP clients. Their normal
  // SIGTERM handler drains indexing too; only use it after verifying ownership.
  if (!response.ok) {
    if (!/active MCP|MCP connections|MCP clients/i.test(response.error ?? ''))
      throw new Error(`Daemon ${pid} could not drain: ${response.error ?? 'unknown error'}`);
    if (preserveActiveClients) return false;
    if (Number(fs.readFileSync(pidFile, 'utf8').trim()) !== pid || !adapters.verified(pid))
      throw new Error(`Daemon identity changed for PID ${pid}; retry setup.`);
    adapters.terminate(pid);
  } else if (response.version !== version.version) {
    throw new Error(`Daemon ${pid} changed versions while preparing setup; retry.`);
  }
  if (!(await adapters.wait(pid)))
    throw new Error(
      `Daemon ${pid} is still draining; retry after indexing finishes. No forced termination was attempted.`
    );
  return true;
}

function writeStateAtomically(file: string, data: string): void {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writePrivateStateFile(temporary, data);
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* Best effort. */
    }
    throw error;
  }
}

/** Record finished checkouts without losing entries written by a concurrent setup process. */
async function markCompleted(
  stateFile: string,
  revision: string,
  roots: Iterable<string>
): Promise<Set<string>> {
  const lease = await acquireSetupLease(`state:${stateFile}`);
  try {
    const merged = readState(stateFile, revision);
    for (const root of roots) merged.add(root);
    writeStateAtomically(stateFile, JSON.stringify({ revision, roots: [...merged] }));
    return merged;
  } finally {
    lease.release();
  }
}

/** Release the global lock if the process is terminated while holding it. */
function releaseLockOnTermination(release: () => void): () => void {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = signals.map((signal) => {
    const handler = () => {
      release();
      process.removeListener(signal, handler);
      // Keep the default behavior: terminate unless something else handles this signal.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  process.on('exit', release);
  return () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    process.removeListener('exit', release);
  };
}

/**
 * Run after a global install, or once on first use of a legacy project.
 *
 * Two phases keep the global upgrade lock short. Under the lock (time independent of how much
 * per-checkout work there is): stop old daemons and register any checkout that is missing. Outside it: per-checkout instruction/config refresh and optional
 * indexing, guarded only by a per-project lease and recorded in the setup state file as each
 * checkout finishes. That work is idempotent, so a process killed midway is simply redone.
 */
export async function upgradeExistingProjects(
  options: InstallationSetupOptions = {}
): Promise<InstallationSetupResult> {
  const result: InstallationSetupResult = { updated: [], unavailable: [], errors: [] };
  if (process.env.CONTEXTOS_SKIP_SETUP === '1') return result;
  const log =
    options.log ?? ((message: string) => process.stderr.write(`[ContextOS] ${message}\n`));
  const phase = options.onPhase ?? (() => undefined);
  const home = os.homedir();
  const stateHome = path.join(home, '.contextos');
  const stateFile = path.join(stateHome, 'installation-setup.json');
  const revision = `${getPackageVersion()}:${SETUP_REVISION}`;
  const roots = existingProjectRoots(options.cwd, home);
  if (!roots.length) return result;
  let completed = readState(stateFile, revision);
  const pending = roots.filter((root) => !completed.has(root));
  if (!pending.length) return result;
  await waitForUpgradeToFinish();
  const inherited = getActiveUpgradeToken();
  let lock: ReturnType<typeof createUpgradeLock> | undefined;
  if (!(inherited && process.env.CONTEXTOS_UPGRADE_TOKEN === inherited)) {
    // Several sessions can start at once on first use. The check above and the exclusive create
    // below are not atomic, so losing the race is expected: wait for the winner, then either
    // find nothing left to do or take the lock ourselves. Never fail the launch for it.
    for (;;) {
      try {
        lock = createUpgradeLock();
        break;
      } catch (error) {
        if (!(error instanceof UpgradeLockHeldError)) throw error;
        await waitForUpgradeToFinish();
        completed = readState(stateFile, revision);
        if (roots.every((root) => completed.has(root))) return result;
      }
    }
  }
  const token = lock?.token ?? inherited!;
  const prepared: string[] = [];
  const stopWatching = lock ? releaseLockOnTermination(lock.release) : undefined;
  try {
    await phase('lock-acquired');
    // Another installer may have completed setup while this process waited.
    completed = readState(stateFile, revision);
    const remaining = roots.filter((root) => !completed.has(root));
    if (!remaining.length) return result;
    log('Updating existing projects; legacy indexes and user-written instructions are retained.');
    const sharedStopped = await stopInstallationDaemon(
      path.join(stateHome, 'runtime'),
      path.join(stateHome, 'runtime', 'daemon.pid'),
      token,
      // Older owners read their version from disk after npm replaces the package.
      // Before any checkout completes this setup revision, restart that verified
      // owner even when it now reports the newly installed manifest's version.
      completed.size === 0,
      daemonAdapters,
      options.preserveActiveClients
    );
    if (!sharedStopped) {
      log('Project setup is deferred while ContextOS clients are connected.');
      return result;
    }
    for (const root of roots) {
      const stopped = await stopInstallationDaemon(
        root,
        path.join(root, '.contextos', 'daemon.pid'),
        token,
        true,
        daemonAdapters,
        options.preserveActiveClients
      );
      if (!stopped) {
        log('Project setup is deferred while ContextOS clients are connected.');
        return result;
      }
    }
    // Registering a missing checkout is the only per-checkout work that must be serialised with
    // daemon start-up, so it stays under the lock; the registry applies each registration
    // atomically. Re-reading each project's worktrees from Git (reconcile) is not needed for
    // that and runs per checkout below.
    const registry = new WorkspaceRegistry();
    try {
      const present = remaining.filter((root) => fs.existsSync(root));
      for (const root of remaining) if (!present.includes(root)) result.unavailable.push(root);
      for (const root of present) {
        try {
          if (!registry.active(root)) registry.register(root);
          prepared.push(root);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.errors.push({ root, error: message });
          log(`${root}: setup will retry on next use: ${message}`);
        }
      }
    } finally {
      registry.close();
    }
  } finally {
    stopWatching?.();
    lock?.release();
    await phase('lock-released');
  }
  if (!prepared.length) return result;

  // Per-checkout work, outside the global lock.
  const registry = new WorkspaceRegistry();
  const runtime = new WorkspaceRuntime(registry);
  try {
    for (const root of prepared) {
      if (readState(stateFile, revision).has(root)) continue;
      const source = registry.active(root);
      if (!source) {
        result.errors.push({ root, error: `Checkout is no longer registered: ${root}` });
        log(`${root}: setup will retry on next use: Checkout is no longer registered`);
        continue;
      }
      // Setup reconciles and refreshes every worktree of the project, so the lease is per project.
      let lease: ReturnType<typeof tryAcquireSetupLease>;
      try {
        lease = tryAcquireSetupLease(`project:${source.projectId}`);
      } catch (error) {
        // An abandoned lease that cannot be reclaimed: report it rather than skip silently forever.
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ root, error: message });
        log(`${root}: setup will retry on next use: ${message}`);
        continue;
      }
      // Another session is already setting this project up.
      if (!lease) continue;
      try {
        if (readState(stateFile, revision).has(root)) continue;
        await phase('checkout-start');
        registry.reconcile(source.projectId);
        const views = registry
          .listAll()
          .filter((view) => view.projectId === source.projectId && view.active);
        const refreshed: string[] = [];
        for (const view of views) {
          if (!fs.existsSync(view.rootPath)) continue;
          // Keep memberships and existing explicit MCP commands unchanged.
          for (const warning of refreshProjectSetup(view.rootPath))
            log(`${view.rootPath}: ${warning}`);
          if (options.index) await runtime.get(view).index(false, log);
          refreshed.push(view.rootPath);
        }
        await markCompleted(stateFile, revision, [...refreshed, root]);
        result.updated.push(root);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ root, error: message });
        log(`${root}: setup will retry on next use: ${message}`);
      } finally {
        lease.release();
      }
    }
  } finally {
    await runtime.close();
    registry.close();
  }
  if (result.updated.length)
    log(
      `Updated ${result.updated.length} project checkout(s). ${options.index ? 'Indexing is complete.' : 'Indexes rebuild automatically on next use.'} Reconnect your coding agent to load refreshed tools.`
    );
  return result;
}
