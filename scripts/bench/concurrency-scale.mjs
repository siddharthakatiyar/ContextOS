#!/usr/bin/env node
/**
 * Concurrency and scale benchmark (opt-in; NOT part of `vitest run` or CI).
 *
 *   npm run build && npm run bench:scale -- --help
 *
 * Measures three things against a real workspace daemon built from `dist/`:
 *   1. sessions     N simultaneous MCP sessions doing get_context / ctx_remember /
 *                   ctx_link on one group, then proves every acknowledged write is
 *                   present exactly once in graph.db.
 *   2. index        initial indexing of many synthetic repositories plus git worktrees
 *                   (wall time, peak RSS per process, on-disk size, throughput).
 *   3. incremental  edit propagation (live watcher) and catch-up after downtime.
 *
 * Isolation: everything runs under a throw-away HOME (CONTEXTOS_HOME is os.homedir()/.contextos
 * in this codebase, so HOME is the isolation boundary). The user's real ~/.contextos is never
 * touched; the script aborts if the isolated home resolves to the real one. No network access
 * is used: fixtures are generated locally from a seeded PRNG.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'dist/bin/contextos.js');
const require = createRequire(import.meta.url);

// ----------------------------------------------------------------------------- args
const HELP = `Usage: node scripts/bench/concurrency-scale.mjs [options]

  --phases <list>       sessions,index,incremental,coldstart (default: sessions,index,incremental;
                        coldstart = only the first-use stampede check)
  --repos <n>           synthetic repositories (default 60)
  --worktrees <n>       repositories that also get a linked git worktree (default 12)
  --seed <n>            PRNG seed (default 42)
  --index-concurrency <list>  parallel 'repo add' processes per index run, e.g. 1,4 (default 1)
  --clients <list>      session counts (default 8,16,32)
  --transport <t>       stdio (real 'contextos serve' proxies) | socket (direct daemon socket)  (default stdio)
  --ops <n>             operations per client per run (default 60)
  --mix <r:m:l>         read:remember:link weights (default 2:1:1)
  --group-read-every <n> every n-th operation slot is a group-wide get_context (all_repos); 0 disables (default 6)
  --repeats <n>         repeat each client level, report median and range (default 3)
  --incremental-repos <list>  repos with a connected session during live-edit test (default 8,32)
  --edits <n>           files edited per repo in incremental tests (default 3)
  --work-dir <dir>      parent for the isolated temp tree (default: /tmp on macOS, os.tmpdir())
  --out <file>          write JSON results here (default: stdout summary only)
  --keep                keep the isolated tree (default: removed)
  --smoke               tiny run for checking the harness itself
  --help
`;

function parseArgs(argv) {
  const o = {
    phases: ['sessions', 'index', 'incremental'],
    repos: 60,
    worktrees: 12,
    seed: 42,
    indexConcurrency: [1],
    clients: [8, 16, 32],
    transport: 'stdio',
    ops: 60,
    mix: [2, 1, 1],
    repeats: 3,
    groupReadEvery: 6,
    incrementalRepos: [8, 32],
    edits: 3,
    workDir: process.platform === 'darwin' ? '/tmp' : os.tmpdir(),
    out: undefined,
    keep: false
  };
  const list = (v) => v.split(',').map(Number);
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--help' || a === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (a === '--phases') o.phases = next().split(',');
    else if (a === '--repos') o.repos = Number(next());
    else if (a === '--worktrees') o.worktrees = Number(next());
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--index-concurrency') o.indexConcurrency = list(next());
    else if (a === '--clients') o.clients = list(next());
    else if (a === '--transport') o.transport = next();
    else if (a === '--ops') o.ops = Number(next());
    else if (a === '--mix') o.mix = next().split(':').map(Number);
    else if (a === '--repeats') o.repeats = Number(next());
    else if (a === '--group-read-every') o.groupReadEvery = Number(next());
    else if (a === '--incremental-repos') o.incrementalRepos = list(next());
    else if (a === '--edits') o.edits = Number(next());
    else if (a === '--work-dir') o.workDir = next();
    else if (a === '--out') o.out = next();
    else if (a === '--keep') o.keep = true;
    else if (a === '--smoke') {
      Object.assign(o, {
        repos: 4,
        worktrees: 1,
        clients: [2, 4],
        ops: 8,
        repeats: 1,
        incrementalRepos: [2],
        edits: 1
      });
    } else throw new Error(`Unknown option ${a}\n${HELP}`);
  }
  if (!['stdio', 'socket'].includes(o.transport)) throw new Error('--transport must be stdio|socket');
  if (o.mix.length !== 3 || o.mix.some((n) => !Number.isFinite(n) || n < 0))
    throw new Error('--mix must be r:m:l');
  return o;
}

// ----------------------------------------------------------------------------- utils
const log = (...a) => process.stderr.write(a.join(' ') + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}
function summarize(values) {
  const s = [...values].sort((a, b) => a - b);
  const r = (x) => (x == null ? null : Math.round(x * 10) / 10);
  return {
    n: s.length,
    p50: r(pct(s, 50)),
    p95: r(pct(s, 95)),
    p99: r(pct(s, 99)),
    max: r(s[s.length - 1] ?? null),
    mean: s.length ? r(s.reduce((a, b) => a + b, 0) / s.length) : null
  };
}
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function lognormal(rand, median, sigma) {
  const u = Math.max(rand(), 1e-9);
  const v = rand();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return median * Math.exp(sigma * z);
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {
          /* raced with a delete */
        }
      }
    }
  }
  return total;
}

function machineSpec() {
  const cpus = os.cpus();
  const spec = {
    platform: `${os.platform()} ${os.arch()}`,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? 'unknown',
    logicalCpus: cpus.length,
    memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    node: process.version,
    storage: 'local SSD',
    loadAvgAtStart: os.loadavg().map((x) => Math.round(x * 100) / 100)
  };
  return spec;
}
const loadSnapshot = () => os.loadavg().map((x) => Math.round(x * 100) / 100);

// ----------------------------------------------------------------------------- process helpers
/** Run the CLI (optionally under /usr/bin/time for peak RSS). Never throws on non-zero exit. */
function runCli(args, { env, cwd, measureRss = true } = {}) {
  return new Promise((resolve) => {
    const useTime = measureRss && process.platform !== 'win32' && fs.existsSync('/usr/bin/time');
    const flag = process.platform === 'darwin' ? '-l' : '-v';
    const cmd = useTime ? '/usr/bin/time' : process.execPath;
    const argv = useTime ? [flag, process.execPath, CLI, ...args] : [CLI, ...args];
    const t0 = now();
    const child = spawn(cmd, argv, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      const wallMs = now() - t0;
      let maxRssBytes = null;
      if (useTime) {
        const mac = err.match(/(\d+)\s+maximum resident set size/);
        const lin = err.match(/Maximum resident set size \(kbytes\):\s+(\d+)/);
        if (mac) maxRssBytes = Number(mac[1]);
        else if (lin) maxRssBytes = Number(lin[1]) * 1024;
      }
      resolve({ code, wallMs, maxRssBytes, stdout: out, stderr: err });
    });
  });
}

