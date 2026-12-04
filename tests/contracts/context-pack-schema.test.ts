import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';

// Validates the draft context-pack contract (RFC 0004) against its examples.
// contracts/validate.sh does the same through ajv-cli; this keeps it in CI.
const root = join(process.cwd(), 'contracts');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const examples = (kind: 'valid' | 'invalid'): string[] =>
  readdirSync(join(root, 'examples', kind))
    .filter((f) => f.endsWith('.json'))
    .sort();

const ajv = new Ajv2020.default({ strict: false, allErrors: true });
const validate = ajv.compile(readJson(join(root, 'context-pack.v1.json')) as object);

describe('context-pack v1 schema', () => {
  it('has valid and invalid examples', () => {
    expect(examples('valid').length).toBeGreaterThanOrEqual(3);
    expect(examples('invalid').length).toBeGreaterThan(0);
  });

  it.each(examples('valid'))('accepts valid/%s', (file) => {
    const ok = validate(readJson(join(root, 'examples', 'valid', file)));
    expect(ok, JSON.stringify(validate.errors)).toBe(true);
  });

  it.each(examples('invalid'))('rejects invalid/%s', (file) => {
    expect(validate(readJson(join(root, 'examples', 'invalid', file)))).toBe(false);
  });
});
