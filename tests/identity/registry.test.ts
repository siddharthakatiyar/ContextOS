import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { gitIdentityRemote } from '../../src/core/workspace/discovery.js';

let temp: string;
let home: string;
const open: WorkspaceRegistry[] = [];
const registryAt = (dir = home, options: { readonly?: boolean } = {}) => {
  const registry = new WorkspaceRegistry(dir, options);
  open.push(registry);
  return registry;
};
function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}
function repository(name: string, remote?: string): string {
  const root = path.join(temp, name);
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(
    root,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init'
  );
  if (remote) git(root, 'remote', 'add', 'origin', remote);
  return root;
}
const API = 'https://github.com/Acme/Api.git';
const API_KEY = 'remote:v1:github.com/Acme/Api';
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

beforeEach(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-identity-')));
  home = path.join(temp, 'home', '.contextos');
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(temp, 'home'));
});
afterEach(() => {
  for (const registry of open.splice(0))
    try {
      registry.close();
    } catch {
      /* already closed */
    }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('identity precedence', () => {
  it('uses the remote when present and the path hash otherwise', () => {
    const registry = registryAt();
    const remote = registry.register(repository('with-remote', API));
    const local = registry.register(repository('no-remote'));
    const identity = registry.projectIdentity(remote.projectId);
    expect(identity).toMatchObject({ canonical: API_KEY, kind: 'remote', linkGroup: null });
    expect(identity.keys.remote).toBe(API_KEY);
    expect(identity.sources.remote).toBe('origin');
    const localIdentity = registry.projectIdentity(local.projectId);
    expect(localIdentity.kind).toBe('local');
    expect(localIdentity.canonical).toBe(`local:v1:${sha(path.join(temp, 'no-remote', '.git'))}`);
    expect(localIdentity.canonical).toBe(localIdentity.keys.local);
  });

  it('keeps the local key equal to the legacy projects.identity_key', () => {
    const registry = registryAt();
    const source = registry.register(repository('a', API));
    const db = new Database(path.join(home, 'registry.db'), { readonly: true });
    try {
      const row = db
        .prepare(
          "SELECT p.identity_key AS k, i.key AS stored FROM projects p JOIN project_identities i ON i.project_id=p.id AND i.kind='local' WHERE p.id=?"
        )
        .get(source.projectId) as { k: string; stored: string };
      expect(row.stored).toBe(`local:v1:${row.k}`);
    } finally {
      db.close();
    }
  });

  it('prefers an override over the remote and falls back when it is removed', () => {
    const registry = registryAt();
    const source = registry.register(repository('a', API));
    expect(registry.setIdentityOverride(source.projectId, 'team/api')).toMatchObject({
      canonical: 'override:v1:team/api',
      kind: 'override',
      keys: { remote: API_KEY }
    });
    expect(registry.unsetIdentityOverride(source.projectId)).toMatchObject({
      canonical: API_KEY,
      kind: 'remote'
    });
    expect(() => registry.setIdentityOverride(source.projectId, 'has space')).toThrow();
  });

  it('does not treat a local-path or file:// remote as an identity', () => {
    const registry = registryAt();
    const origin = repository('origin-repo');
    const cloned = path.join(temp, 'cloned');
    execFileSync('git', ['clone', '-q', origin, cloned]);
    expect(registry.projectIdentity(registry.register(cloned).projectId).kind).toBe('local');
    const fileUrl = repository('file-url', `file://${origin}`);
    expect(registry.projectIdentity(registry.register(fileUrl).projectId).kind).toBe('local');
  });

  it('selects the only remote, but no remote when several exist and none is configured', () => {
    const registry = registryAt();
    const single = repository('single');
    git(single, 'remote', 'add', 'github', API);
    expect(registry.projectIdentity(registry.register(single).projectId).canonical).toBe(API_KEY);
    const several = repository('several');
    git(several, 'remote', 'add', 'a', 'https://example.com/a/one.git');
    git(several, 'remote', 'add', 'b', 'https://example.com/b/two.git');
    expect(registry.projectIdentity(registry.register(several).projectId).kind).toBe('local');
  });

  it('honors identity.remote from the global config', () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ identity: { remote: 'upstream' } })
    );
    const root = repository('fork', 'https://github.com/me/Api.git');
    git(root, 'remote', 'add', 'upstream', API);
    const registry = registryAt();
    const identity = registry.projectIdentity(registry.register(root).projectId);
    expect(identity.canonical).toBe(API_KEY);
    expect(identity.sources.remote).toBe('upstream');
  });

  it('runs Git for the remote with core.fsmonitor disabled and never records credentials', () => {
    const trace = path.join(temp, 'trace.txt');
    vi.stubEnv('GIT_TRACE2', trace);
    const root = repository('secret', 'https://user:hunter2@github.com/Acme/Api.git?token=hunter2');
    expect(gitIdentityRemote(root)).toEqual({ name: 'origin', key: API_KEY });
    const traced = fs.readFileSync(trace, 'utf8');
    expect(traced).toContain('-c core.fsmonitor=false remote get-url origin');
    expect(traced).toContain('-c core.fsmonitor=false remote');
    const registry = registryAt();
    registry.register(root);
    registry.close();
    for (const file of ['registry.db', 'registry.db-wal'])
      if (fs.existsSync(path.join(home, file)))
        expect(fs.readFileSync(path.join(home, file)).toString('latin1')).not.toContain('hunter2');
  });
});

