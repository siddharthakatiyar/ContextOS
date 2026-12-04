import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { expect, it } from 'vitest';

it('ships exactly the grammar WASMs recorded in the manifest with matching SHA-256 hashes', () => {
  const dir = new URL('../../grammars/', import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', dir), 'utf8')) as {
    language: string;
    sha256: string;
  }[];
  const shipped = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.wasm'))
    .sort();
  const recorded = manifest.map(({ language }) => `tree-sitter-${language}.wasm`).sort();
  expect(recorded).toHaveLength(12);
  expect(shipped).toEqual(recorded);
  for (const { language, sha256 } of manifest) {
    const filename = `tree-sitter-${language}.wasm`;
    const bytes = fs.readFileSync(new URL(filename, dir));
    expect(createHash('sha256').update(bytes).digest('hex'), filename).toBe(sha256);
  }
});
