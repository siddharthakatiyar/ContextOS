import crypto from 'node:crypto';
import { infraFingerprint, INFRA_PATTERNS } from '../indexer/infra-fingerprint.js';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DB } from '../storage/database.js';
import { loadConfig } from '../../config/index.js';
import {
  BackgroundIndexer,
  INDEXER_VERSION,
  discoverRepoFiles
} from '../daemon/background-indexer.js';
import { startWatcher, type ContextOSWatcher } from '../watcher/index.js';
import { Indexer, indexFileHash } from '../indexer/index.js';
import { backfillAllEmbeddings } from '../embeddings/index.js';
import { GraphStore } from '../knowledge/graph-store.js';
import { scheduleInfraImport } from '../infra/scheduler.js';
import {
  WorkspaceRegistry,
  type RepositorySource,
  type ScopeSelectors,
  type RetrievalScope
} from './registry.js';
import { bindRepository } from './identity.js';
import {
  assertNoSymlinkInPath,
  secureBoundSocket,
  removePrivateStateFile,
  getDaemonControlSocketPath,
  writePrivateStateFile
} from '../../utils/secure-state.js';
import { resolveWithinWorkspace } from '../../utils/fs-guard.js';
import { getPackageVersion } from '../../utils/version.js';
import { getErrorMessage } from '../../utils/errors.js';
import { ReadinessChangedError } from './readiness.js';

type Owner = { pid: number; token: string; endpoint: string; protocol: number };
export type IndexRequest = {
  action: 'index' | 'file' | 'status' | 'embeddings' | 'watch';
  file?: string;
  force?: boolean;
  failedOnly?: boolean;
  layer?: import('../storage/types.js').Layer;
  workspaceName?: string;
};
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
/** Capture both the checked-out ref and its commit; detached HEAD is supported. */
function checkoutIdentityReader(
  root: string,
  gitDir: string | null,
  commonDir: string | null
): () => string | undefined {
  if (!gitDir || !commonDir) return () => undefined;
  return () => {
    // Use the discovered directories, but recheck Git's filesystem routing so a
    // replaced worktree pointer cannot keep reading the old checkout identity.
    const marker = path.join(root, '.git');
    const actualGitDir = fs.statSync(marker).isDirectory()
      ? marker
      : path.resolve(
          root,
          fs
            .readFileSync(marker, 'utf8')
            .replace(/^gitdir: /, '')
            .trim()
        );
    const commonFile = path.join(actualGitDir, 'commondir');
    const actualCommonDir = fs.existsSync(commonFile)
      ? path.resolve(actualGitDir, fs.readFileSync(commonFile, 'utf8').trim())
      : actualGitDir;
    if (
      fs.realpathSync(actualGitDir) !== fs.realpathSync(gitDir) ||
      fs.realpathSync(actualCommonDir) !== fs.realpathSync(commonDir)
    )
      throw new ReadinessChangedError(
        `Git checkout identity changed: ${root}. Retry after reconciliation.`
      );
    // Git holds this lock while replacing checkout files. HEAD is updated only
    // near the end of a checkout, so checking HEAD alone misses that window.
    if (fs.existsSync(path.join(gitDir, 'index.lock')))
      throw new Error(`Git checkout or index update is in progress: ${root}`);
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    let commit = '';
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5);
      // Git normally stores branch refs in the common directory. Packed refs
      // are included as a fallback, including unborn branches with no ref.
      try {
        commit = fs.readFileSync(path.join(commonDir, ref), 'utf8').trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try {
          const packed = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8');
          commit =
            packed
              .split('\n')
              .find((line) => line.endsWith(` ${ref}`))
              ?.split(' ')[0] ?? '';
        } catch (packedError) {
          if ((packedError as NodeJS.ErrnoException).code !== 'ENOENT') throw packedError;
        }
      }
    } else {
      commit = head;
    }
    return `${gitDir}\n${head}\n${commit}`;
  };
}
export function configFingerprint(root: string, includeInfrastructure = true): string {
  const config = loadConfig({ cwd: root, forceReload: true });
  const infrastructure = includeInfrastructure
    ? infraFingerprint(root, config)
    : {
        patterns: config.indexablePatterns.filter((p) => !INFRA_PATTERNS.includes(p)),
        infra: undefined
      };
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        patterns: infrastructure.patterns,
        ignore: config.ignorePatterns,
        chunk: config.maxChunkTokens,
        symbol: config.maxSymbolChunkTokens,
        embeddings: config.embeddingsEnabled,
        indexer: INDEXER_VERSION === 3 ? 2 : INDEXER_VERSION, // Keep v3 upgrades scoped to infra views.
        infra: infrastructure.infra
      })
    )
    .digest('hex');
}