describe('fresh clones and name collisions', () => {
  it('recognizes a fresh clone as the same canonical identity and hints at linking', () => {
    const registry = registryAt();
    const original = repository('api', API);
    const clone = path.join(temp, 'elsewhere', 'api');
    fs.mkdirSync(path.dirname(clone));
    execFileSync('git', ['clone', '-q', original, clone]);
    git(clone, 'remote', 'set-url', 'origin', API);
    const a = registry.register(original);
    const b = registry.register(clone);
    expect(b.projectId).not.toBe(a.projectId);
    expect(registry.projectIdentity(b.projectId).canonical).toBe(
      registry.projectIdentity(a.projectId).canonical
    );
    expect(registry.matchingProjects(b.projectId).map((p) => p.id)).toEqual([a.projectId]);
    // Not linked until the user asks.
    expect(registry.projectIdentity(b.projectId).linkGroup).toBeNull();
    expect(registry.linkGroupProjectIds(b.projectId)).toEqual([b.projectId]);
  });

  it('auto-suffixes a colliding basename when the identity matches', () => {
    const registry = registryAt();
    const first = registry.register(repository('one/api', API));
    const second = registry.register(repository('two/api', API));
    const third = registry.register(repository('three/api', API));
    expect([first.name, second.name, third.name]).toEqual(['api', 'api-2', 'api-3']);
    expect(
      registry
        .matchingProjects('api-3')
        .map((p) => p.name)
        .sort()
    ).toEqual(['api', 'api-2']);
  });

  it('keeps the hard error for unrelated identities and explicit names', () => {
    const registry = registryAt();
    registry.register(repository('one/api', API));
    expect(() =>
      registry.register(repository('two/api', 'https://github.com/Other/Api.git'))
    ).toThrow(/Repository name already exists/);
    expect(() => registry.register(repository('three/api'))).toThrow(
      /Repository name already exists/
    );
    expect(() => registry.register(repository('four/api', API), { name: 'api' })).toThrow(
      /Repository name already exists/
    );
    expect(registry.register(repository('five/api', API), { name: 'api-custom' }).name).toBe(
      'api-custom'
    );
  });
});

