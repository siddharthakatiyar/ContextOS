import crypto from 'node:crypto';
import type { MaintenanceArgs } from './types.js';

const TOKEN_TTL_MS = 10 * 60 * 1000;

interface TokenClaims {
  v: 1;
  action: string;
  args: string;
  scope: string;
  digest: string;
  expiresAt: number;
  nonce: string;
}

export interface TokenExpectation {
  action: string;
  args: MaintenanceArgs;
  scope: string;
  digest: string;
}

export type TokenFailure =
  | 'invalid_token'
  | 'expired'
  | 'used'
  | 'wrong_action'
  | 'args_mismatch'
  | 'scope_mismatch'
  | 'state_changed';

export type TokenCheck = { ok: true; claims: TokenClaims } | { ok: false; reason: TokenFailure };

/** HMAC confirmation tokens are private to one daemon process and expire after ten minutes. */
export class ConfirmationTokenService {
  private readonly used = new Map<string, number>();

  constructor(
    private readonly secret: Buffer = crypto.randomBytes(32),
    private readonly ttlMs = TOKEN_TTL_MS
  ) {
    if (secret.length < 32) throw new Error('Maintenance token secret must be at least 32 bytes.');
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)
      throw new Error('Maintenance token lifetime must be a positive integer.');
  }

  issue(input: TokenExpectation, now = Date.now()): string {
    const claims: TokenClaims = {
      v: 1,
      action: input.action,
      args: canonicalJson(input.args),
      scope: input.scope,
      digest: input.digest,
      expiresAt: now + this.ttlMs,
      nonce: crypto.randomBytes(16).toString('base64url')
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }

  /** Verify and consume atomically; callers should call this immediately before action.run. */
  consume(token: string, expected: TokenExpectation, now = Date.now()): TokenCheck {
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined)
      return { ok: false, reason: 'invalid_token' };
    const expectedSignature = this.sign(payload);
    const provided = Buffer.from(signature, 'base64url');
    const wanted = Buffer.from(expectedSignature, 'base64url');
    if (provided.length !== wanted.length || !crypto.timingSafeEqual(provided, wanted))
      return { ok: false, reason: 'invalid_token' };
    let claims: TokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenClaims;
    } catch {
      return { ok: false, reason: 'invalid_token' };
    }
    if (
      claims.v !== 1 ||
      typeof claims.action !== 'string' ||
      typeof claims.args !== 'string' ||
      typeof claims.scope !== 'string' ||
      typeof claims.digest !== 'string' ||
      !Number.isSafeInteger(claims.expiresAt) ||
      typeof claims.nonce !== 'string'
    )
      return { ok: false, reason: 'invalid_token' };
    if (claims.expiresAt <= now) return { ok: false, reason: 'expired' };
    for (const [nonce, expiresAt] of this.used) if (expiresAt <= now) this.used.delete(nonce);
    if (this.used.has(claims.nonce)) return { ok: false, reason: 'used' };
    if (claims.action !== expected.action) return { ok: false, reason: 'wrong_action' };
    if (claims.args !== canonicalJson(expected.args)) return { ok: false, reason: 'args_mismatch' };
    if (claims.scope !== expected.scope) return { ok: false, reason: 'scope_mismatch' };
    if (claims.digest !== expected.digest) return { ok: false, reason: 'state_changed' };
    this.used.set(claims.nonce, claims.expiresAt);
    return { ok: true, claims };
  }

  private sign(payload: string): string {
    return crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`;
}

export function digestRecordIds(ids: readonly string[]): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson([...new Set(ids)].sort()))
    .digest('hex');
}

export const MAINTENANCE_TOKEN_TTL_MS = TOKEN_TTL_MS;
