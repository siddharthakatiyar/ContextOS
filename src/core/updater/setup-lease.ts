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
 * depend on it, so a dead owner's lease is reclaimed automatically, by exactly one reclaimer.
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

function staleSnapshot(file: string, maxAgeMs = MAX_LEASE_AGE_MS): StaleSnapshot | undefined {
  try {
    const record = readRecord(file);
    const stat = fs.lstatSync(file);
    if (record) {
      return !alive(record.pid) || Date.now() - record.startedAt > maxAgeMs
        ? { token: record.token, ino: stat.ino }
        : undefined;
    }
    return Date.now() - stat.mtimeMs > UNREADABLE_GRACE_MS ? { ino: stat.ino } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A reclaim guard is held for milliseconds; one whose holder is dead, or that is older than this even
 * though its PID looks alive (PID reuse), was left by a reclaimer that died in the critical section.
 */
const GUARD_MAX_AGE_MS = 60_000;

/** Create `file` exclusively (O_EXCL) holding this process's record; false when it already exists. */
function createRecord(file: string, token: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, token, startedAt: Date.now() } satisfies LeaseRecord)
    );
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Remove an abandoned guard without deleting a live one: rename it (atomically, so only one remover
 * wins a given file) to a private tombstone, check it is the guard judged dead, and put it back with
 * link() (which never overwrites) if it is not.
 */
function removeStaleGuard(guard: string, seen: StaleSnapshot): void {
  const tombstone = `${guard}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.stale`;
  try {
    fs.renameSync(guard, tombstone);
  } catch {
    return; // Someone else removed it first.
  }
  try {
    const record = readRecord(tombstone);
    const same =
      fs.lstatSync(tombstone).ino === seen.ino &&
      (seen.token !== undefined ? record?.token === seen.token : !record);
    if (!same) {
      try {
        fs.linkSync(tombstone, guard);
      } catch {
        /* A newer guard already exists. */
      }
    }
  } finally {
    fs.rmSync(tombstone, { force: true });
  }
}

/**
 * Remove the abandoned lease `seen` without ever deleting a live one, and so that only one of many
 * concurrent reclaimers removes it. Reclaimers serialise on a guard file created with O_EXCL that
 * records the holder; the holder re-checks that the lease is still the very file judged dead (same
 * inode and token) and only then unlinks it. While the dead file exists no new lease can be created
 * (creation is O_EXCL), so the check-then-unlink cannot remove a live lease. A guard is only taken
 * over once its holder is dead (or after GUARD_MAX_AGE_MS), so a slow holder keeps it, and a holder
 * releases only its own guard. Renaming the lease itself away and restoring it was racy: a third
 * process could create a lease in that window, giving two owners.
 */
function reclaim(file: string, seen: StaleSnapshot): void {
  const guard = `${file}.reclaim`;
  const token = crypto.randomBytes(16).toString('hex');
  if (!createRecord(guard, token)) {
    const stale = staleSnapshot(guard, GUARD_MAX_AGE_MS);
    if (stale) removeStaleGuard(guard, stale);
    return; // Another reclaimer holds (or held) the guard; the caller retries.
  }
  try {
    const now = staleSnapshot(file);
    if (now && now.ino === seen.ino && now.token === seen.token) fs.rmSync(file, { force: true });
  } finally {
    if (readRecord(guard)?.token === token) fs.rmSync(guard, { force: true });
  }
}

/** Take the lease for `key`, or return undefined while a live process holds it. */
export function tryAcquireSetupLease(key: string): SetupLease | undefined {
  const file = setupLeasePath(key);
  ensurePrivateStateDir(path.dirname(file));
  assertNoSymlinkInPath(file);
  const token = crypto.randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createRecord(file, token)) {
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          if (readRecord(file)?.token === token) removePrivateStateFile(file);
        }
      };
    }
    const seen = staleSnapshot(file);
    if (!seen) return undefined;
    reclaim(file, seen);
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
