import { describe, expect, it } from 'vitest';
import {
  chooseIdentityRemote,
  differsOnlyByPathCase,
  normalizeRemoteUrl,
  overrideKeyFromValue,
  remoteKeyFromUrl
} from '../../src/core/workspace/project-identity.js';

const CANONICAL = 'github.com/Acme/Api';

describe('remote URL normalization (RFC 0001)', () => {
  it.each([
    // RFC examples
    ['git@github.com:Acme/Api.git', CANONICAL],
    ['https://user:tok@github.com/Acme/Api/?token=x', CANONICAL],
    ['ssh://git@github.com:22/Acme/Api.git/', CANONICAL],
    // scheme, userinfo, default ports
    ['https://github.com/Acme/Api', CANONICAL],
    ['http://github.com:80/Acme/Api.git', CANONICAL],
    ['https://github.com:443/Acme/Api.git', CANONICAL],
    ['git://github.com:9418/Acme/Api.git', CANONICAL],
    ['ssh://github.com:22/Acme/Api', CANONICAL],
    ['git+ssh://git@github.com/Acme/Api.git', CANONICAL],
    ['https://user@github.com/Acme/Api.git', CANONICAL],
    ['https://user:p%40ss@github.com/Acme/Api.git', CANONICAL],
    ['https://x-access-token:ghp_secret@github.com/Acme/Api', CANONICAL],
    // query and fragment
    ['https://github.com/Acme/Api.git?a=b#frag', CANONICAL],
    ['https://github.com/Acme/Api#readme', CANONICAL],
    // host lowercased, path case preserved
    ['https://GitHub.COM/Acme/Api.git', CANONICAL],
    ['https://github.com/acme/api', 'github.com/acme/api'],
    // SCP-like
    ['github.com:Acme/Api', CANONICAL],
    ['git@github.com:/Acme/Api.git', CANONICAL],
    ['git@GitHub.com:Acme/Api.git', CANONICAL],
    ['git@[2001:db8::1]:org/repo.git', '[2001:db8::1]/org/repo'],
    ['[2001:db8::1]:org/repo', '[2001:db8::1]/org/repo'],
    ['ssh://git@[2001:db8::1]:22/org/repo.git', '[2001:db8::1]/org/repo'],
    ['ssh://git@[2001:DB8::1]:2222/org/repo.git', '[2001:db8::1]:2222/org/repo'],
    // slash and .git handling
    ['https://github.com//Acme///Api//', CANONICAL],
    ['https://github.com/Acme/Api.git/', CANONICAL],
    ['https://github.com/Acme/Api.git.git', 'github.com/Acme/Api.git'],
    ['https://github.com/Acme/Api.GIT', 'github.com/Acme/Api.GIT'],
    ['https://github.com/Acme/repo.github.io.git', 'github.com/Acme/repo.github.io'],
    ['https://gitlab.com/group/sub/group/repo.git', 'gitlab.com/group/sub/group/repo'],
    // preserved verbatim: non-default ports, Bitbucket /scm/, host aliases
    ['https://git.example.com:8443/Acme/Api.git', 'git.example.com:8443/Acme/Api'],
    ['ssh://git@git.example.com:2222/Acme/Api.git', 'git.example.com:2222/Acme/Api'],
    ['https://bitbucket.example.com/scm/PRJ/repo.git', 'bitbucket.example.com/scm/PRJ/repo'],
    ['git@work-github:Acme/Api.git', 'work-github/Acme/Api']
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeRemoteUrl(raw)).toBe(expected);
    expect(remoteKeyFromUrl(raw)).toBe(`remote:v1:${expected}`);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['absolute path', '/srv/git/repo.git'],
    ['relative path', '../repo.git'],
    ['dot path', './repo'],
    ['home path', '~/src/repo'],
    ['bare name', 'repo.git'],
    ['file URL', 'file:///srv/git/repo.git'],
    ['file URL upper case', 'FILE:///srv/git/repo.git'],
    ['file URL without slashes', 'file:/srv/git/repo'],
    ['Windows drive path', 'C:\\src\\repo'],
    ['Windows drive path with slash', 'C:/src/repo'],
    ['UNC path', '\\\\server\\share\\repo'],
    ['empty path', 'https://github.com/'],
    ['empty path with .git only', 'https://github.com/.git'],
    ['no path', 'https://github.com'],
    ['SCP-like without path', 'git@github.com:'],
    ['dot segment', 'https://github.com/Acme/./Api'],
    ['dot-dot segment', 'https://github.com/Acme/../Api'],
    ['trailing dot-dot', 'https://github.com/Acme/Api/..'],
    ['encoded dot-dot', 'https://github.com/Acme/%2e%2E/Api'],
    ['SCP-like dot-dot', 'git@github.com:Acme/../Api.git'],
    ['empty host', 'https:///Acme/Api'],
    ['bad host characters', 'https://git hub.com/Acme/Api'],
    ['non-numeric port', 'https://github.com:abc/Acme/Api'],
    ['option-like', '--upload-pack=evil'],
    ['control characters', 'https://github.com/Acme/Api\u0000'],
    ['embedded whitespace', 'https://github.com/Acme/Api repo'],
    ['unterminated IPv6', 'ssh://git@[2001:db8::1/org/repo'],
    ['password containing a slash', 'https://user:pa/ss@github.com/Acme/Api']
  ])('rejects %s', (_label, raw) => {
    expect(normalizeRemoteUrl(raw)).toBeNull();
    expect(remoteKeyFromUrl(raw)).toBeNull();
  });

  it('never exposes credentials or query strings in any result', () => {
    for (const raw of [
      'https://user:hunter2@github.com/Acme/Api.git?token=hunter2#hunter2',
      'ssh://user:hunter2@github.com:22/Acme/Api',
      'https://github.com/Acme/Api.git?access_token=hunter2'
    ]) {
      const result = normalizeRemoteUrl(raw);
      expect(result).toBe(CANONICAL);
      expect(result).not.toMatch(/hunter2|user|token/);
    }
  });

  it('rejects overlong input', () => {
    expect(normalizeRemoteUrl(`https://github.com/${'a'.repeat(3000)}`)).toBeNull();
  });
});