export class RepositoryRuntime {
  readonly config;
  readonly db: DB;
  private watcher?: ContextOSWatcher;
  private server?: net.Server;
  private owner?: Owner;
  private pending = new Set<Promise<unknown>>();
  private closing = false;
  private scan?: Promise<void>;
  private watchJob?: Promise<void>;
  private acquisition?: Promise<Owner>;
  private leaseFile: string;
  private fingerprint: string;
  private readonly checkout: string | undefined;
  private readonly currentCheckout: () => string | undefined;
  constructor(
    readonly source: RepositorySource,
    private registry: WorkspaceRegistry
  ) {
    if (!fs.existsSync(source.rootPath) || !fs.existsSync(source.dbPath))
      throw new Error(`Repository unavailable: ${source.rootPath}`);
    this.config = loadConfig({ cwd: source.rootPath, forceReload: true });
    this.fingerprint = configFingerprint(source.rootPath);
    this.db = new DB(source.dbPath);
    bindRepository(this.db.getInstance(), source.repoId, source.rootPath, {
      projectId: source.projectId,
      worktreeId: source.worktreeId,
      viewId: source.viewId,
      branch: source.branch,
      head: source.head,
      checkoutGeneration: source.checkoutGeneration
    });
    this.leaseFile = path.join(path.dirname(source.dbPath), 'index-owner.json');
    this.currentCheckout = checkoutIdentityReader(source.rootPath, source.gitDir, source.commonDir);
    try {
      this.checkout = this.currentCheckout();
    } catch (error) {
      this.db.close();
      throw error;
    }
    if (this.checkout) {
      const [, ref, commit] = this.checkout.split('\n');
      if (
        (source.branch && ref !== `ref: refs/heads/${source.branch}`) ||
        (source.head && commit !== source.head)
      ) {
        this.db.close();
        throw new ReadinessChangedError(
          `Checkout changed before indexing: ${source.rootPath}. Retry after reconciliation.`
        );
      }
    }
  }
  private assertCurrent = (): void => {
    if (this.closing || this.currentCheckout() !== this.checkout)
      throw new ReadinessChangedError(
        `Checkout changed during indexing: ${this.source.rootPath}. Retry after reconciliation.`
      );
  };
  async prepareRead(): Promise<void> {
    const current = this.registry.resolve(this.source.repoId);
    if (
      current.state === 'registered' ||
      current.state === 'indexing' ||
      (current.state === 'ready' && current.configFingerprint !== this.fingerprint)
    )
      await this.index();
    this.assertReadable();
  }
  assertReadable(): void {
    this.assertCurrent();
    const current = this.registry.resolve(this.source.repoId);
    if (
      !current.active ||
      current.checkoutGeneration !== this.source.checkoutGeneration ||
      current.state !== 'ready'
    ) {
      const ErrorType = ['ready', 'registered', 'indexing'].includes(current.state)
        ? ReadinessChangedError
        : Error;
      throw new ErrorType(
        `View ${this.source.name} is not ready for retrieval; refresh and retry. ` +
          `(active=${current.active}, checkoutGeneration=${this.source.checkoutGeneration}->${current.checkoutGeneration}, state=${current.state})`
      );
    }
    if (
      this.db
        .getInstance()
        .prepare("SELECT 1 FROM repository_metadata WHERE key='needs_reindex'")
        .get()
    )
      throw new ReadinessChangedError('View requires reconciliation before it can be searched.');
  }
  private readOwner(): Owner | undefined {
    const owner = this.registry.lease(this.source.repoId);
    if (!owner) return undefined;
    if (!alive(owner.pid)) return undefined;
    return owner;
  }

