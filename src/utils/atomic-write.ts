import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Replace `file` with `data` so concurrent writers never expose a truncated or interleaved file:
 * write a temporary file in the same directory, then rename it over the target. An existing
 * file keeps its mode; a symlink is written through to its target rather than replaced.
 */
export function writeFileAtomic(file: string, data: string, mode: number): void {
  let target = file;
  let finalMode = mode;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
    finalMode = fs.statSync(target).mode & 0o777;
  } catch {
    /* New file (or dangling link: create at the requested path). */
  }
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(temporary, data, { mode: finalMode, flag: 'wx' });
    fs.chmodSync(temporary, finalMode);
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* Best effort. */
    }
    throw error;
  }
}
