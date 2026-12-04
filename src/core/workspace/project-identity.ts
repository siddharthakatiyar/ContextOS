import fs from 'node:fs';
import path from 'node:path';

/**
 * Remote-stable project identity (RFC 0001).
 *
 * Identity keys are versioned strings: `override:v1:<value>`, `remote:v1:<host>/<path>` and
 * `local:v1:<sha256>`. The first one present in that order is the project's canonical identity.
 * Everything in this file is pure or reads only trusted ContextOS configuration; nothing here
 * runs Git or touches a repository's own files.
 */
export type IdentityKind = 'override' | 'remote' | 'local';
export const IDENTITY_KIND_ORDER: readonly IdentityKind[] = ['override', 'remote', 'local'];
export const IDENTITY_KEY_VERSION = 'v1';

export const overrideIdentityKey = (value: string): string =>
  `override:${IDENTITY_KEY_VERSION}:${value}`;
export const localIdentityKey = (hash: string): string => `local:${IDENTITY_KEY_VERSION}:${hash}`;

const DEFAULT_PORTS = new Set(['22', '80', '443', '9418']);
const MAX_URL_LENGTH = 2048;
/** Anything that cannot appear in a normalised remote; also keeps option-like input out of Git. */
const UNSAFE = {
  test: (value: string): boolean =>
    /\s/.test(value) || [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
};
const HOST = /^[A-Za-z0-9._-]+$/;
const IPV6 = /^[0-9A-Fa-f:.]+$/;

/**
 * Normalise a remote URL, as returned by `git -c core.fsmonitor=false remote get-url <name>`
 * (step 1 of the RFC runs in discovery), to `<host>[:<port>]/<path>`.
 *
 * Returns `null` for anything that must not produce a `remote` key: local filesystem paths,
 * `file://` URLs and malformed input. Credentials (userinfo), query strings and fragments are
 * discarded before any other processing and never appear in the result, in errors or in logs.
 */
export function normalizeRemoteUrl(raw: string): string | null {
  const input = raw.trim();
  if (!input || input.length > MAX_URL_LENGTH || UNSAFE.test(input) || input.startsWith('-'))
    return null;

  // Step 2: local paths and file:// URLs never produce a key.
  if (/^file:/i.test(input)) return null;
  let url = input;
  if (!input.includes('://')) {
    if (/^[A-Za-z]:/.test(input) || /^[/\\.~]/.test(input)) return null;
    // Step 3: SCP-like `[user@]host:path`, including bracketed IPv6.
    const bracketed = /^((?:[^@/[\]]*@)?\[[^\]]+\]):(.*)$/.exec(input);
    let hostPart: string;
    let rest: string;
    if (bracketed) {
      hostPart = bracketed[1];
      rest = bracketed[2];
    } else {
      const colon = input.indexOf(':');
      if (colon <= 0 || input.slice(0, colon).includes('/')) return null;
      hostPart = input.slice(0, colon);
      rest = input.slice(colon + 1);
    }
    url = `ssh://${hostPart}/${rest.replace(/^\/+/, '')}`;
  }

  // Step 4: parse by hand. WHATWG URL would resolve `..` segments before they can be rejected
  // and keeps the default SSH port for non-special schemes.
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:[?#].*)?$/.exec(url);
  if (!match || /^file$/i.test(match[1])) return null;
  const authority = match[2];
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  let host: string;
  let port: string;
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    if (end < 0) return null;
    const inner = hostPort.slice(1, end);
    const tail = hostPort.slice(end + 1);
    if (!IPV6.test(inner) || (tail && !/^:\d{1,5}$/.test(tail))) return null;
    host = `[${inner}]`;
    port = tail.slice(1);
  } else {
    const colon = hostPort.lastIndexOf(':');
    host = colon < 0 ? hostPort : hostPort.slice(0, colon);
    port = colon < 0 ? '' : hostPort.slice(colon + 1);
    if (!HOST.test(host) || (colon >= 0 && port && !/^\d{1,5}$/.test(port))) return null;
  }
  if (DEFAULT_PORTS.has(port)) port = '';

  // Step 5 (host only is lowercased) and step 6 (path).
  let remotePath = match[3].replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
  if (remotePath.endsWith('.git')) remotePath = remotePath.slice(0, -4);
  if (!remotePath) return null;
  for (const segment of remotePath.split('/'))
    if (!segment || segment === '.' || segment === '..' || /^(%2e){1,2}$/i.test(segment))
      return null;
  return `${host.toLowerCase()}${port ? `:${port}` : ''}/${remotePath}`;
}