describe('link groups', () => {
  function three() {
    const registry = registryAt();
    const names = ['a', 'b', 'c'].map(
      (n) => registry.register(repository(`${n}/api`, API), { name: `api-${n}` }).name
    );
    return { registry, names };
  }

  it('links clones that share an identity and reports the group', () => {
    const { registry } = three();
    expect(registry.linkProjects('api-a', 'api-b')).toEqual({ group: API_KEY, changed: true });
    expect(registry.linkProjects('api-a', 'api-b').changed).toBe(false);
    registry.linkProjects('api-a', 'api-c');
    const identity = registry.projectIdentity('api-a');
    expect(identity.linkGroup).toBe(API_KEY);
    expect(identity.linkedProjects.map((p) => p.name)).toEqual(['api-b', 'api-c']);
    expect(registry.linkGroupProjectIds('api-b')).toHaveLength(3);
  });

  it('refuses projects without a shared remote or override identity', () => {
    const registry = registryAt();
    registry.register(repository('x', API), { name: 'x' });
    registry.register(repository('y', 'https://github.com/Acme/Web.git'), { name: 'y' });
    registry.register(repository('l1'), { name: 'l1' });
    registry.register(repository('l2'), { name: 'l2' });
    expect(() => registry.linkProjects('x', 'y')).toThrow(/must share the same remote or override/);
    expect(() => registry.linkProjects('l1', 'l2')).toThrow(
      /must share the same remote or override/
    );
    expect(() => registry.linkProjects('x', 'x')).toThrow(/itself/);
  });

  it('unlinks one project without touching the others', () => {
    const { registry } = three();
    registry.linkMatchingProjects('api-a');
    expect(registry.unlinkProject('api-b')).toBe(true);
    expect(registry.unlinkProject('api-b')).toBe(false);
    expect(registry.projectIdentity('api-b').linkGroup).toBeNull();
    expect(registry.projectIdentity('api-a').linkedProjects.map((p) => p.name)).toEqual(['api-c']);
    registry.linkProjects('api-b', 'api-c');
    expect(registry.projectIdentity('api-b').linkGroup).toBe(API_KEY);
  });

  it('fails when a project is still in a group from before an identity change', () => {
    const { registry } = three();
    registry.linkMatchingProjects('api-a');
    registry.setIdentityOverride('api-a', 'team/api');
    registry.setIdentityOverride('api-b', 'team/api');
    // The old group still contains api-c, whose identity is still the remote.
    expect(() => registry.linkProjects('api-a', 'api-b')).toThrow(/project unlink/);
    registry.unlinkProject('api-c');
    // Now every member of the old group shares the new canonical identity: groups merge.
    expect(registry.linkProjects('api-a', 'api-b')).toEqual({
      group: 'override:v1:team/api',
      changed: true
    });
    expect(registry.projectIdentity('api-a').linkGroup).toBe('override:v1:team/api');
    expect(registry.projectIdentity('api-b').linkedProjects.map((p) => p.name)).toEqual(['api-a']);
  });

  it('refuses to join a different group than the one a project already has', () => {
    const registry = registryAt();
    for (const n of ['p', 'q', 'r', 's']) registry.register(repository(n, API), { name: n });
    registry.linkProjects('p', 'q');
    registry.setIdentityOverride('r', 'other/api');
    registry.setIdentityOverride('s', 'other/api');
    registry.linkProjects('r', 's');
    registry.setIdentityOverride('p', 'other/api');
    expect(() => registry.linkProjects('p', 'r')).toThrow(/already belong to link group/);
  });

  it('links every matching clone on request and reports conflicts without failing', () => {
    const { registry } = three();
    const result = registry.linkMatchingProjects('api-c');
    expect(result.linked.map((p) => p.name).sort()).toEqual(['api-a', 'api-b']);
    expect(result.skipped).toEqual([]);
  });
});

