import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { PackRequest } from '../../src/core/pack/index.js';

export interface Fixture {
  dir: string;
  repo: string;
  home: string;
  commit: string;
  git: (...args: string[]) => string;
  target: { projectId: string; root: string; home: string; identity: string };
  request: (over?: Partial<PackRequest>) => PackRequest;
  cleanup: () => void;
}

const FILES: Record<string, string> = {
  'src/auth/refresh.ts': `// Refresh token rotation.
export interface TokenPair {
  access: string;
  refresh: string;
}

export async function rotateRefreshToken(token: string): Promise<TokenPair> {
  const record = await store.consume(token);
  const next = await store.issue(record.subject);
  return next;
}

export function revokeRefreshToken(token: string): void {
  store.revoke(token);
}
`,
  'src/billing/invoice.ts': `export function computeInvoiceTotal(items: number[]): number {
  // sum the line items
  return items.reduce((a, b) => a + b, 0);
}

export function applyDiscount(total: number, percent: number): number {
  return total - (total * percent) / 100;
}
`,
  'src/auth/session.ts': `import { rotateRefreshToken } from './refresh.js';

export async function refreshSession(token: string) {
  // rotate the refresh token when a session is refreshed
  return rotateRefreshToken(token);
}
`,
  'docs/auth.md': `# Auth

Refresh tokens are rotated on every use. See rotateRefreshToken.
`,
  'tests/refresh.test.ts': `import { rotateRefreshToken } from '../src/auth/refresh.js';
test('rotates', async () => {
  expect(await rotateRefreshToken('a')).toBeTruthy();
});
`
};

export function makeFixture(): Fixture {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-pack-')));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const identity = 'remote:v1:example.com/acme/api';
  return {
    dir,
    repo,
    home,
    commit,
    git,
    target: { projectId: 'project-pack', root: repo, home, identity },
    request: (over = {}) => ({
      schema: 'contextos.pack.request/v1',
      project: identity,
      commit,
      query: 'how are refresh tokens rotated rotateRefreshToken',
      role: 'implement',
      budget: { tokens: 4000 },
      include: { facts: true, links: true, content: true },
      ...over
    }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}
