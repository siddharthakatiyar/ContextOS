import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
const GIT_BASE = ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'];

export interface TreeBlob {
  path: string;
  /** Git blob object ID (the identity of the bytes). */
  blobOid: string;
  mode: string;
  size: number;
}

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...GIT_BASE, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    maxBuffer: 256 * 1024 * 1024,
    env: GIT_ENV
  });
}

/** Resolve a revision to the full commit and tree object IDs. Throws if it is not a commit. */
export function resolveCommit(root: string, rev: string): { commit: string; tree: string } {
  if (!rev || rev.startsWith('-') || /[\0\n]/.test(rev)) throw new Error('Invalid revision.');
  let commit: string;
  try {
    commit = git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
      .trim()
      .toLowerCase();
  } catch {
    throw new Error(`Cannot resolve "${rev}" to a commit in ${root}.`);
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
    throw new Error(`Cannot resolve "${rev}" to a commit in ${root}.`);
  const tree = git(root, ['rev-parse', '--verify', '--end-of-options', `${commit}^{tree}`]).trim();
  return { commit, tree };
}

/** Regular-file blobs of a commit's tree, sorted by path. Symlinks and submodules are excluded. */
export function listBlobs(root: string, commit: string): TreeBlob[] {
  const out = git(root, ['ls-tree', '-r', '-z', '--long', '--full-tree', commit]);
  const blobs: TreeBlob[] = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, oid, size] = record.slice(0, tab).split(/\s+/);
    if (type !== 'blob' || mode === '120000') continue;
    blobs.push({ path: record.slice(tab + 1), blobOid: oid, mode, size: Number(size) });
  }
  return blobs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The blob ID a path has at a commit, or null when the path is absent or not a regular file. */
export function blobOidAt(root: string, commit: string, file: string): string | null {
  try {
    const oid = git(root, ['rev-parse', '--verify', '--quiet', `${commit}:${file}`]).trim();
    const type = git(root, ['cat-file', '-t', oid]).trim();
    return type === 'blob' ? oid : null;
  } catch {
    return null;
  }
}

/**
 * Reads blobs from the object database through one `git cat-file --batch`
 * process. No checkout and no working-tree file is touched.
 */
export class BlobReader {
  private child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private waiting: (() => void) | undefined;
  private failure: Error | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.child = spawn('git', ['-C', root, ...GIT_BASE, 'cat-file', '--batch'], {
      env: GIT_ENV,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.waiting?.();
    });
    const fail = (error: Error) => {
      this.failure ??= error;
      this.waiting?.();
    };
    this.child.on('error', fail);
    this.child.on('close', () => fail(new Error('git cat-file exited unexpectedly.')));
    this.child.stdin.on('error', fail);
    this.child.stderr.resume();
  }

  private async fill(enough: () => boolean): Promise<void> {
    while (!enough()) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
        // Re-check immediately in case data arrived before the listener was set.
        if (enough() || this.failure) resolve();
      });
    }
  }

  /** Bytes of the blob with this ID. */
  read(oid: string): Promise<Buffer> {
    if (!/^[0-9a-f]{40,64}$/.test(oid)) return Promise.reject(new Error('Invalid blob ID.'));
    const job = this.chain.then(async () => {
      this.child.stdin.write(oid + '\n');
      await this.fill(() => this.buffer.includes(0x0a));
      const eol = this.buffer.indexOf(0x0a);
      const header = this.buffer.subarray(0, eol).toString('utf8');
      const match = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
      if (!match) throw new Error(`Blob ${oid} not found in the object database.`);
      const size = Number(match[3]);
      if (match[2] !== 'blob') throw new Error(`Object ${oid} is not a blob.`);
      const total = eol + 1 + size + 1;
      await this.fill(() => this.buffer.length >= total);
      const body = Buffer.from(this.buffer.subarray(eol + 1, eol + 1 + size));
      this.buffer = this.buffer.subarray(total);
      return body;
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}
