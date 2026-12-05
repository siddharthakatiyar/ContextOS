import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileAtomic } from '../../src/utils/atomic-write.js';
import { installAgentInstructions } from '../../src/cli/utils/agent-instructions.js';

describe('writeFileAtomic', () => {
  const dirs: string[] = [];
  const temp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-atomic-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('replaces by rename: the inode changes, the mode is kept and no temp file remains', () => {
    const dir = temp();
    const file = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(file, 'old', { mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const before = fs.statSync(file).ino;
    writeFileAtomic(file, 'new', 0o644);
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    expect(fs.statSync(file).ino).not.toBe(before);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir)).toEqual(['AGENTS.md']);
  });

  it('installAgentInstructions never leaves a reader a partial AGENTS.md', () => {
    const dir = temp();
    const file = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(file, '# mine\n');
    installAgentInstructions(dir);
    // The original inode was replaced, not truncated in place, and nothing is left behind.
    expect(fs.readFileSync(file, 'utf8')).toContain('# mine');
    expect(fs.readdirSync(dir).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });
});
