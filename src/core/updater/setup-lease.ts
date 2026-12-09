import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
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
 * depend on it, so a dead owner's lease is reclaimed automatically, by exactly one reclaimer
 * (serialised on an SQLite lock; see reclaim()).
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
 * The reclaim critical section is a stat, a read and an unlink (well under a millisecond), so a
 * short synchronous busy wait is enough; a longer wait happens asynchronously in acquireSetupLease.
 */
const RECLAIM_LOCK_TIMEOUT_MS = 50;

function reclaimLockPath(): string {
  return path.join(os.homedir(), '.contextos', 'setup-reclaim.db');
}

/** Why a reclaim attempt did not remove the lease: busy is transient, unavailable is not. */
type ReclaimResult = 'done' | 'busy' | 'unavailable';

/** Thrown by acquireSetupLease when abandoned leases cannot be reclaimed at all. */
export class SetupLeaseUnavailableError extends Error {}

let lastUnavailable: string | undefined;

/**
 * Remove the abandoned lease `seen` without ever deleting a live one, and so that only one of many
 * concurrent reclaimers removes it. Reclaimers serialise on an SQLite write lock (BEGIN IMMEDIATE),
 * which the operating system releases when its holder exits, so a crashed or paused reclaimer can
 * neither wedge reclaiming nor be overtaken. The holder re-checks that the lease is still the very
 * file judged dead (same inode and token) and only then unlinks it; while the dead file exists no new
 * lease can be created (creation is O_EXCL), so the check-then-unlink cannot remove a live lease.
 * File-based reclaiming (rename away and restore, or a guard file) always left a window in which a
 * third process could create a lease, giving two owners.
 *
 * Never throws. A lock database that cannot be opened or locked for any reason other than another
 * reclaimer holding it reports `unavailable`, and is left for the owner to remove.
 */
function reclaim(file: string, seen: StaleSnapshot): ReclaimResult {
  const lockFile = reclaimLockPath();
  let db: Database.Database | undefined;
  try {
    assertNoSymlinkInPath(lockFile);
    db = new Database(lockFile, { timeout: RECLAIM_LOCK_TIMEOUT_MS });
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    try {
      db?.close();
    } catch {
      /* Already unusable. */
    }
    const code = String((error as { code?: unknown }).code ?? '');
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return 'busy';
    // Anything else (unopenable, corrupt, a symlink) needs the owner: deleting a lock file by path
    // here could remove a valid one another process just recreated and is holding.
    lastUnavailable = `${lockFile}: ${code || (error as Error).message}${
      code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT'
        ? ' (it holds no data: remove it while no ContextOS process runs)'
        : ''
    }`;
    return 'unavailable';
  }
  let result: ReclaimResult = 'done';
  try {
    const now = staleSnapshot(file);
    if (now && now.ino === seen.ino && now.token === seen.token) fs.rmSync(file, { force: true });
  } catch {
    result = 'busy'; // Could not remove it this time; the caller may try again later.
  } finally {
    try {
      db.exec('COMMIT');
    } catch {
      /* Nothing was written; closing releases the lock. */
    }
    try {
      db.close();
    } catch {
      /* The lock is released when the handle goes away. */
    }
  }
  return result;
}

/** The lease attempt, and whether abandoned leases could not be reclaimed at all. */
function attemptLease(key: string): { lease?: SetupLease; unavailable: boolean } {
  const file = setupLeasePath(key);
  ensurePrivateStateDir(path.dirname(file));
  assertNoSymlinkInPath(file);
  const token = crypto.randomBytes(16).toString('hex');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createRecord(file, token)) {
      let released = false;
      return {
        unavailable: false,
        lease: {
          release: () => {
            if (released) return;
            released = true;
            if (readRecord(file)?.token === token) removePrivateStateFile(file);
          }
        }
      };
    }
    const seen = staleSnapshot(file);
    if (!seen) return { unavailable: false };
    const result = reclaim(file, seen);
    // Busy: another reclaimer is on it; let the caller come back rather than spin here.
    if (result !== 'done') return { unavailable: result === 'unavailable' };
  }
  return { unavailable: false };
}

/**
 * Take the lease for `key`, or return undefined while a live process holds it (or another session is
 * reclaiming an abandoned one). Never blocks long. Throws SetupLeaseUnavailableError when an abandoned
 * lease can never be reclaimed because the reclaim lock is unusable, so callers do not mistake it for
 * a live owner forever.
 */
export function tryAcquireSetupLease(key: string): SetupLease | undefined {
  const { lease, unavailable } = attemptLease(key);
  if (unavailable) throw unavailableError(key);
  return lease;
}

function unavailableError(key: string): SetupLeaseUnavailableError {
  return new SetupLeaseUnavailableError(
    `Cannot reclaim abandoned setup lease ${key}: the reclaim lock is unavailable (${lastUnavailable}).`
  );
}

/** Wait for a lease that guards a millisecond-scale read-modify-write. */
export async function acquireSetupLease(key: string, timeoutMs = 10_000): Promise<SetupLease> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { lease, unavailable } = attemptLease(key);
    if (lease) return lease;
    if (unavailable) throw unavailableError(key);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for setup lease ${key}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