describe('identity remote selection', () => {
  it('prefers the configured remote when present', () => {
    expect(chooseIdentityRemote(['origin', 'upstream'], 'upstream')).toBe('upstream');
    expect(chooseIdentityRemote(['origin', 'upstream'], 'origin')).toBe('origin');
  });
  it('falls back to the only remote when the configured one is missing', () => {
    expect(chooseIdentityRemote(['github'], 'origin')).toBe('github');
  });
  it('has no remote when it is ambiguous or absent', () => {
    expect(chooseIdentityRemote(['a', 'b'], 'origin')).toBeUndefined();
    expect(chooseIdentityRemote([], 'origin')).toBeUndefined();
  });
  it('refuses remote names that could be read as options', () => {
    expect(chooseIdentityRemote(['--evil'], '--evil')).toBeUndefined();
    expect(chooseIdentityRemote(['origin'], '--evil')).toBe('origin');
  });
});

describe('identity helpers', () => {
  it('detects remote keys that differ only by path case', () => {
    expect(
      differsOnlyByPathCase('remote:v1:github.com/Acme/Api', 'remote:v1:github.com/acme/api')
    ).toBe(true);
    expect(
      differsOnlyByPathCase('remote:v1:github.com/Acme/Api', 'remote:v1:github.com/Acme/Api')
    ).toBe(false);
    expect(
      differsOnlyByPathCase('remote:v1:github.com/Acme/Api', 'remote:v1:github.com/Acme/Web')
    ).toBe(false);
  });
  it('builds and validates override keys', () => {
    expect(overrideKeyFromValue('  acme/api ')).toBe('override:v1:acme/api');
    expect(() => overrideKeyFromValue('')).toThrow();
    expect(() => overrideKeyFromValue('has space')).toThrow();
    expect(() => overrideKeyFromValue('x'.repeat(300))).toThrow();
  });
});
