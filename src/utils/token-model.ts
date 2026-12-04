/**
 * Per-model token budgeting.
 *
 * A caller may pass a `model` hint (for example `claude-sonnet-4`, `gpt-4o`, `gemini-2.5-pro`)
 * so that a token budget is measured the way that model family would count it. No network
 * calls and no new dependencies: only tokenizers that ship with `gpt-tokenizer` are used.
 *
 * - Families with a local tokenizer (OpenAI: `o200k_base`, `cl100k_base`) are counted exactly,
 *   with margin 1.
 * - Families without one (Claude, Gemini, DeepSeek, Grok) are counted with `o200k_base` and the
 *   result is multiplied by a documented per-family safety margin, so the packed output stays
 *   within the caller's budget. These are conservative estimates, not measurements.
 * - Unknown or absent hints resolve to `undefined`, which keeps today's behaviour exactly.
 *
 * Resolution is a pure function of the hint, so the same hint always yields the same bytes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';

export type TokenEncoding = 'o200k_base' | 'cl100k_base';

export interface TokenProfile {
  /** Family name, for diagnostics and docs. */
  family: string;
  /** Local tokenizer used for the count. */
  encoding: TokenEncoding;
  /** `exact` when `encoding` is the family's real tokenizer; `estimate` when it is a proxy. */
  basis: 'exact' | 'estimate';
  /** Multiplier applied to the count. 1 for exact families, > 1 for estimated ones. */
  margin: number;
}

/**
 * Safety margins for families without a local tokenizer, relative to `o200k_base` counts.
 * They are deliberately conservative: real tokenizers for these families typically produce
 * 5-20% more tokens than `o200k_base` on source code and English prose, and more on text with
 * many short identifiers or non-Latin scripts.
 */
export const FAMILY_MARGINS = {
  claude: 1.25,
  gemini: 1.15,
  deepseek: 1.15,
  grok: 1.15
} as const;

const O200K: TokenProfile = { family: 'openai', encoding: 'o200k_base', basis: 'exact', margin: 1 };
const CL100K: TokenProfile = {
  family: 'openai-legacy',
  encoding: 'cl100k_base',
  basis: 'exact',
  margin: 1
};

function estimated(family: keyof typeof FAMILY_MARGINS): TokenProfile {
  return {
    family,
    encoding: 'o200k_base',
    basis: 'estimate',
    margin: FAMILY_MARGINS[family]
  };
}

/** Resolve a model hint to a token profile. Returns `undefined` for unknown or empty hints. */
export function resolveTokenProfile(model: string | undefined | null): TokenProfile | undefined {
  if (typeof model !== 'string') return undefined;
  // Accept `provider/model` forms such as `anthropic/claude-sonnet-4`.
  // Also accept dotted Bedrock / Vertex forms such as `us.anthropic.claude-sonnet-4-v1:0`.
  const last = model.trim().toLowerCase().split('/').pop() ?? '';
  const vendor = /^(?:[a-z]{2,4}\.)?(?:anthropic|google|deepseek|xai|openai|meta)\.(.+)$/.exec(
    last
  );
  const name = vendor ? vendor[1] : last;
  if (!name) return undefined;
  if (name.startsWith('claude')) return estimated('claude');
  if (name.startsWith('gemini')) return estimated('gemini');
  if (name.startsWith('deepseek')) return estimated('deepseek');
  if (name.startsWith('grok')) return estimated('grok');
  // OpenAI: gpt-4 and gpt-3.5 (but not gpt-4o, gpt-4.1, gpt-4.5) use cl100k_base.
  if (/^gpt-3\.5/.test(name) || /^gpt-4(?![o.\d])/.test(name)) return CL100K;
  if (name.startsWith('gpt-') || /^o\d/.test(name) || name.startsWith('chatgpt')) return O200K;
  return undefined;
}

type EncodeFn = (text: string) => number[];
const encoders = new Map<TokenEncoding, EncodeFn | null>();

/** Lazily load a local encoder. Returns `null` if the tokenizer is unavailable. */
export function encoderFor(encoding: TokenEncoding): EncodeFn | null {
  if (encoders.has(encoding)) return encoders.get(encoding)!;
  let fn: EncodeFn | null = null;
  try {
    const require = createRequire(import.meta.url);
    const path = encoding === 'o200k_base' ? 'gpt-tokenizer' : `gpt-tokenizer/encoding/${encoding}`;
    const mod = require(path) as { encode?: EncodeFn };
    if (typeof mod.encode === 'function') fn = (text) => mod.encode!(text);
  } catch {
    fn = null;
  }
  encoders.set(encoding, fn);
  return fn;
}

const active = new AsyncLocalStorage<TokenProfile | undefined>();

/** Run `fn` with budgets measured for `profile`. `undefined` keeps today's behaviour. */
export function withTokenProfile<T>(profile: TokenProfile | undefined, fn: () => T): T {
  return active.run(profile, fn);
}

export function activeTokenProfile(): TokenProfile | undefined {
  return active.getStore();
}

/** Margin of the active profile (1 when none). */
export function activeMargin(): number {
  return active.getStore()?.margin ?? 1;
}

/** Count tokens for a profile: exact local count times its margin, rounded up. */
export function countForProfile(text: string, profile: TokenProfile | undefined): number | null {
  if (!text) return 0;
  const encode = encoderFor(profile?.encoding ?? 'o200k_base');
  if (!encode) return null;
  return Math.ceil(encode(text).length * (profile?.margin ?? 1));
}

/** Pick the effective model hint: the per-call value wins over the configured default. */
export function effectiveModel(
  perCall: string | undefined,
  configured: { model?: string } | undefined
): string | undefined {
  return perCall ?? configured?.model;
}