describe('registry migration', () => {
  /** Rebuild the registry the way 1.3.1 left it: no identity tables or marker, stale cached fingerprints. */
  function downgradeTo131(ids: string[]): void {
    const db = new Database(path.join(home, 'registry.db'));
    try {
      db.exec('DROP TABLE project_links; DROP TABLE project_identities;');
      db.prepare("DELETE FROM registry_metadata WHERE key='identities_migrated'").run();
      for (const id of ids)
        db.prepare('INSERT OR REPLACE INTO registry_metadata VALUES (?,?)').run(
          `discovery:${id}`,
          sha(`1.3.1-fingerprint:${id}`)
        );
    } finally {
      db.close();
    }
  }
  const backups = () => {
    const dir = path.join(home, 'pre-migration-backups');
    return fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((n) => n.startsWith('registry.db-'))
      : [];
  };
  const rows = (kind: string) => {
    const db = new Database(path.join(home, 'registry.db'), { readonly: true });
    try {
      return db
        .prepare(
          'SELECT p.name,i.key FROM project_identities i JOIN projects p ON p.id=i.project_id WHERE i.kind=? ORDER BY p.name'
        )
        .all(kind) as { name: string; key: string }[];
    } finally {
      db.close();
    }
  };

  it('backs up once, backfills local rows, and is a no-op on the next open', () => {
    const roots = ['alpha', 'beta', 'gamma'].map((n) =>
      repository(n, `https://github.com/Acme/${n}.git`)
    );
    const first = registryAt();
    const ids = roots.map((r) => first.register(r).projectId);
    first.reconcile(undefined, { force: true });
    first.close();
    expect(backups()).toHaveLength(0);
    downgradeTo131(ids);

    const migrated = registryAt();
    expect(backups()).toHaveLength(1);
    expect(rows('local')).toHaveLength(3);
    for (const id of ids)
      expect(migrated.projectIdentity(id).canonical).toMatch(/^local:v1:[0-9a-f]{64}$/);
    migrated.close();

    registryAt().close();
    expect(backups()).toHaveLength(1);
    expect(rows('local')).toHaveLength(3);
  });

  it('does not back up an empty registry', () => {
    registryAt().close();
    expect(backups()).toHaveLength(0);
    const db = new Database(path.join(home, 'registry.db'), { readonly: true });
    try {
      expect(
        db.prepare("SELECT value FROM registry_metadata WHERE key='identities_migrated'").get()
      ).toEqual({ value: '1' });
    } finally {
      db.close();
    }
  });

  it('opens read-only both before and after migration', () => {
    const roots = ['alpha', 'beta'].map((n) => repository(n, `https://github.com/Acme/${n}.git`));
    const first = registryAt();
    const ids = roots.map((r) => first.register(r).projectId);
    first.close();
    downgradeTo131(ids);

    const before = registryAt(home, { readonly: true });
    expect(before.projects()).toHaveLength(2);
    for (const id of ids) {
      const identity = before.projectIdentity(id);
      expect(identity).toMatchObject({ kind: 'local', linkGroup: null, linkedProjects: [] });
      expect(identity.canonical).toMatch(/^local:v1:[0-9a-f]{64}$/);
    }
    expect(before.matchingProjects(ids[0])).toEqual([]);
    before.close();

    registryAt().close();
    const after = registryAt(home, { readonly: true });
    expect(after.projectIdentity(ids[0]).kind).toBe('local');
    after.close();
  });

  it('invalidates the cached 1.3.1 fingerprint and backfills remote rows on reconcile', () => {
    const roots = ['alpha', 'beta', 'gamma'].map((n) =>
      repository(n, n === 'gamma' ? undefined : `https://github.com/Acme/${n}.git`)
    );
    const first = registryAt();
    const ids = roots.map((r) => first.register(r).projectId);
    first.reconcile(undefined, { force: true });
    // A second, unforced reconcile is a cache hit and changes nothing.
    first.reconcile();
    first.close();
    downgradeTo131(ids);

    const registry = registryAt();
    expect(rows('remote')).toEqual([]);
    registry.reconcile();
    expect(rows('remote')).toEqual([
      { name: 'alpha', key: 'remote:v1:github.com/Acme/alpha' },
      { name: 'beta', key: 'remote:v1:github.com/Acme/beta' }
    ]);
    expect(registry.projectIdentity(ids[2]).kind).toBe('local');
  });

  it('updates the remote on set-url and removes it on remote removal, keeping links', () => {
    const registry = registryAt();
    const a = repository('a/api', API);
    const b = repository('b/api', API);
    registry.register(a, { name: 'api-a' });
    registry.register(b, { name: 'api-b' });
    registry.reconcile(undefined, { force: true });
    registry.linkProjects('api-a', 'api-b');

    git(a, 'remote', 'set-url', 'origin', 'git@github.com:Acme/Renamed.git');
    registry.reconcile();
    const renamed = registry.projectIdentity('api-a');
    expect(renamed.canonical).toBe('remote:v1:github.com/Acme/Renamed');
    expect(renamed.linkGroup).toBe(API_KEY);
    expect(renamed.linkedProjects.map((p) => p.name)).toEqual(['api-b']);

    git(a, 'remote', 'remove', 'origin');
    registry.reconcile();
    const removed = registry.projectIdentity('api-a');
    expect(removed.kind).toBe('local');
    expect(removed.keys.remote).toBeUndefined();
    expect(removed.linkGroup).toBe(API_KEY);
    expect(registry.projectIdentity('api-b').linkedProjects.map((p) => p.name)).toEqual(['api-a']);

    git(a, 'remote', 'add', 'origin', API);
    registry.reconcile();
    expect(registry.projectIdentity('api-a').canonical).toBe(API_KEY);
  });

  it('keeps the stored identity when Git cannot read the repository config', () => {
    const registry = registryAt();
    const root = repository('a', API);
    const source = registry.register(root);
    fs.writeFileSync(path.join(root, '.git', 'config'), '[core\nbroken');
    registry.reconcile(source.projectId, { force: true });
    expect(registry.projectIdentity(source.projectId).canonical).toBe(API_KEY);
  });
});

