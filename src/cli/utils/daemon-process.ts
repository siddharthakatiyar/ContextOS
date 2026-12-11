import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * True when `arg` is this package's CLI script. npm installs `bin/contextos` as a symlink into
 * the package (e.g. ~/.nvm/versions/node/vX/bin/contextos), so the path is resolved first.
 */
export function isContextosCliScript(arg: string): boolean {
  if (!path.isAbsolute(arg)) return false;
  const resolved = realPath(arg);
  const pattern = /[/\\]bin[/\\]contextos(?:\.js)?$/;
  // The resolved target must itself be the CLI script, not any file a `bin/contextos` link names.
  if (!pattern.test(resolved)) return false;
  let root = path.dirname(resolved);
  for (let i = 0; i < 4; i++, root = path.dirname(root)) {
    try {
      if (
        JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name ===
        '@siddharthakatiyar/contextos'
      )
        return true;
    } catch {
      /* The script may be in dist/bin. */
    }
  }
  return false;
}

/**
 * True when a `ps -o args=` line runs one of `scripts` with `daemon start`. The script may be
 * a symlink to it, and `ps` joins argv with spaces, so every absolute suffix is tried.
 */
export function runsDaemonScript(command: string, scripts: string[]): boolean {
  const targets = new Set(scripts.flatMap((script) => [script, realPath(script)]));
  for (const match of command.matchAll(/ daemon start(?=\s|$)/g)) {
    const prefix = command.slice(0, match.index);
    for (let i = prefix.indexOf(' /'); i >= 0; i = prefix.indexOf(' /', i + 1)) {
      const candidate = prefix.slice(i + 1);
      if (targets.has(candidate) || targets.has(realPath(candidate))) return true;
    }
  }
  return false;
}

/** A PID file alone never authorizes signalling a process (PIDs can be reused). */
export function verifiedDaemonProcess(pid: number, platform = process.platform): boolean {
  try {
    if (pid === process.pid || pid <= 0 || !Number.isSafeInteger(pid)) return false;
    if (platform === 'linux') {
      if (fs.statSync(`/proc/${pid}`).uid !== process.getuid?.()) return false;
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (!args.some((arg, i) => arg === 'daemon' && args[i + 1] === 'start')) return false;
      return args.some(isContextosCliScript);
    }
    if (platform === 'darwin') {
      const uid = execFileSync('ps', ['-p', String(pid), '-o', 'uid='], {
        encoding: 'utf8',
        timeout: 2000
      }).trim();
      if (Number(uid) !== process.getuid?.()) return false;
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
        encoding: 'utf8',
        timeout: 2000
      }).trim();
      const scripts = [
        path.resolve(import.meta.dirname, '../../../bin/contextos.js'),
        path.resolve(import.meta.dirname, '../../../dist/bin/contextos.js')
      ];
      return runsDaemonScript(command, scripts) && /(?:^|\/)node(?:\s|$)/.test(command);
    }
    return false;
  } catch {
    return false;
  }
}
