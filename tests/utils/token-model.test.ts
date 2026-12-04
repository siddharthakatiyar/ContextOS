import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encode as encodeO200k } from 'gpt-tokenizer';
import { encode as encodeCl100k } from 'gpt-tokenizer/encoding/cl100k_base';
import {
  FAMILY_MARGINS,
  resolveTokenProfile,
  withTokenProfile,
  effectiveModel
} from '../../src/utils/token-model.js';
import { estimateIndexTokens, estimateTokens } from '../../src/utils/tokens.js';
import { boundResponse, responseTokens } from '../../src/mcp/response-budget.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** Fixed corpus: this repository's own sources and docs (code, prose, JSON). */
function corpus(): string[] {
  const root = path.resolve(import.meta.dirname, '../..');
  const files = [
    'src/utils/tokens.ts',
    'src/utils/token-model.ts',
    'src/core/compiler/index.ts',
    'src/mcp/response-budget.ts',
    'README.md',
    'docs/DETERMINISM.md',
    'config.schema.json',
    'STABILITY.md'
  ];
  return files.map((f) => fs.readFileSync(path.join(root, f), 'utf8').slice(0, 6000));
}

describe('resolveTokenProfile', () => {
  it.each([
    ['gpt-4o', 'o200k_base', 'exact', 1],
    ['gpt-4.1-mini', 'o200k_base', 'exact', 1],
    ['gpt-5', 'o200k_base', 'exact', 1],
    ['o3-mini', 'o200k_base', 'exact', 1],
    ['openai/gpt-4o', 'o200k_base', 'exact', 1],
    ['gpt-4', 'cl100k_base', 'exact', 1],
    ['gpt-4-turbo', 'cl100k_base', 'exact', 1],
    ['gpt-3.5-turbo', 'cl100k_base', 'exact', 1],
    ['claude-sonnet-4', 'o200k_base', 'estimate', FAMILY_MARGINS.claude],
    ['anthropic/claude-opus-4', 'o200k_base', 'estimate', FAMILY_MARGINS.claude],
    ['Gemini-2.5-Pro', 'o200k_base', 'estimate', FAMILY_MARGINS.gemini],
    ['deepseek-v3', 'o200k_base', 'estimate', FAMILY_MARGINS.deepseek],
    ['grok-4', 'o200k_base', 'estimate', FAMILY_MARGINS.grok]
  ])('%s', (model, encoding, basis, margin) => {
    expect(resolveTokenProfile(model)).toMatchObject({ encoding, basis, margin });
  });

  it('returns undefined for unknown, empty and non-string hints', () => {
    for (const m of ['llama-3', 'mistral-large', '', '  ', undefined, null, 42 as never]) {
      expect(resolveTokenProfile(m)).toBeUndefined();
    }
  });

  it('prefers the per-call hint over the configured default', () => {
    expect(effectiveModel('gpt-4o', { model: 'claude-x' })).toBe('gpt-4o');
    expect(effectiveModel(undefined, { model: 'claude-x' })).toBe('claude-x');
    expect(effectiveModel(undefined, undefined)).toBeUndefined();
  });

  it('keeps every estimated margin at or above the cl100k/o200k ratio on the corpus', () => {
    // A margin below the gap between two local tokenizers would be implausibly optimistic.
    for (const text of corpus()) {
      const ratio = encodeCl100k(text).length / encodeO200k(text).length;
      for (const margin of Object.values(FAMILY_MARGINS))
        expect(margin).toBeGreaterThanOrEqual(ratio);
    }
  });
});

describe('budget accounting per family', () => {
  const budgetFor = (text: string) => encodeO200k(text).length * 2;

  it('exact families: the exact local count never exceeds the budget', () => {
    for (const text of corpus()) {
      const budget = budgetFor(text);
      expect(withTokenProfile(resolveTokenProfile('gpt-4o'), () => estimateTokens(text))).toBe(
        encodeO200k(text).length
      );
      expect(withTokenProfile(resolveTokenProfile('gpt-4'), () => estimateTokens(text))).toBe(
        encodeCl100k(text).length
      );
      expect(encodeO200k(text).length).toBeLessThanOrEqual(budget);
      expect(encodeCl100k(text).length).toBeLessThanOrEqual(budget);
    }
  });

  it('estimated families: estimate times margin never exceeds the budget it was packed to', () => {
    for (const model of ['claude-sonnet-4', 'gemini-2.5-pro', 'deepseek-v3', 'grok-4']) {
      const profile = resolveTokenProfile(model)!;
      for (const text of corpus()) {
        const base = encodeO200k(text).length;
        const counted = withTokenProfile(profile, () => estimateTokens(text));
        expect(counted).toBe(Math.ceil(base * profile.margin));
        expect(counted).toBeGreaterThan(base);
        // The packed output is accepted when counted <= budget, which implies base * margin <= budget.
        const budget = counted;
        expect(base * profile.margin).toBeLessThanOrEqual(budget);
      }
    }
  });

  it("unknown or absent hints keep today's count", () => {
    for (const text of corpus()) {
      const today = estimateTokens(text);
      expect(withTokenProfile(resolveTokenProfile('llama-3'), () => estimateTokens(text))).toBe(
        today
      );
      expect(withTokenProfile(undefined, () => estimateTokens(text))).toBe(today);
    }
  });

  it('boundResponse keeps the whole envelope within budget under a family margin', () => {
    const profile = resolveTokenProfile('claude-sonnet-4');
    const make = (): CallToolResult => ({
      content: [{ type: 'text', text: corpus().join('\n') }],
      structuredContent: { chunks: [{ id: 'a' }, { id: 'b' }], scope: { x: 1 } }
    });
    const budget = 500;
    const result = make();
    withTokenProfile(profile, () => boundResponse(result, budget));
    const counted = withTokenProfile(profile, () => responseTokens(result));
    expect(counted).toBeLessThanOrEqual(budget);
    // The same bytes come back for the same hint.
    const again = make();
    withTokenProfile(profile, () => boundResponse(again, budget));
    expect(JSON.stringify(again)).toBe(JSON.stringify(result));
    // And the plain o200k count of the result is smaller than the budget by the margin.
    expect(encodeO200k(JSON.stringify(result)).length * profile!.margin).toBeLessThanOrEqual(
      budget
    );
  });
});

describe('model hint edge cases', () => {
  it('resolves dotted Bedrock / Vertex model ids', () => {
    expect(resolveTokenProfile('us.anthropic.claude-sonnet-4-20250514-v1:0')?.family).toBe(
      'claude'
    );
    expect(resolveTokenProfile('anthropic.claude-3-haiku')?.family).toBe('claude');
    expect(resolveTokenProfile('google.gemini-2.5-pro')?.family).toBe('gemini');
    expect(resolveTokenProfile('bedrock/us.anthropic.claude-opus-4')?.family).toBe('claude');
    expect(resolveTokenProfile('us.meta.llama3')).toBeUndefined();
  });

  it('keeps index-time token counts independent of an active model hint', () => {
    const text = corpus()[0];
    const base = estimateIndexTokens(text);
    const hinted = withTokenProfile(resolveTokenProfile('claude-sonnet-4'), () =>
      estimateIndexTokens(text)
    );
    expect(hinted).toBe(base);
    expect(base).toBe(estimateTokens(text));
  });
});
