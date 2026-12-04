import { createRequire } from 'node:module';

/** The encoding packs are counted with. Packs never fall back to the heuristic estimate. */
export const PACK_TOKENIZER = 'gpt-tokenizer/o200k_base';

export type TokenCounter = (text: string) => number;

let counter: TokenCounter | null | undefined;

/** Exact o200k_base counter, or null when gpt-tokenizer cannot be loaded. Text is never special-cased. */
export function packTokenCounter(): TokenCounter | null {
  if (counter !== undefined) return counter;
  try {
    const mod = createRequire(import.meta.url)('gpt-tokenizer') as {
      encode?: (text: string, options?: object) => number[];
    };
    const encode = mod.encode;
    counter =
      typeof encode === 'function'
        ? (text) =>
            text
              ? encode(text, { allowedSpecial: new Set(), disallowedSpecial: new Set() }).length
              : 0
        : null;
  } catch {
    counter = null;
  }
  return counter;
}