function psSample(pids) {
  if (!pids.length) return { rssKiB: 0, cpu: 0 };
  try {
    const out = execFileSync('ps', ['-o', 'rss=,pcpu=', '-p', pids.join(',')], { encoding: 'utf8' });
    let rssKiB = 0;
    let cpu = 0;
    for (const line of out.trim().split('\n')) {
      const [r, c] = line.trim().split(/\s+/).map(Number);
      if (Number.isFinite(r)) rssKiB += r;
      if (Number.isFinite(c)) cpu += c;
    }
    return { rssKiB, cpu };
  } catch {
    return { rssKiB: 0, cpu: 0 };
  }
}
/** Samples summed RSS/CPU for a changing set of pids until stopped. */
function startSampler(getPids, intervalMs = 400) {
  const samples = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      samples.push(psSample(getPids()));
      await sleep(intervalMs);
    }
  })();
  return async () => {
    stopped = true;
    await loop;
    const rss = samples.map((s) => s.rssKiB * 1024);
    const cpu = samples.map((s) => s.cpu);
    return {
      samples: samples.length,
      peakRssBytes: rss.length ? Math.max(...rss) : 0,
      meanCpuPercent: cpu.length ? Math.round((cpu.reduce((a, b) => a + b, 0) / cpu.length) * 10) / 10 : 0,
      peakCpuPercent: cpu.length ? Math.max(...cpu) : 0
    };
  };
}

// ----------------------------------------------------------------------------- fixtures
const VOCAB = [
  'invoice', 'ledger', 'session', 'payment', 'webhook', 'retry', 'cache', 'router', 'schema',
  'migration', 'tenant', 'quota', 'audit', 'token', 'queue', 'worker', 'metric', 'config',
  'gateway', 'resolver', 'ticket', 'catalog', 'order', 'shipment', 'profile', 'notification'
];

function genRepoFiles(rand, tag, fileCount) {
  const files = new Map();
  const modules = Math.max(1, Math.round(Math.sqrt(fileCount) / 2));
  const ts = [];
  files.set('package.json', JSON.stringify({ name: `bench-${tag}`, version: '1.0.0', type: 'module' }, null, 2) + '\n');
  files.set(
    'README.md',
    `# ${tag}\n\nSynthetic benchmark repository ${tag}. ${VOCAB.slice(0, 6).join(', ')} handling.\n`
  );
  for (let i = 0; i < fileCount; i++) {
    const r = rand();
    const mod = `m${i % modules}`;
    const word = VOCAB[Math.floor(rand() * VOCAB.length)];
    const id = `${tag}_${word}_${i}`;
    let rel;
    let body;
    if (r < 0.68) {
      rel = `src/${mod}/${word}-${i}.ts`;
      const deps = [];
      for (let d = 0; d < Math.min(ts.length, 1 + Math.floor(rand() * 3)); d++) deps.push(ts[Math.floor(rand() * ts.length)]);
      const imports = [...new Set(deps.map((x) => x.id))]
        .map((depId) => {
          const dep = deps.find((x) => x.id === depId);
          const from = path.posix.relative(path.posix.dirname(rel), dep.rel).replace(/\.ts$/, '.js');
          return `import { handle_${depId} } from '${from.startsWith('.') ? from : './' + from}';`;
        })
        .join('\n');
      const lines = 20 + Math.floor(rand() * 70);
      let fn = '';
      for (let l = 0; l < lines / 8; l++)
        fn += `\nexport function compute_${id}_${l}(input: number): number {\n  // ${word} ${VOCAB[Math.floor(rand() * VOCAB.length)]} step ${l}\n  const base = input * ${l + 2};\n  return base + ${Math.floor(rand() * 1000)};\n}\n`;
      body = `${imports}\n\nexport interface ${id}Options {\n  ${word}Id: string;\n  retries: number;\n}\n\nexport class ${id}Service {\n  constructor(private readonly options: ${id}Options) {}\n  run(): string {\n    return \`${word}:\${this.options.${word}Id}\`;\n  }\n}\n\nexport function handle_${id}(options: ${id}Options): string {\n  return new ${id}Service(options).run();\n}\n${fn}`;
      ts.push({ id, rel });
    } else if (r < 0.8) {
      rel = `py/${mod}/${word}_${i}.py`;
      body = `"""${word} utilities for ${tag}."""\n\n\nclass ${id}:\n    def __init__(self, ${word}_id):\n        self.${word}_id = ${word}_id\n\n    def describe(self):\n        return f"${word}:{self.${word}_id}"\n\n\ndef make_${id}(value):\n    return ${id}(value).describe()\n`;
    } else if (r < 0.9) {
      rel = `docs/${mod}/${word}-${i}.md`;
      body = `# ${word} ${i}\n\n${Array.from({ length: 3 + Math.floor(rand() * 6) }, () => `The ${VOCAB[Math.floor(rand() * VOCAB.length)]} flow validates ${VOCAB[Math.floor(rand() * VOCAB.length)]} records before ${word} completes.`).join('\n\n')}\n`;
    } else {
      rel = `config/${mod}/${word}-${i}.json`;
      body = JSON.stringify({ name: id, retries: Math.floor(rand() * 5), enabled: rand() > 0.5, tags: [word] }, null, 2) + '\n';
    }
    files.set(rel, body);
  }
  return files;
}

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'bench',
  GIT_AUTHOR_EMAIL: 'bench@example.invalid',
  GIT_COMMITTER_NAME: 'bench',
  GIT_COMMITTER_EMAIL: 'bench@example.invalid'
};
function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function generateFixtures(o, dir) {
  const rand = mulberry32(o.seed);
  const repos = [];
  const sizes = [];
  fs.mkdirSync(path.join(dir, 'repos'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'worktrees'), { recursive: true });
  const worktreeSet = new Set();
  while (worktreeSet.size < Math.min(o.worktrees, o.repos)) worktreeSet.add(Math.floor(rand() * o.repos));
  for (let i = 0; i < o.repos; i++) {
    // Log-normal file counts: median ~40 files, heavy right tail, clamped to [6, 1200].
    const fileCount = Math.min(1200, Math.max(6, Math.round(lognormal(rand, 40, 1.0))));
    const tag = `r${String(i).padStart(2, '0')}`;
    const root = path.join(dir, 'repos', tag);
    fs.mkdirSync(root, { recursive: true });
    const files = genRepoFiles(rand, tag, fileCount);
    let bytes = 0;
    for (const [rel, content] of files) {
      const p = path.join(root, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      bytes += Buffer.byteLength(content);
    }
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'init']);
    const entry = { tag, root, files: files.size, bytes, worktrees: [], tsFiles: [...files.keys()].filter((f) => f.endsWith('.ts')) };
    if (worktreeSet.has(i)) {
      const extra = rand() < 0.25 ? 2 : 1;
      for (let w = 0; w < extra; w++) {
        const wt = path.join(dir, 'worktrees', `${tag}-wt${w}`);
        git(root, ['worktree', 'add', '-q', '-b', `feature/wt${w}`, wt]);
        // A small divergence so the worktree is a genuinely different tree.
        fs.writeFileSync(path.join(wt, `src/wt${w}-only.ts`), `export const wt${w}Marker_${tag} = ${w};\n`);
        git(wt, ['add', '-A']);
        git(wt, ['commit', '-q', '-m', 'wt change']);
        entry.worktrees.push(wt);
      }
    }
    repos.push(entry);
    sizes.push(files.size);
  }
  const sorted = [...sizes].sort((a, b) => a - b);
  return {
    repos,
    stats: {
      repos: repos.length,
      worktrees: repos.reduce((n, r) => n + r.worktrees.length, 0),
      checkouts: repos.length + repos.reduce((n, r) => n + r.worktrees.length, 0),
      totalFiles: sizes.reduce((a, b) => a + b, 0),
      totalSourceBytes: repos.reduce((n, r) => n + r.bytes, 0),
      filesPerRepo: { min: sorted[0], p50: pct(sorted, 50), p90: pct(sorted, 90), max: sorted[sorted.length - 1] }
    }
  };
}