/** `remote:v1:<host>/<path>` for a raw remote URL, or `null` when it yields no remote identity. */
export function remoteKeyFromUrl(raw: string): string | null {
  const normalized = normalizeRemoteUrl(raw);
  return normalized === null ? null : `remote:${IDENTITY_KEY_VERSION}:${normalized}`;
}

/** Validate an explicit override value for `project identity set`. */
export function overrideKeyFromValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || UNSAFE.test(trimmed))
    throw new Error(
      'Identity override must be a nonempty value of at most 256 characters without whitespace or control characters.'
    );
  return overrideIdentityKey(trimmed);
}

/** Names that are safe to pass to `git remote get-url`. */
export function validRemoteName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(name) && !name.includes('..');
}

/**
 * Pick the identity remote: the configured name when it exists, otherwise the only remote of the
 * repository. Several remotes without a matching configured name give no identity remote.
 */
export function chooseIdentityRemote(names: string[], configured: string): string | undefined {
  if (validRemoteName(configured) && names.includes(configured)) return configured;
  return names.length === 1 && validRemoteName(names[0]) ? names[0] : undefined;
}

/** Hint when two remote keys differ only by ASCII case of the path (`Acme/Api` vs `acme/api`). */
export function differsOnlyByPathCase(a: string, b: string): boolean {
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

export interface IdentityConfig {
  autoLink: boolean;
  remote: string;
}
export const DEFAULT_IDENTITY_CONFIG: IdentityConfig = { autoLink: false, remote: 'origin' };

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
function identityBlock(file: string): { autoLink?: unknown; remote?: unknown } {
  const block = readJson(file)?.identity;
  return block && typeof block === 'object' && !Array.isArray(block) ? block : {};
}

/**
 * Trusted identity configuration. `identity.autoLink` comes only from the global
 * `<home>/config.json`; `identity.remote` from the global file or the per-project
 * `<home>/projects/<id>/config.json`. The repository's own `.contextos/config.json` is never read.
 */
export function readIdentityConfig(home: string, projectId?: string): IdentityConfig {
  const global = identityBlock(path.join(home, 'config.json'));
  const project = projectId
    ? identityBlock(path.join(home, 'projects', projectId, 'config.json'))
    : {};
  const remote = [project.remote, global.remote].find(
    (value): value is string => typeof value === 'string' && validRemoteName(value)
  );
  return {
    autoLink: global.autoLink === true,
    remote: remote ?? DEFAULT_IDENTITY_CONFIG.remote
  };
}

/**
 * Warn about and remove identity settings that a config source is not trusted to provide.
 * Repository files may set none of `identity.*`; per-project files may not set `autoLink`.
 */
export function stripUntrustedIdentity(
  data: Record<string, unknown>,
  source: 'global' | 'project' | 'repo',
  sourcePath?: string
): void {
  const block = data.identity;
  if (source === 'global' || block === undefined) return;
  const where = sourcePath ? ` in ${sourcePath}` : '';
  if (source === 'repo') {
    console.warn(
      `Ignoring identity.* settings${where}: project identity may only be configured in ~/.contextos/config.json or the per-project config.`
    );
    delete data.identity;
    return;
  }
  if (block && typeof block === 'object' && 'autoLink' in block) {
    console.warn(
      `Ignoring identity.autoLink${where}: it may only be set in ~/.contextos/config.json.`
    );
    delete (block as Record<string, unknown>).autoLink;
  }
}