  private acquire(): Promise<Owner> {
    if (this.closing) return Promise.reject(new Error('Repository runtime is closing'));
    return (this.acquisition ??= this.acquireNow().finally(() => {
      this.acquisition = undefined;
    }));
  }
  private async acquireNow(): Promise<Owner> {
    const existing = this.readOwner();
    if (existing) return existing;
    // An older daemon has no lease; do not race its writer.
    const legacy = path.join(this.source.rootPath, '.contextos', 'daemon.pid');
    if (fs.existsSync(legacy)) {
      const pid = Number(fs.readFileSync(legacy, 'utf8').trim());
      if (pid > 0 && pid !== process.pid && alive(pid))
        throw new Error(
          `A legacy daemon owns ${this.source.name}. Stop it and restart using ContextOS ${getPackageVersion()}.`
        );
    }
    const token = crypto.randomUUID();
    const endpoint = getDaemonControlSocketPath(path.dirname(this.source.dbPath), '.index');
    const owner: Owner = { pid: process.pid, token, endpoint, protocol: 1 };
    const winner = this.registry.takeLease(this.source.repoId, owner);
    if (winner.token !== token) return winner;
    writePrivateStateFile(this.leaseFile, JSON.stringify(owner));
    this.owner = owner;
    this.server = net.createServer((socket) => {
      let buffer = '';
      socket.setTimeout(30 * 60 * 1000, () => socket.destroy());
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > 8192) {
          socket.destroy();
          return;
        }
        if (!buffer.includes('\n')) return;
        socket.removeListener('data', onData);
        try {
          const request = JSON.parse(buffer.split('\n')[0]) as IndexRequest & { token: string };
          if (
            request.token !== token ||
            !['index', 'file', 'status', 'embeddings', 'watch'].includes(request.action)
          )
            throw new Error('Invalid index request');
          const job = this.request(request);
          this.pending.add(job);
          void job
            .then(
              (result) => socket.end(JSON.stringify({ ok: true, result }) + '\n'),
              (error) =>
                socket.end(JSON.stringify({ ok: false, error: getErrorMessage(error) }) + '\n')
            )
            .finally(() => this.pending.delete(job));
        } catch (error) {
          socket.end(JSON.stringify({ ok: false, error: getErrorMessage(error) }) + '\n');
        }
      };
      socket.on('error', () => {});
      socket.on('data', onData);
    });
    try {
      if (process.platform !== 'win32' && fs.existsSync(endpoint)) {
        assertNoSymlinkInPath(endpoint);
        fs.unlinkSync(endpoint);
      }
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(endpoint, resolve);
      });
      secureBoundSocket(endpoint);
    } catch (error) {
      this.owner = undefined;
      this.registry.releaseLease(this.source.repoId, token);
      removePrivateStateFile(this.leaseFile);
      throw error;
    }
    return owner;
  }
  private async remote(owner: Owner, request: IndexRequest): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.remoteOnce(owner, request);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 10 || (code !== 'ENOENT' && code !== 'ECONNREFUSED') || !alive(owner.pid))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }
  private remoteOnce(owner: Owner, request: IndexRequest): Promise<unknown> {
    if (owner.protocol !== 1)
      return Promise.reject(
        new Error(`Incompatible indexing owner; restart it using ContextOS ${getPackageVersion()}.`)
      );
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(owner.endpoint);
      let buffer = '';
      socket.setTimeout(30 * 60 * 1000, () => socket.destroy(new Error('Index owner timed out')));
      socket.once('connect', () =>
        socket.write(JSON.stringify({ ...request, token: owner.token }) + '\n')
      );
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (!buffer.includes('\n')) return;
        socket.end();
        try {
          const response = JSON.parse(buffer.split('\n')[0]);
          if (!response.ok) throw new Error(response.error);
          resolve(response.result);
        } catch (error) {
          reject(error);
        }
      });
      socket.once('error', reject);
      socket.once('end', () => {
        if (!buffer.includes('\n')) reject(new Error('Index owner disconnected before responding'));
      });
    });
  }
  async request(request: IndexRequest): Promise<unknown> {
    if (this.closing) throw new Error('Repository runtime is closing');
    const owner = await this.acquire();
    if (owner.token !== this.owner?.token) return this.remote(owner, request);
    if (request.action === 'status') return this.status();
    if (request.action === 'watch') {
      await this.watch();
      return this.status();
    }
    if (request.action === 'embeddings') {
      this.assertCurrent();
      const result = await backfillAllEmbeddings(this.db.getInstance(), undefined, this.config);
      this.changed();
      return result;
    }
    if (request.action === 'file') {
      if (typeof request.file !== 'string') throw new Error('A file path is required');
      const file = resolveWithinWorkspace(this.source.rootPath, request.file);
      if (!file) throw new Error('File is outside the selected repository');
      const indexer = new Indexer(
        this.db,
        this.source.rootPath,
        this.config.ignorePatterns,
        this.assertCurrent
      );
      const result = fs.existsSync(file)
        ? await indexer.indexFile(file, request.layer ?? 'repo', request.workspaceName)
        : await indexer.removeFile(file);
      if (typeof result === 'boolean' ? result : result.filesProcessed > 0) this.changed(true);
      return result;
    }
    this.assertCurrent();
    if (request.force && !request.failedOnly && !this.scan)
      this.db.getInstance().prepare("UPDATE files SET hash='' WHERE layer='repo'").run();
    await this.index(request.force, undefined, request.failedOnly);
    return this.status();
  }
  private changed(prune = false): void {
    this.registry.update(this.source.repoId, { incrementGeneration: true });
    if (prune) this.pruneKnowledge();
  }
  private pruneKnowledge(): void {
    if (
      this.config.indexing?.infra !== false &&
      this.registry.resolve(this.source.repoId).state === 'ready'
    )
      scheduleInfraImport(this.registry.home, this.source.repoId);
    if (!fs.existsSync(path.join(this.registry.home, 'graph.db'))) return;
    if (this.registry.resolve(this.source.repoId).state !== 'ready') return;
    const graph = new GraphStore({
      home: this.registry.home,
      resolve: (id) => {
        if (id !== this.source.repoId) throw new Error('Unrelated view is unavailable for pruning');
        return { source: this.registry.resolve(id), db: this.db.getInstance() };
      }
    });
    try {
      graph.pruneInvalid({ affectedViewIds: [this.source.repoId] });
    } finally {
      graph.close();
    }
  }
  async index(force = false, log?: (message: string) => void, failedOnly = false): Promise<void> {
    if (this.scan) return this.scan;
    const owner = await this.acquire();
    if (owner.token !== this.owner?.token) {
      await this.remote(owner, { action: 'index', force, failedOnly });
      return;
    }
    if (this.scan) return this.scan;
    const current = this.registry.resolve(this.source.repoId);
    this.assertCurrent();
    if (
      !failedOnly &&
      !force &&
      current.state === 'ready' &&
      current.configFingerprint === this.fingerprint
    )
      return;
    if (failedOnly && current.configFingerprint && current.configFingerprint !== this.fingerprint)
      throw new Error(
        'Index configuration changed; run a full reindex before retrying failed files.'
      );
    this.scan = (async () => {
      this.registry.update(this.source.repoId, { state: 'indexing', lastError: null });
      if (
        current.configFingerprint !== this.fingerprint &&
        current.configFingerprint !== configFingerprint(this.source.rootPath, false)
      )
        this.db.getInstance().prepare("UPDATE files SET hash='' WHERE layer='repo'").run();
      const indexer = new BackgroundIndexer(
        this.db,
        this.source.rootPath,
        path.dirname(this.source.dbPath),
        this.assertCurrent,
        log
      );
      await indexer.startFullIndex(this.config, failedOnly);
      if (indexer.lastError) throw new Error(indexer.lastError);
      const status = JSON.parse(
        fs.readFileSync(path.join(path.dirname(this.source.dbPath), 'status.json'), 'utf8')
      );
      if (!status.fullIndexCompleted) throw new Error(status.error ?? 'Indexing did not complete');
      this.watcher?.flushBufferedEvents?.();
      await this.watcher?.waitForIdle?.();
      this.assertCurrent();
      this.db
        .getInstance()
        .prepare("DELETE FROM repository_metadata WHERE key='needs_reindex'")
        .run();
      this.registry.update(this.source.repoId, {
        state: 'ready',
        lastError: null,
        lastSuccess: Date.now(),
        configFingerprint: this.fingerprint,
        indexerVersion: INDEXER_VERSION,
        incrementGeneration: true,
        progress: status
      });
      this.pruneKnowledge();
    })()
      .catch((error) => {
        this.registry.update(this.source.repoId, {
          state: 'failed',
          lastError: getErrorMessage(error)
        });
        this.watcher?.flushBufferedEvents?.();
        throw error;
      })
      .finally(() => {
        this.scan = undefined;
      });
    return this.scan;
  }
  async watch(): Promise<void> {
    if (this.closing) throw new Error('Repository runtime is closing');
    if (this.watchJob) return this.watchJob;
    this.watchJob = this.watchNow();
    try {
      await this.watchJob;
    } finally {
      this.watchJob = undefined;
    }
  }
  private async watchNow(): Promise<void> {
    if (this.watcher) return;
    const owner = await this.acquire();
    this.assertCurrent();
    if (owner.token !== this.owner?.token) {
      await this.remote(owner, { action: 'watch' });
      return;
    }
    if (!this.watcher)
      this.watcher = startWatcher(this.db, this.source.rootPath, {
        buffered: true,
        stateDir: path.dirname(this.source.dbPath),
        assertCurrent: this.assertCurrent,
        onIndexed: () => this.changed(true),
        onReconciled: () => this.changed(true),
        onError: (error) =>
          this.registry.update(this.source.repoId, {
            state: 'failed',
            lastError: getErrorMessage(error)
          })
      });
    // Reconcile on every watcher startup: files may have changed while no owner was running.
    const current = this.registry.resolve(this.source.repoId);
    let changed = current.state !== 'ready' || current.configFingerprint !== this.fingerprint;
    if (!changed) {
      const saved = new Map(
        (
          this.db
            .getInstance()
            .prepare("SELECT path, hash FROM files WHERE layer='repo'")
            .all() as { path: string; hash: string }[]
        ).map((row) => [row.path, row.hash])
      );
      const files = await discoverRepoFiles(this.source.rootPath, this.config);
      this.assertCurrent();
      changed = files.length !== saved.size;
      for (const file of files) {
        if (changed) break;
        try {
          changed =
            saved.get(file) !==
            indexFileHash(
              file,
              fs.readFileSync(file, 'utf8'),
              this.config.indexing?.infra !== false
            );
        } catch {
          changed = true; // Let the full index report transient read failures.
        }
      }
    }
    if (changed) await this.index(true);
    this.watcher.flushBufferedEvents?.();
  }
  status(): Record<string, unknown> {
    const db = this.db.getInstance();
    let progress: unknown;
    try {
      progress = JSON.parse(
        fs.readFileSync(path.join(path.dirname(this.source.dbPath), 'status.json'), 'utf8')
      );
    } catch {
      /* no scan yet */
    }
    return {
      ...this.registry.resolve(this.source.repoId),
      progress,
      files: (db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n,
      chunks: (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
      owner: this.readOwner() ? { pid: this.readOwner()!.pid } : null
    };
  }
  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.acquisition?.catch(() => {});
      // Startup inventory is asynchronous even when no full scan is needed.
      // Drain it before closing the watcher and the database it reconciles.
      await this.watchJob?.catch(() => {});
      await this.watcher?.close().catch(() => {});
      await this.scan?.catch(() => {});
      await this.watcher?.waitForIdle?.().catch(() => {});
      await Promise.allSettled([...this.pending]);
      if (this.server?.listening)
        await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    } finally {
      try {
        if (this.owner && this.readOwner()?.token === this.owner.token) {
          try {
            removePrivateStateFile(this.leaseFile);
          } finally {
            this.registry.releaseLease(this.source.repoId, this.owner.token);
          }
        }
      } finally {
        this.db.close();
      }
    }
  }
}