// ----------------------------------------------------------------------------- isolated environment
function makeEnvironment(parent, name) {
  const base = fs.mkdtempSync(path.join(parent, 'cx-scale-'));
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const realHome = (() => {
    try {
      return fs.realpathSync(os.userInfo().homedir);
    } catch {
      return undefined;
    }
  })();
  if (realHome && fs.realpathSync(home).startsWith(path.join(realHome, '.contextos')))
    throw new Error('Refusing to run inside the real ~/.contextos');
  // Hermetic: `contextos serve` makes an advisory npm-registry request on start. Replace fetch in every
  // child so no run touches the network (the request fails fast and the CLI treats it as "unknown").
  const stub = path.join(base, 'offline.cjs');
  fs.writeFileSync(stub, "globalThis.fetch = () => Promise.reject(new Error('network disabled by benchmark'));\n");
  const env = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${stub}`.trim(),
    HOME: home,
    USERPROFILE: home,
    CONTEXTOS_EMBEDDINGS: '0',
    CONTEXTOS_DAEMON_IDLE_MS: String(6 * 60 * 60_000),
    ...GIT_ENV
  };
  // Client-config locations that would otherwise escape the isolated HOME.
  for (const k of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'COPILOT_HOME', 'CONTEXTOS_TASK_ID', 'CONTEXTOS_AUTHOR', 'CONTEXTOS_MODEL', 'CONTEXTOS_REVIEW_MODE'])
    delete env[k];
  delete env.CONTEXTOS_REPO_ROOT;
  delete env.CONTEXTOS_WORKSPACE;
  delete env.CONTEXTOS_GROUP;
  return { name, base, home, env, ctxHome: path.join(home, '.contextos') };
}

async function daemonStart(E, group) {
  const r = await runCli(['daemon', 'start', '--group', group, '--detach'], { env: E.env, measureRss: false });
  const pid = Number(r.stdout.match(/PID (\d+)/)?.[1]);
  const logPath = r.stdout.match(/Log: (.+)/)?.[1]?.trim();
  if (!pid) throw new Error(`daemon start failed: ${r.stdout}${r.stderr}`);
  E.daemon = { pid, logPath };
  return E.daemon;
}
async function daemonStop(E) {
  await runCli(['daemon', 'stop'], { env: E.env, measureRss: false });
  // Make certain nothing is left behind even if stop was slow.
  if (E.daemon?.pid) {
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(E.daemon.pid, 0);
      } catch {
        return;
      }
      await sleep(100);
    }
    try {
      process.kill(E.daemon.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}
function readDaemonLog(E, fromOffset = 0) {
  try {
    const buf = fs.readFileSync(E.daemon.logPath);
    return buf.subarray(fromOffset).toString('utf8');
  } catch {
    return '';
  }
}
const LOCK_RE = /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|busy/i;

// ----------------------------------------------------------------------------- MCP clients
async function sdk() {
  const base = path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/esm');
  const { Client } = await import(path.join(base, 'client/index.js'));
  const { StdioClientTransport } = await import(path.join(base, 'client/stdio.js'));
  return { Client, StdioClientTransport };
}

/** Newline-delimited JSON-RPC over the daemon's Unix socket, as `contextos serve` would proxy it. */
class SocketTransport {
  constructor(endpoint, setup) {
    this.endpoint = endpoint;
    this.setup = setup;
    this.buffer = '';
  }
  async start() {
    this.socket = net.createConnection(this.endpoint);
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    this.socket.write(JSON.stringify(this.setup) + '\n');
    this.socket.on('data', (d) => {
      this.buffer += d.toString('utf8');
      let i;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        if (!line.trim()) continue;
        try {
          this.onmessage?.(JSON.parse(line));
        } catch (e) {
          this.onerror?.(e);
        }
      }
    });
    this.socket.on('close', () => this.onclose?.());
    this.socket.on('error', (e) => this.onerror?.(e));
  }
  async send(message) {
    this.socket.write(JSON.stringify(message) + '\n');
  }
  async close() {
    this.socket?.destroy();
  }
}

/**
 * Resolve the isolated daemon's socket. The module derives its path from os.homedir(), so HOME is
 * swapped to the isolated home for the duration of the call and always restored. Never resolve
 * this under the real HOME: that would dial the user's own daemon.
 */
function socketPathFor(E) {
  // One resolution per environment: concurrent HOME swaps would race.
  return (E.socketPathPromise ??= resolveSocketPath(E));
}
async function resolveSocketPath(E) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = E.home;
  process.env.USERPROFILE = E.home;
  try {
    if (os.homedir() !== E.home) throw new Error('isolation check failed: homedir() is not the isolated home');
    const mod = await import(path.join(ROOT, 'dist/src/core/workspace/daemon.js'));
    const p = mod.workspaceSocketPath();
    if (!p.startsWith(E.home) && !p.startsWith('/tmp/contextos-')) throw new Error(`unexpected socket path ${p}`);
    return p;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function connectClient(E, S, { transport, group, groupId, view, name }) {
  const client = new S.Client({ name, version: '1' });
  let t;
  let pid;
  let stderrTail = [];
  if (transport === 'stdio') {
    t = new S.StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'serve', '--workspace', group, '--repo', view.name],
      cwd: E.base,
      env: E.env,
      stderr: 'pipe'
    });
    stderrTail = [];
    t.stderr?.on('data', (d) => {
      stderrTail.push(String(d));
      if (stderrTail.length > 20) stderrTail.shift();
    });
  } else {
    t = new SocketTransport(await socketPathFor(E), {
      workspaceId: groupId,
      activeRepoId: view.repoId,
      cwd: view.rootPath,
      sessionEnvironment: {}
    });
  }
  const t0 = now();
  await client.connect(t, { timeout: 120_000 });
  const connectMs = now() - t0;
  pid = t.pid;
  return { client, transport: t, pid, connectMs, view, name, stderrTail };
}

function classify(text) {
  if (LOCK_RE.test(text)) return 'lock';
  if (/generation changed/i.test(text)) return 'stale-generation';
  if (/timed out|timeout/i.test(text)) return 'timeout';
  return 'other';
}

async function timedCall(session, op, name, args, out) {
  const t0 = now();
  let ok = false;
  let errKind;
  let errText;
  let structured;
  try {
    const res = await session.client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    if (res.isError) {
      errText = JSON.stringify(res.structuredContent ?? res.content).slice(0, 300);
      errKind = classify(errText);
    } else {
      ok = true;
      structured = res.structuredContent;
    }
  } catch (e) {
    errText = String(e?.message ?? e).slice(0, 300);
    errKind = classify(errText);
  }
  out.push({ op, ok, ms: now() - t0, errKind, errText });
  return { ok, structured, errKind, errText };
}

// ----------------------------------------------------------------------------- registry/graph readers
function Database() {
  return require('better-sqlite3');
}
function readViews(E, group) {
  const raw = execFileSync(process.execPath, [CLI, 'repo', 'list', '--group', group, '--json'], {
    env: E.env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  });
  return JSON.parse(raw);
}
/** Every checkout including linked worktrees (`repo list` shows one live checkout per project). */
function readAllCheckouts(E) {
  return JSON.parse(
    execFileSync(process.execPath, [CLI, 'worktree', 'list', '--json'], { env: E.env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  );
}
/** Count indexed files/chunks straight from each checkout's index database. */
function countIndexed(checkouts) {
  let files = 0;
  let chunks = 0;
  for (const v of checkouts) {
    let db;
    try {
      db = openRO(v.dbPath);
      files += db.prepare('SELECT count(*) n FROM files').get().n;
      chunks += db.prepare('SELECT count(*) n FROM chunks').get().n;
    } catch {
      /* view not indexed yet */
    } finally {
      db?.close();
    }
  }
  return { files, chunks };
}
function openRO(file) {
  return new (Database())(file, { readonly: true, fileMustExist: true });
}
function chunkRefs(view, limit = 400) {
  const db = openRO(view.dbPath);
  try {
    return db
      .prepare('SELECT id FROM chunks ORDER BY id LIMIT ?')
      .all(limit)
      .map((r) => `contextos:${view.repoId}:chunk:${r.id}`);
  } finally {
    db.close();
  }
}

// ----------------------------------------------------------------------------- phase: index
async function phaseIndex(o, fixtures, parent, concurrency) {
  const E = makeEnvironment(parent, `index-c${concurrency}`);
  const group = 'bench';
  const result = { concurrency, repos: fixtures.repos.length };
  log(`[index c=${concurrency}] home ${E.home}`);
  try {
    await runCli(['group', 'create', group], { env: E.env, measureRss: false });
    const queue = [...fixtures.repos];
    const per = [];
    const errors = [];
    const stopSampler = startSampler(() => []); // placeholder keeps shape identical across phases
    await stopSampler();
    const loadBefore = loadSnapshot();
    const t0 = now();
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const repo = queue.shift();
        const r = await runCli(['repo', 'add', repo.root, '--group', group, '--name', repo.tag, '--no-integrations'], { env: E.env });
        per.push({ tag: repo.tag, wallMs: r.wallMs, maxRssBytes: r.maxRssBytes, code: r.code, expectedFiles: repo.files, checkouts: 1 + repo.worktrees.length });
        if (r.code !== 0) errors.push({ tag: repo.tag, code: r.code, stderr: (r.stderr + r.stdout).slice(-400) });
      }
    });
    await Promise.all(workers);
    const wallMs = now() - t0;
    const views = { repositories: readAllCheckouts(E) };
    const ready = views.repositories.filter((v) => v.state === 'ready').length;
    const counted = countIndexed(views.repositories);
    const indexedFiles = counted.files;
    const indexedChunks = counted.chunks;
    const failedFiles = views.repositories.reduce((n, v) => n + (v.progress?.failedFileCount ?? 0), 0);
    const dbBytes = dirSize(E.ctxHome);
    const rss = per.map((p) => p.maxRssBytes).filter(Boolean);
    const walls = per.map((p) => p.wallMs);
    const checkouts = fixtures.stats.checkouts;
    result.wallMs = Math.round(wallMs);
    result.perRepoWallMs = summarize(walls);
    result.perProcessPeakRssMiB = {
      max: rss.length ? Math.round(Math.max(...rss) / 2 ** 20) : null,
      p50: rss.length ? Math.round(median(rss) / 2 ** 20) : null
    };
    result.checkoutsRegistered = views.repositories.length;
    result.checkoutsExpected = checkouts;
    result.checkoutsReady = ready;
    result.indexedFiles = indexedFiles;
    result.indexedChunks = indexedChunks;
    result.failedFiles = failedFiles;
    result.failedRepoAdds = errors.length;
    result.errors = errors.slice(0, 5);
    result.dbBytes = dbBytes;
    result.dbBytesPerIndexedFile = indexedFiles ? Math.round(dbBytes / indexedFiles) : null;
    result.filesPerSecond = Math.round((indexedFiles / (wallMs / 1000)) * 10) / 10;
    result.sourceMiBPerSecond = Math.round((fixtures.stats.totalSourceBytes / 2 ** 20 / (wallMs / 1000)) * 100) / 100;
    result.loadAvgBeforeAfter = [loadBefore, loadSnapshot()];
    result.slowestRepos = [...per].sort((a, b) => b.wallMs - a.wallMs).slice(0, 3).map((p) => ({ tag: p.tag, wallMs: Math.round(p.wallMs), files: p.expectedFiles }));
  } catch (e) {
    result.fatal = String(e?.stack ?? e);
  }
  return { result, E };
}

// ----------------------------------------------------------------------------- phase: sessions
function planRun(o, runId, level, sessions, viewRefs) {
  // Deterministic per-session operation plans. Writes carry globally unique markers.
  const total = o.mix[0] + o.mix[1] + o.mix[2];
  const pattern = [];
  for (let i = 0; i < o.mix[0]; i++) pattern.push('read');
  for (let i = 0; i < o.mix[1]; i++) pattern.push('remember');
  for (let i = 0; i < o.mix[2]; i++) pattern.push('link');
  const usedTriples = new Map(); // repoId -> counter
  const relationships = ['imports', 'implements_contract', 'calls_api', 'publishes_event', 'consumes_event', 'reads_resource', 'writes_resource'];
  return sessions.map((s, ci) => {
    const refs = viewRefs.get(s.view.repoId);
    const plan = [];
    for (let seq = 0; seq < o.ops; seq++) {
      const kind = pattern[seq % total];
      if (kind === 'read') {
        const word = VOCAB[(ci * 7 + seq) % VOCAB.length];
        plan.push({ kind, groupWide: o.groupReadEvery > 0 && seq % o.groupReadEvery === 0, prompt: `${word} ${VOCAB[(seq * 3 + ci) % VOCAB.length]} handler` });
      } else if (kind === 'remember') {
        const scope = ['view', 'project', 'group'][seq % 3];
        plan.push({ kind, scope, content: `scalebench:${runId}:c${ci}:n${seq}` });
      } else {
        const n = usedTriples.get(s.view.repoId) ?? 0;
        usedTriples.set(s.view.repoId, n + 1);
        // Walk distinct (source, target, relationship) triples within this view.
        const rel = relationships[n % relationships.length];
        const q = Math.floor(n / relationships.length);
        const src = refs[(q * 2) % refs.length];
        const tgt = refs[(q * 2 + 1 + Math.floor(q / refs.length)) % refs.length];
        plan.push({ kind, source: src, target: tgt === src ? refs[(q * 2 + 2) % refs.length] : tgt, relationship: rel, rationale: `scalebench:${runId}:c${ci}:n${seq}` });
      }
    }
    return plan;
  });
}

async function runSessionLevel(o, E, S, group, groupId, level, viewsAll, repeatIdx, transport) {
  const runId = `${level}x${repeatIdx}-${Date.now().toString(36)}`;
  const loadBefore = loadSnapshot();
  await daemonStart(E, group);
  const logOffset = fs.existsSync(E.daemon.logPath) ? fs.statSync(E.daemon.logPath).size : 0;

  // Spread sessions across repositories (round-robin over default views).
  const defaults = viewsAll.filter((v) => !v.rootPath.includes('/worktrees/'));
  const sessions = [];
  const pids = () => [E.daemon.pid, ...sessions.map((s) => s.pid).filter(Boolean)];
  const stopSampler = startSampler(pids);
  const tConnect = now();
  const connectResults = await Promise.allSettled(
    Array.from({ length: level }, (_, i) => connectClient(E, S, { transport, group, groupId, view: defaults[i % defaults.length], name: `bench-${i}` }))
  );
  const connectWallMs = now() - tConnect;
  const connectFailures = [];
  for (const r of connectResults) {
    if (r.status === 'fulfilled') sessions.push(r.value);
    else connectFailures.push(String(r.reason?.message ?? r.reason).slice(0, 200));
  }
  // Let the connect-time reconcile settle so generations are stable before link writes.
  // Let connect-time reconcile/indexing settle (all views ready, generations stable) before writing.
  await sleep(2500);
  let views = readViews(E, group).repositories;
  let stable = 0;
  for (let i = 0; i < 240 && stable < 2; i++) {
    const before = JSON.stringify(views.map((v) => [v.repoId, v.generation, v.state]));
    await sleep(500);
    views = readViews(E, group).repositories;
    const same = JSON.stringify(views.map((v) => [v.repoId, v.generation, v.state])) === before;
    stable = same && views.every((v) => v.state === 'ready') ? stable + 1 : 0;
  }
  const byRepo = new Map(views.map((v) => [v.repoId, v]));
  for (const s of sessions) s.view = byRepo.get(s.view.repoId) ?? s.view;
  const viewRefs = new Map();
  for (const s of sessions) if (!viewRefs.has(s.view.repoId)) viewRefs.set(s.view.repoId, chunkRefs(s.view));
  const plans = planRun(o, runId, level, sessions, viewRefs);

  const records = [];
  const writes = { facts: [], links: [] }; // acknowledged markers
  const attempted = { facts: 0, links: 0 };
  const failedMarkers = { facts: [], links: [] };
  const retried = { staleGeneration: 0 };
  const t0 = now();
  await Promise.all(
    sessions.map(async (s, ci) => {
      for (const step of plans[ci]) {
        if (step.kind === 'read') {
          await timedCall(s, step.groupWide ? 'get_context:group' : 'get_context:view', 'get_context', { prompt: step.prompt, max_tokens: 2000, ...(step.groupWide ? { all_repos: true } : {}) }, records);
        } else if (step.kind === 'remember') {
          attempted.facts++;
          const r = await timedCall(s, 'ctx_remember', 'ctx_remember', { content: step.content, provenance: 'user', scope: step.scope }, records);
          if (r.ok) writes.facts.push(step.content);
          else failedMarkers.facts.push(step.content);
        } else {
          attempted.links++;
          const args = { source: step.source, target: step.target, relationship: step.relationship, rationale: step.rationale, expected_generations: { [s.view.repoId]: s.view.generation } };
          let r = await timedCall(s, 'ctx_link', 'ctx_link', args, records);
          if (!r.ok && r.errKind === 'stale-generation') {
            retried.staleGeneration++;
            const fresh = readViews(E, group).repositories.find((v) => v.repoId === s.view.repoId);
            s.view = fresh ?? s.view;
            args.expected_generations = { [s.view.repoId]: s.view.generation };
            r = await timedCall(s, 'ctx_link', 'ctx_link', args, records);
          }
          if (r.ok) writes.links.push(step.rationale);
          else failedMarkers.links.push(step.rationale);
        }
      }
    })
  );
  const wallMs = now() - t0;
  const resources = await stopSampler();

  // Close clients, then verify durably.
  await Promise.allSettled(sessions.map((s) => s.client.close()));
  await sleep(500);
  const verification = verifyWrites(E, runId, writes, failedMarkers);
  const daemonLog = readDaemonLog(E, logOffset);
  const logLockLines = daemonLog.split('\n').filter((l) => LOCK_RE.test(l));
  const logErrorLines = daemonLog.split('\n').filter((l) => /error|exception|unhandled/i.test(l) && !LOCK_RE.test(l));
  await daemonStop(E);

  const byOp = {};
  for (const r of records) (byOp[r.op] ??= []).push(r);
  const lat = {};
  for (const [op, rs] of Object.entries(byOp)) lat[op] = summarize(rs.filter((r) => r.ok).map((r) => r.ms));
  const okRecords = records.filter((r) => r.ok);
  const errs = records.filter((r) => !r.ok);
  const errKinds = {};
  for (const e of errs) errKinds[e.errKind] = (errKinds[e.errKind] ?? 0) + 1;

  return {
    runId,
    transport,
    sessions: sessions.length,
    sessionsRequested: level,
    connectFailures,
    connectWallMs: Math.round(connectWallMs),
    connectMs: summarize(sessions.map((s) => s.connectMs)),
    opsAttempted: records.length,
    opsOk: okRecords.length,
    opsFailed: errs.length,
    errorKinds: errKinds,
    errorSamples: errs.slice(0, 3).map((e) => `${e.op}: ${e.errText}`),
    proxyStderrTail: sessions.flatMap((s) => s.stderrTail).filter((l) => /error|unavailable|fail/i.test(l)).slice(0, 5),
    staleGenerationRetries: retried.staleGeneration,
    wallMs: Math.round(wallMs),
    throughputOpsPerSec: Math.round((okRecords.length / (wallMs / 1000)) * 10) / 10,
    writesPerSec: Math.round(((writes.facts.length + writes.links.length) / (wallMs / 1000)) * 10) / 10,
    latencyMs: { all: summarize(okRecords.map((r) => r.ms)), ...lat },
    sqliteLockErrorsToClients: errs.filter((e) => e.errKind === 'lock').length,
    daemonLogLockLines: logLockLines.length,
    daemonLogLockSamples: logLockLines.slice(0, 3),
    daemonLogErrorLines: logErrorLines.length,
    daemonLogErrorSamples: logErrorLines.slice(0, 3),
    writes: { attempted, acknowledged: { facts: writes.facts.length, links: writes.links.length } },
    verification,
    daemonAndProxies: { peakRssMiB: Math.round(resources.peakRssBytes / 2 ** 20), meanCpuPercent: resources.meanCpuPercent, peakCpuPercent: resources.peakCpuPercent },
    loadAvgBeforeAfter: [loadBefore, loadSnapshot()]
  };
}

/** Exactly-once check against the durable store. */
function verifyWrites(E, runId, writes, failed) {
  const db = openRO(path.join(E.ctxHome, 'graph.db'));
  try {
    const prefix = `scalebench:${runId}:`;
    const facts = db
      .prepare("SELECT json_extract(payload,'$.content') AS k, count(*) AS n FROM verified_facts WHERE json_extract(payload,'$.content') LIKE ? ESCAPE '\\' GROUP BY k")
      .all(prefix.replace(/[\\%_]/g, '\\$&') + '%');
    const links = db
      .prepare("SELECT json_extract(payload,'$.rationale') AS k, count(*) AS n FROM verified_links WHERE json_extract(payload,'$.rationale') LIKE ? ESCAPE '\\' GROUP BY k")
      .all(prefix.replace(/[\\%_]/g, '\\$&') + '%');
    const check = (rows, acked, failedList) => {
      const present = new Map(rows.map((r) => [r.k, r.n]));
      const ackedSet = new Set(acked);
      const lost = acked.filter((k) => !present.has(k));
      const duplicated = rows.filter((r) => r.n > 1).map((r) => r.k);
      const persistedDespiteError = failedList.filter((k) => present.has(k));
      const unknown = rows.filter((r) => !ackedSet.has(r.k) && !failedList.includes(r.k)).map((r) => r.k);
      return { acknowledged: acked.length, rowsInStore: rows.length, lost: lost.length, duplicated: duplicated.length, persistedDespiteError: persistedDespiteError.length, unexpectedRows: unknown.length, lostSamples: lost.slice(0, 3) };
    };
    const integrity = db.pragma('integrity_check', { simple: true });
    return { facts: check(facts, writes.facts, failed.facts), links: check(links, writes.links, failed.links), graphIntegrity: integrity };
  } finally {
    db.close();
  }
}

/** All sessions race to write identical facts and links; each must land exactly once. */
async function runContentionTest(o, E, S, group, groupId, level, view) {
  await daemonStart(E, group);
  const sessions = (
    await Promise.all(Array.from({ length: level }, (_, i) => connectClient(E, S, { transport: 'socket', group, groupId, view, name: `dup-${i}` })))
  );
  await sleep(1500);
  const fresh = readViews(E, group).repositories.find((v) => v.repoId === view.repoId);
  const refs = chunkRefs(fresh, 12);
  const runId = `dup${level}-${Date.now().toString(36)}`;
  const K = 5;
  const records = [];
  const ids = { facts: new Map(), links: new Map() };
  await Promise.all(
    sessions.map(async (s) => {
      for (let k = 0; k < K; k++) {
        const f = await timedCall(s, 'ctx_remember', 'ctx_remember', { content: `scalebench:${runId}:fact${k}`, provenance: 'user', scope: 'group' }, records);
        if (f.ok) (ids.facts.get(k) ?? ids.facts.set(k, new Set()).get(k)).add(f.structured?.id);
        const l = await timedCall(s, 'ctx_link', 'ctx_link', { source: refs[k], target: refs[k + 1], relationship: 'imports', rationale: `scalebench:${runId}:link${k}`, expected_generations: { [fresh.repoId]: fresh.generation } }, records);
        if (l.ok) (ids.links.get(k) ?? ids.links.set(k, new Set()).get(k)).add(l.structured?.link?.id);
      }
    })
  );
  await Promise.allSettled(sessions.map((s) => s.client.close()));
  await sleep(300);
  const db = openRO(path.join(E.ctxHome, 'graph.db'));
  let factRows;
  let linkRows;
  try {
    factRows = db.prepare("SELECT count(*) n FROM verified_facts WHERE json_extract(payload,'$.content') LIKE ?").get(`scalebench:${runId}:fact%`).n;
    // Identity is (source,target,type); the rationale of whichever writer won is retained.
    linkRows = db.prepare("SELECT count(*) n FROM verified_links WHERE json_extract(payload,'$.rationale') LIKE ?").get(`scalebench:${runId}:link%`).n;
  } finally {
    db.close();
  }
  await daemonStop(E);
  const errs = records.filter((r) => !r.ok);
  return {
    sessions: level,
    identicalFactsExpectedRows: K,
    factRowsInStore: factRows,
    identicalLinksExpectedRows: K,
    linkRowsInStore: linkRows,
    distinctFactIdsReturnedPerFact: [...ids.facts.values()].map((s) => s.size),
    distinctLinkIdsReturnedPerLink: [...ids.links.values()].map((s) => s.size),
    errors: errs.length,
    errorKinds: errs.reduce((m, e) => ((m[e.errKind] = (m[e.errKind] ?? 0) + 1), m), {}),
    errorSamples: errs.slice(0, 3).map((e) => e.errText)
  };
}

/**
 * Cold first-use stampede: N sessions start at once while first-use setup is still pending for the
 * registered checkouts (as after an install/upgrade or after registering projects). Every session
 * must end up able to serve a tool call.
 */
async function runColdStartStampede(o, E, S, group, groupId, level, viewsAll) {
  try {
    fs.rmSync(path.join(E.ctxHome, 'installation-setup.json'), { force: true });
  } catch {
    /* absent */
  }
  await daemonStart(E, group);
  const defaults = viewsAll.filter((v) => !v.rootPath.includes('/worktrees/'));
  const t0 = now();
  const outcomes = await Promise.all(
    Array.from({ length: level }, async (_, i) => {
      const records = [];
      let session;
      try {
        session = await connectClient(E, S, { transport: 'stdio', group, groupId, view: defaults[i % defaults.length], name: `cold-${i}` });
        const r = await timedCall(session, 'get_context', 'get_context', { prompt: 'handler', max_tokens: 800 }, records);
        return { ok: r.ok, err: r.errText, stderr: session.stderrTail.join('').slice(-300), session };
      } catch (e) {
        return { ok: false, err: String(e?.message ?? e).slice(0, 300), stderr: session?.stderrTail?.join('').slice(-300) ?? '', session };
      }
    })
  );
  const wallMs = now() - t0;
  await Promise.allSettled(outcomes.map((x) => x.session?.client.close()));
  await sleep(1500);
  // A session closed mid-setup can be killed while holding the upgrade lock. Record it, then clear it
  // (only after confirming the owner is gone) so later steps are not wedged by it.
  let staleLock = false;
  const lockFile = path.join(E.ctxHome, 'upgrade.lock');
  if (fs.existsSync(lockFile)) {
    try {
      const pid = JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      staleLock = !alive;
      if (!alive) fs.rmSync(lockFile, { force: true });
    } catch {
      staleLock = true;
      fs.rmSync(lockFile, { force: true });
    }
  }
  await daemonStop(E);
  const failed = outcomes.filter((x) => !x.ok);
  return {
    sessions: level,
    wallMs: Math.round(wallMs),
    failed: failed.length,
    staleUpgradeLockLeftBehind: staleLock,
    failedWithUpgradeLockError: failed.filter((x) => /upgrade is already in progress/i.test(`${x.err} ${x.stderr}`)).length,
    samples: failed.slice(0, 2).map((x) => (x.err ?? '').slice(0, 200))
  };
}

async function phaseSessions(o, E, group, repeatsOut) {
  const S = await sdk();
  const initial = readViews(E, group);
  const groupId = initial.groupId ?? initial.group_id ?? undefined;
  let gid = groupId;
  if (!gid) {
    const reg = openRO(path.join(E.ctxHome, 'registry.db'));
    try {
      const t = reg.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      const tbl = t.find((n) => /^(workspaces|groups)$/.test(n));
      gid = reg.prepare(`SELECT id FROM ${tbl} WHERE name=?`).get(group).id;
    } finally {
      reg.close();
    }
  }
  const results = [];
  for (const level of o.clients) {
    // Cold start first (this also leaves first-use setup complete, as in a steady-state install).
    const coldStart = [];
    for (let r = 0; r < o.repeats; r++) {
      log(`[coldstart] ${level} sessions, attempt ${r + 1}/${o.repeats}`);
      try {
        coldStart.push(await runColdStartStampede(o, E, S, group, gid, Math.min(level, 32), initial.repositories));
      } catch (e) {
        coldStart.push({ error: String(e?.message ?? e) });
        await daemonStop(E);
      }
    }
    if (!o.phases.includes('sessions')) {
      repeatsOut.push({ clients: level, coldStart });
      continue;
    }
    const runs = [];
    for (let r = 0; r < o.repeats; r++) {
      log(`[sessions] ${o.transport} x${level} run ${r + 1}/${o.repeats}`);
      runs.push(await runSessionLevel(o, E, S, group, gid, level, initial.repositories, r, o.transport));
    }
    let contention;
    try {
      contention = await runContentionTest(o, E, S, group, gid, Math.min(level, 32), initial.repositories[0]);
    } catch (e) {
      contention = { error: String(e?.message ?? e), daemonLogTail: readDaemonLog(E).slice(-1500) };
      await daemonStop(E);
    }
    repeatsOut.push({ clients: level, coldStart, runs, contention });
  }
  return results;
}

// ----------------------------------------------------------------------------- phase: incremental
async function waitFor(fn, timeoutMs, intervalMs = 150) {
  const t0 = now();
  for (;;) {
    const v = await fn();
    if (v) return now() - t0;
    if (now() - t0 > timeoutMs) return null;
    await sleep(intervalMs);
  }
}

function editFile(root, rel, marker) {
  const p = path.join(root, rel);
  fs.appendFileSync(p, `\nexport const ${marker} = '${marker}';\n`);
}

async function phaseIncremental(o, E, group, fixtures) {
  const S = await sdk();
  const initial = readViews(E, group);
  const reg = openRO(path.join(E.ctxHome, 'registry.db'));
  let gid;
  try {
    const t = reg.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const tbl = t.find((n) => /^(workspaces|groups)$/.test(n));
    gid = reg.prepare(`SELECT id FROM ${tbl} WHERE name=?`).get(group).id;
  } finally {
    reg.close();
  }
  const defaults = initial.repositories.filter((v) => !v.rootPath.includes('/worktrees/'));
  const byTag = new Map(fixtures.repos.map((r) => [r.tag, r]));
  const out = { live: [], catchUp: null };

  // --- live: sessions connected to K repositories, each gets `edits` files edited at once.
  for (const k of o.incrementalRepos) {
    const kk = Math.min(k, defaults.length);
    log(`[incremental] live edits, ${kk} connected repos`);
    await daemonStart(E, group);
    const sessions = await Promise.all(
      defaults.slice(0, kk).map((v, i) => connectClient(E, S, { transport: 'socket', group, groupId: gid, view: v, name: `inc-${i}` }))
    );
    await sleep(4000); // let watchers start and reconcile
    const stop = startSampler(() => [E.daemon.pid]);
    const runTag = Date.now().toString(36);
    const edits = [];
    const t0 = now();
    for (const s of sessions) {
      const repo = byTag.get(s.view.name);
      const files = repo.tsFiles.slice(0, o.edits);
      files.forEach((rel, j) => {
        const marker = `incmark_${runTag}_${s.view.name}_${j}`;
        editFile(repo.root, rel, marker);
        edits.push({ session: s, marker, rel, t: now() });
      });
    }
    const editsWallMs = now() - t0;
    const dbs = new Map(sessions.map((x) => [x.view.repoId, openRO(x.view.dbPath)]));
    const indexed = (e) =>
      !!dbs.get(e.session.view.repoId).prepare('SELECT 1 FROM chunks WHERE content LIKE ? LIMIT 1').get(`%${e.marker}%`);
    const latencies = await Promise.all(
      edits.map(async (e) => {
        const ms = await waitFor(() => indexed(e), 120_000, 50);
        return ms === null ? null : now() - e.t;
      })
    );
    // End-to-end: the edited file must also come back from retrieval.
    let retrievable = 0;
    for (const e of edits) {
      const rel = e.rel;
      const r = await e.session.client.callTool({ name: 'get_context', arguments: { prompt: e.marker, max_tokens: 1500 } });
      if ((r.structuredContent?.chunks ?? []).some((c) => c.relativePath === rel)) retrievable++;
    }
    for (const d of dbs.values()) d.close();
    const resources = await stop();
    const visible = latencies.filter((x) => x !== null);
    out.live.push({
      connectedRepos: kk,
      filesEditedPerRepo: o.edits,
      totalEdits: edits.length,
      editsVisible: visible.length,
      editsNeverIndexedWithin120s: edits.length - visible.length,
      editsRetrievableViaGetContext: retrievable,
      editToIndexedMs: summarize(visible),
      allVisibleAfterMs: visible.length ? Math.round(Math.max(...visible)) : null,
      daemonPeakRssMiB: Math.round(resources.peakRssBytes / 2 ** 20),
      daemonMeanCpuPercent: resources.meanCpuPercent,
      editsWallMs: Math.round(editsWallMs)
    });
    await Promise.allSettled(sessions.map((s) => s.client.close()));
    await daemonStop(E);
  }

  // --- catch-up: daemon down, edit `edits` files in EVERY repo, then connect one session per repo
  //     (the only incremental path available to repositories nobody is watching).
  log('[incremental] catch-up after downtime');
  const runTag = Date.now().toString(36);
  let touched = 0;
  for (const repo of fixtures.repos) {
    repo.tsFiles.slice(0, o.edits).forEach((rel, j) => {
      editFile(repo.root, rel, `catchmark_${runTag}_${repo.tag}_${j}`);
      touched++;
    });
    for (const wt of repo.worktrees) {
      fs.appendFileSync(path.join(wt, `src/wt0-only.ts`), `\nexport const catchmark_${runTag}_${repo.tag}_wt = 1;\n`);
      touched++;
    }
  }
  await daemonStart(E, group);
  const stop = startSampler(() => [E.daemon.pid]);
  const t0 = now();
  const targets = defaults;
  const sessions = await Promise.all(
    targets.map((v, i) => connectClient(E, S, { transport: 'socket', group, groupId: gid, view: v, name: `catch-${i}` }))
  );
  const connectMs = now() - t0;
  const dbs = new Map(targets.map((v) => [v.repoId, openRO(v.dbPath)]));
  const marker = (v) => `catchmark_${runTag}_${v.name}_0`;
  const pendingViews = new Set(targets.map((v) => v.repoId));
  const doneAt = new Map();
  await waitFor(async () => {
    for (const v of targets) {
      if (pendingViews.has(v.repoId) && dbs.get(v.repoId).prepare('SELECT 1 FROM chunks WHERE content LIKE ? LIMIT 1').get(`%${marker(v)}%`)) {
        pendingViews.delete(v.repoId);
        doneAt.set(v.repoId, now() - t0);
      }
    }
    return pendingViews.size === 0;
  }, 15 * 60_000, 100);
  for (const d of dbs.values()) d.close();
  const found = doneAt.size;
  const missing = pendingViews.size;
  const settled = missing === 0 ? 1 : null;
  const resources = await stop();
  out.catchUp = {
    repos: targets.length,
    sessionsConnected: sessions.length,
    filesEditedTotalIncludingWorktrees: touched,
    connectAllMs: Math.round(connectMs),
    allEditsIndexedAfterMs: settled === null ? null : Math.round(Math.max(...doneAt.values())),
    perRepoIndexedMs: summarize([...doneAt.values()]),
    markersFound: found,
    markersMissing: missing,
    daemonPeakRssMiB: Math.round(resources.peakRssBytes / 2 ** 20),
    daemonMeanCpuPercent: resources.meanCpuPercent
  };
  await Promise.allSettled(sessions.map((s) => s.client.close()));
  await daemonStop(E);
  return out;
}

// ----------------------------------------------------------------------------- report
function mib(b) {
  return b == null ? 'n/a' : (b / 2 ** 20).toFixed(1);
}
function printSummary(res) {
  const L = [];
  L.push('\n## Summary');
  if (res.index) {
    for (const i of res.index) {
      L.push(`index c=${i.concurrency}: ${i.wallMs} ms, ${i.indexedFiles} files / ${i.checkoutsRegistered} checkouts, ${i.filesPerSecond} files/s, peak RSS/process ${i.perProcessPeakRssMiB?.max} MiB, DB ${mib(i.dbBytes)} MiB, failed adds ${i.failedRepoAdds}`);
    }
  }
  for (const level of res.sessions ?? []) {
    for (const c of level.coldStart ?? [])
      L.push(`coldstart x${c.sessions}: ${c.failed} failed (${c.failedWithUpgradeLockError} upgrade-lock), ${c.wallMs} ms${c.error ? ' ERROR ' + c.error : ''}`);
    for (const r of level.runs ?? []) {
      L.push(
        `sessions x${r.sessions} (${r.transport}): ${r.throughputOpsPerSec} ops/s, p50/p95/p99 ${r.latencyMs.all.p50}/${r.latencyMs.all.p95}/${r.latencyMs.all.p99} ms, failed ${r.opsFailed}, lockErr ${r.sqliteLockErrorsToClients}, lost f/l ${r.verification.facts.lost}/${r.verification.links.lost}, dup f/l ${r.verification.facts.duplicated}/${r.verification.links.duplicated}`
      );
    }
  }
  process.stderr.write(L.join('\n') + '\n');
}

// ----------------------------------------------------------------------------- main
async function main() {
  const o = parseArgs(process.argv);
  if (!fs.existsSync(CLI)) throw new Error('dist/ is missing. Run `npm run build` first.');
  const parent = fs.mkdtempSync(path.join(o.workDir, 'cx-scale-run-'));
  const results = { schema: 1, tool: 'scripts/bench/concurrency-scale.mjs', startedAt: new Date().toISOString(), machine: machineSpec(), options: o };
  const envs = [];
  try {
    log(`[setup] generating ${o.repos} repos (+${o.worktrees} with worktrees), seed ${o.seed}`);
    const tGen = now();
    const fixtures = generateFixtures(o, parent);
    results.fixtures = { ...fixtures.stats, generationMs: Math.round(now() - tGen) };
    const needIndex = true; // sessions/incremental need an indexed corpus
    const idx = [];
    let primary;
    for (const c of o.indexConcurrency) {
      const { result, E } = await phaseIndex(o, fixtures, parent, c);
      idx.push(result);
      envs.push(E);
      if (!primary && !result.fatal) primary = E;
      // Parallel-run environments are measurement-only; free the space once recorded.
      if (E !== primary && !o.keep) {
        try {
          fs.rmSync(E.base, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
    if (o.phases.includes('index') || needIndex) results.index = idx;
    if (!primary) throw new Error('No index run succeeded; cannot continue.');
    {
      // First CLI use after registering projects runs per-checkout first-use setup; time it at scale.
      const r = await runCli(['status'], { env: primary.env, cwd: primary.base });
      const after = readAllCheckouts(primary);
      results.firstUseSetupAfterRegistering = {
        checkoutsExpected: fixtures.stats.checkouts,
        checkoutsAfter: after.length,
        checkoutsReady: after.filter((v) => v.state === 'ready').length,
        indexedFilesAfter: countIndexed(after).files,
        indexedChunksAfter: countIndexed(after).chunks,
        dbBytesAfter: dirSize(primary.ctxHome),
        wallMs: Math.round(r.wallMs),
        peakRssMiB: r.maxRssBytes ? Math.round(r.maxRssBytes / 2 ** 20) : null,
        exitCode: r.code
      };
    }
    if (o.phases.includes('sessions') || o.phases.includes('coldstart')) {
      results.sessions = [];
      await phaseSessions(o, primary, 'bench', results.sessions);
    }
    if (o.phases.includes('incremental')) results.incremental = await phaseIncremental(o, primary, 'bench', fixtures);
    results.finishedAt = new Date().toISOString();
    results.loadAvgAtEnd = loadSnapshot();
  } catch (e) {
    results.error = String(e?.stack ?? e);
    process.exitCode = 1;
  } finally {
    for (const E of envs) {
      try {
        await daemonStop(E);
      } catch {
        /* best effort */
      }
    }
    if (!o.keep) fs.rmSync(parent, { recursive: true, force: true });
    else log(`[keep] ${parent}`);
  }
  printSummary(results);
  const json = JSON.stringify(results, null, 2);
  if (o.out) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, json + '\n');
    log(`wrote ${o.out}`);
  } else process.stdout.write(json + '\n');
}

main().catch((e) => {
  process.stderr.write(`${e?.stack ?? e}\n`);
  process.exit(1);
});
