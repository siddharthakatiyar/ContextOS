import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  assertNoSymlinkInPath,
  ensurePrivateStateDir,
  removePrivateStateFile
} from '../../utils/secure-state.js';

/**
 * Short-lived advisory lease for first-use setup work that is idempotent.
 *
 * Unlike the global upgrade lock, a lease never blocks other sessions from starting: it only
 * keeps two setup processes from redoing the same checkout at the same time. Correctness does not
 * depend on it, so a dead owner's lease is reclaimed automatically (the race in doing so can at
 * worst cause one checkout to be set up twice, which is harmless).
 */
interface LeaseRecord {
  pid: number;
  token: string;
  startedAt: number;
}

export interface SetupLease {
  release: () => void;
}

/** A lease older than this is treated as abandoned even if its PID was reused by another process. */
const MAX_LEASE_AGE_MS = 30 * 60_000;
/** An empty or garbled lease younger than this is a holder between create and first write. */
const UNREADABLE_GRACE_MS = 5_000;

function leaseDir(): string {
  return path.join(os.homedir(), '.contextos', 'setup-leases');
}

export function setupLeasePath(key: string): string {
  const name = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
  return path.join(leaseDir(), `${name}.lease`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readRecord(file: string): LeaseRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LeaseRecord>;
    if (
      Number.isSafeInteger(parsed.pid) &&
      typeof parsed.token === 'string' &&
      typeof parsed.startedAt === 'number'
    )
      return parsed as LeaseRecord;
  } catch {
    /* Missing or unreadable. */
  }
  return undefined;
}

/** What a reclaimer saw when it judged a lease abandoned. */
interface StaleSnapshot {
  token?: string;
  ino: number;
}

function staleSnapshot(file: string): StaleSnapshot | undefined {
  try {
    const record = readRecord(file);
    const stat = fs.lstatSync(file);
    if (record) {
      return !alive(record.pid) || Date.now() - record.startedAt > MAX_LEASE_AGE_MS
        ? { token: record.token, ino: stat.ino }
        : undefined;
    }
    return Date.now() - stat.mtimeMs > UNREADABLE_GRACE_MS ? { ino: stat.ino } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove the abandoned lease `seen` without ever deleting a live one. Deleting by path would let a
 * slow reclaimer unlink the fresh lease another reclaimer created after removing the same dead
 * file. Instead the file is renamed (atomically, so only one reclaimer wins a given file) to a
 * private tombstone and its identity is verified; if it turns out not to be the lease that was
 * judged dead, it is put back with link(), which never overwrites.
 */
function reclaim(file: string, seen: StaleSnapshot): void {
  const tombstone = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.stale`;
  try {
    fs.renameSync(file, tombstone);
  } catch {
    return; // Someone else reclaimed it first.
  }
  try {
    const record = readRecord(tombstone);
    const same = seen.token !== undefined ? record?.token === seen.token : !record;
    if (!same) {
      try {
        fs.linkSync(tombstone, file);
      } catch {
        /* A newer lease already exists; nothing safe left to restore. */
      }
    }
  } finally {
    fs.rmSync(tombstone, { force: true });
  }
}

/** Take the lease for `key`, or return undefined while a live process holds it. */
export function tryAcquireSetupLease(key: string): SetupLease | undefined {
  const file = setupLeasePath(key);
  ensurePrivateStateDir(path.dirname(file));
  assertNoSymlinkInPath(file);
  const token = crypto.randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(
        file,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600
      );
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, startedAt: Date.now() } satisfies LeaseRecord)
        );
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          if (readRecord(file)?.token === token) removePrivateStateFile(file);
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const seen = staleSnapshot(file);
      if (!seen) return undefined;
      reclaim(file, seen);
    }
  }
  return undefined;
}

/** Wait for a lease that guards a millisecond-scale read-modify-write. */
export async function acquireSetupLease(key: string, timeoutMs = 10_000): Promise<SetupLease> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lease = tryAcquireSetupLease(key);
    if (lease) return lease;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for setup lease ${key}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