export class WorkspaceRuntime {
  private repositories = new Map<string, RepositoryRuntime>();
  private retired = new Set<RepositoryRuntime>();
  private requests = 0;
  private retireJobs = new Set<Promise<void>>();
  private refreshJob?: Promise<void>;
  private paused = new Set<string>();
  private lastCleanupError?: string;
  async quiesce(repoIds: string[]): Promise<void> {
    for (const id of repoIds) this.paused.add(id);
    while (this.refreshJob) await this.refreshJob;
    for (const id of repoIds) {
      const runtime = this.repositories.get(id);
      if (runtime) {
        this.repositories.delete(id);
        this.retired.add(runtime);
      }
    }
    await this.waitForIdle();
  }
  resume(repoIds: string[]): void {
    for (const id of repoIds) this.paused.delete(id);
  }
  async withSnapshot<T>(action: () => Promise<T>): Promise<T> {
    await this.registry.reconcileAsync();
    this.requests++;
    try {
      return await action();
    } finally {
      this.requests--;
      if (!this.requests) await this.drainRetired();
    }
  }
  /** Called between attempts, outside withSnapshot so refresh can drain readers. */
  async refreshReadState(): Promise<void> {
    await this.refreshJob;
    await this.registry.reconcileAsync();
    for (const [id, repo] of this.repositories) {
      const current = this.registry.resolve(id);
      if (!current.active || current.checkoutGeneration !== repo.source.checkoutGeneration) {
        this.repositories.delete(id);
        this.retired.add(repo);
      }
    }
    await this.waitForIdle();
  }
  private async drainRetired(): Promise<void> {
    const retired = [...this.retired];
    this.retired.clear();
    const jobs = retired.map((repo) => {
      const job = repo.close();
      this.retireJobs.add(job);
      void job.finally(() => this.retireJobs.delete(job)).catch(() => {});
      return job;
    });
    await Promise.allSettled(jobs);
  }
  constructor(
    readonly registry: WorkspaceRegistry,
    readonly workspace?: string
  ) {}
  get(source: RepositorySource): RepositoryRuntime {
    if (this.paused.has(source.repoId))
      throw new Error('Repository is being removed; retry after maintenance.');
    if (!fs.existsSync(source.rootPath) || !fs.existsSync(source.dbPath))
      throw new Error(`Repository unavailable: ${source.rootPath}`);
    let runtime = this.repositories.get(source.repoId);
    if (runtime && runtime.source.checkoutGeneration !== source.checkoutGeneration)
      throw new ReadinessChangedError(
        `Checkout changed for ${source.name}; indexing is reconciling. Retry shortly.`
      );
    if (!runtime) {
      runtime = new RepositoryRuntime(source, this.registry);
      this.repositories.set(source.repoId, runtime);
    }
    return runtime;
  }
  select(
    selectors: ScopeSelectors,
    cwd: string,
    activeRepoId?: string,
    defaultWorkspace = this.workspace
  ): RetrievalScope {
    const requestedWorkspace = selectors.group ?? selectors.workspace;
    if (
      defaultWorkspace &&
      requestedWorkspace &&
      this.registry.workspace(requestedWorkspace).id !==
        this.registry.workspace(defaultWorkspace).id
    )
      throw new Error('The requested workspace is outside this server scope.');
    const scope = this.registry.select(selectors, cwd, defaultWorkspace, activeRepoId);
    if (defaultWorkspace) {
      scope.workspaceId ??= this.registry.workspace(defaultWorkspace).id;
      const members = new Set(this.registry.list(defaultWorkspace, true).map((r) => r.repoId));
      if (scope.sources.some((r) => !members.has(r.repoId)))
        throw new Error('Repository is outside this server workspace.');
    }
    return scope;
  }
  async refreshWatchers(
    workspaces: string[] = this.workspace ? [this.workspace] : [],
    activeRepoIds: string[] = []
  ): Promise<void> {
    return this.refreshBy(
      () => workspaces.flatMap((workspace) => this.registry.list(workspace, true)),
      new Set(activeRepoIds)
    );
  }
  async refreshSelected(
    selectors: ScopeSelectors,
    cwd: string,
    activeRepoId?: string,
    defaultWorkspace?: string
  ): Promise<void> {
    return this.refreshBy(
      () => this.select(selectors, cwd, activeRepoId, defaultWorkspace).sources
    );
  }
  private async refreshBy(
    resolveSources: () => RepositorySource[],
    activeRepoIds?: Set<string>
  ): Promise<void> {
    while (this.refreshJob) await this.refreshJob;
    this.refreshJob = this.refreshWatchersNow(resolveSources, activeRepoIds);
    try {
      await this.refreshJob;
    } finally {
      this.refreshJob = undefined;
    }
  }
  private async refreshWatchersNow(
    resolveSources: () => RepositorySource[],
    activeRepoIds?: Set<string>
  ): Promise<void> {
    await this.registry.reconcileAsync();
    let resolved: RepositorySource[] = [];
    let resolutionError: unknown;
    try {
      resolved = resolveSources();
    } catch (error) {
      resolutionError = error;
    }
    const sources = [
      ...new Map(
        resolved
          .filter((source) => !this.paused.has(source.repoId))
          .map((source) => [source.repoId, source])
      ).values()
    ];
    const members = new Set(sources.map((r) => r.repoId));
    for (const [id, runtime] of this.repositories) {
      const current = sources.find((source) => source.repoId === id);
      if (!members.has(id) || current?.checkoutGeneration !== runtime.source.checkoutGeneration) {
        this.repositories.delete(id);
        // Keep handles alive until requests using the previous membership finish.
        this.retired.add(runtime);
      }
    }
    if (this.retired.size) {
      while (this.requests > 0) await new Promise((resolve) => setTimeout(resolve, 20));
      await this.drainRetired();
    }
    try {
      await this.registry.cleanupAsync();
      this.lastCleanupError = undefined;
    } catch (error) {
      const message = getErrorMessage(error);
      if (message !== this.lastCleanupError)
        process.stderr.write(`ContextOS cleanup will retry: ${message}\n`);
      this.lastCleanupError = message;
    }
    if (resolutionError) throw resolutionError;
    const activeWorktrees = new Set<string>();
    for (const id of activeRepoIds ?? []) {
      try {
        activeWorktrees.add(this.registry.resolve(id).worktreeId);
      } catch {
        /* disconnected or removed view */
      }
    }
    const watched = sources.filter(
      (source) =>
        activeRepoIds === undefined ||
        activeWorktrees.has(source.worktreeId) ||
        this.repositories.has(source.repoId)
    );
    for (let i = 0; i < watched.length; i += 4) {
      await Promise.allSettled(
        watched.slice(i, i + 4).map(async (source) => {
          try {
            await this.get(source).watch();
          } catch (error) {
            const message = getErrorMessage(error);
            const current = this.registry.resolve(source.repoId);
            if (current.lastError !== message)
              this.registry.update(source.repoId, { state: 'unavailable', lastError: message });
          }
        })
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.requests > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await this.drainRetired();
    await Promise.allSettled([...this.retireJobs]);
  }
  async close(): Promise<void> {
    await this.refreshJob?.catch(() => {});
    while (this.requests > 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.allSettled(
      [...this.repositories.values(), ...this.retired].map((runtime) => runtime.close())
    );
    await Promise.allSettled([...this.retireJobs]);
    this.repositories.clear();
    this.retired.clear();
  }
}