describe('downgrade and purge', () => {
  it('cascades both identity tables under 1.3.x deletion statements', () => {
    const registry = registryAt();
    registry.register(repository('a/api', API), { name: 'api-a' });
    registry.register(repository('b/api', API), { name: 'api-b' });
    registry.linkProjects('api-a', 'api-b');
    registry.setIdentityOverride('api-a', 'team/api');
    const project = registry.project('api-a');
    registry.close();

    // 1.3.x `finishDeletion` deletes only these tables, with foreign keys enabled.
    const db = new Database(path.join(home, 'registry.db'));
    try {
      db.pragma('foreign_keys = ON');
      db.transaction(() => {
        db.prepare('DELETE FROM repositories WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM memberships WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM worktrees WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM projects WHERE id=?').run(project.id);
      })();
      for (const table of ['project_identities', 'project_links'])
        expect(
          db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=?`).get(project.id)
        ).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM project_links').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it('keeps linked worktrees and views when an older version reconciles', () => {
    const registry = registryAt();
    registry.register(repository('a/api', API), { name: 'api-a' });
    registry.register(repository('b/api', API), { name: 'api-b' });
    registry.linkProjects('api-a', 'api-b');
    registry.reconcile(undefined, { force: true });
    expect(registry.worktrees().filter((w) => w.removed)).toEqual([]);
    expect(registry.listAll()).toHaveLength(2);
  });

  it('purges a linked project and removes its identity and link rows', () => {
    const registry = registryAt();
    registry.register(repository('a/api', API), { name: 'api-a' });
    registry.register(repository('b/api', API), { name: 'api-b' });
    registry.linkProjects('api-a', 'api-b');
    const id = registry.project('api-a').id;
    registry.purgeProject('api-a');
    expect(registry.projects().map((p) => p.name)).toEqual(['api-b']);
    expect(registry.projectIdentity('api-b').linkedProjects).toEqual([]);
    registry.close();
    const db = new Database(path.join(home, 'registry.db'), { readonly: true });
    try {
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM project_identities WHERE project_id=?').get(id)
      ).toEqual({ n: 0 });
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM project_links WHERE project_id=?').get(id)
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('recreates missing local rows for projects created while downgraded', () => {
    const registry = registryAt();
    const source = registry.register(repository('a', API));
    registry.close();
    const db = new Database(path.join(home, 'registry.db'));
    try {
      db.prepare("DELETE FROM project_identities WHERE kind='local'").run();
    } finally {
      db.close();
    }
    const reopened = registryAt();
    expect(reopened.projectIdentity(source.projectId).keys.local).toMatch(/^local:v1:/);
  });
});

describe('case-mismatch hint', () => {
  it('reports clones whose remote differs only by path case', () => {
    const registry = registryAt();
    registry.register(repository('a', 'https://github.com/Acme/Api.git'), { name: 'a' });
    registry.register(repository('b', 'https://github.com/acme/api.git'), { name: 'b' });
    expect(registry.caseMismatchedRemotes('b')).toEqual([
      { project: expect.objectContaining({ name: 'a' }), remote: 'remote:v1:github.com/Acme/Api' }
    ]);
    expect(registry.matchingProjects('b')).toEqual([]);
    registry.setIdentityOverride('a', 'acme/api');
    registry.setIdentityOverride('b', 'acme/api');
    expect(registry.matchingProjects('b').map((p) => p.name)).toEqual(['a']);
  });
});
