import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  buildPack,
  canonicalize,
  packetDigest,
  PackError,
  serializePacket,
  verifyPacket,
  verifyPacketText,
  type Packet
} from '../../src/core/pack/index.js';
import { indexCommitView } from '../../src/core/commit-view/index.js';
import { makeFixture, type Fixture } from './helpers.js';

const schema = JSON.parse(fs.readFileSync(path.resolve('contracts/context-pack.v1.json'), 'utf8'));
const validateSchema = new Ajv2020.default({ strict: false, allErrors: true }).compile(schema);

let f: Fixture;
beforeEach(() => {
  f = makeFixture();
});
afterEach(() => f.cleanup());

const pack = async (over = {}) => buildPack(f.request(over), f.target);
/** Re-sign a tampered packet so only the deeper checks can catch it. */
const resign = (packet: Packet): string => {
  const body = { ...packet } as Record<string, unknown>;
  body.digest = packetDigest(body);
  return canonicalize(body) + '\n';
};
const clone = (packet: Packet): Packet => JSON.parse(JSON.stringify(packet));

describe('context packs: output', () => {
  it('returns a packet valid against the schema, built from the pinned commit', async () => {
    const packet = await pack();
    expect(validateSchema(packet), JSON.stringify(validateSchema.errors)).toBe(true);
    expect(validateSchema(f.request()), JSON.stringify(validateSchema.errors)).toBe(true);
    expect(packet.project).toEqual({ identity: f.target.identity, commit: f.commit });
    expect(packet.index).toMatchObject({ mode: 'commit', commit: f.commit });
    expect(packet.items.length).toBeGreaterThan(1);
    const first = packet.items[0];
    expect(first.path).toBe('src/auth/refresh.ts');
    expect(first.blob).toBe(f.git('rev-parse', `${f.commit}:${first.path}`));
    expect(first.content).toBe(
      fs
        .readFileSync(path.join(f.repo, first.path))
        .subarray(first.range.startByte, first.range.endByte)
        .toString('utf8')
    );
    packet.items.forEach((item, i) => expect(item.reason?.rank).toBe(i + 1));
  });

  it('is byte-identical for the same request: repeated, after a rebuild, after the clock moves', async () => {
    const a = serializePacket(await pack());
    const b = serializePacket(await pack());
    expect(b).toBe(a);

    await indexCommitView(f.target, f.commit, { force: true });
    expect(serializePacket(await pack())).toBe(a);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2041-01-01T00:00:00Z'));
      expect(serializePacket(await pack())).toBe(a);
    } finally {
      vi.useRealTimers();
    }
    // Canonical: no whitespace, sorted keys, one trailing newline, nothing time-like or local.
    expect(a.endsWith('}\n')).toBe(true);
    expect(a).not.toMatch(/\n./);
    expect(a).not.toContain(f.dir);
  });

  it('is independent of the index location: a second home gives the same bytes', async () => {
    const a = serializePacket(await pack());
    const other = fs.mkdtempSync(path.join(f.dir, 'home2-'));
    const b = serializePacket(
      await buildPack(f.request(), { ...f.target, home: other, projectId: 'another-id' })
    );
    expect(b).toBe(a);
  });

  it('reads the commit, not the working tree or the branch head', async () => {
    const before = serializePacket(await pack());
    fs.writeFileSync(path.join(f.repo, 'src/auth/refresh.ts'), 'export const changed = 1;\n');
    f.git('add', '-A');
    f.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'later');
    fs.writeFileSync(path.join(f.repo, 'src/auth/refresh.ts'), 'dirty\n');
    expect(serializePacket(await pack())).toBe(before);
  });

  it('indexes the commit first when it is missing', async () => {
    const packet = await pack();
    expect(packet.items.length).toBeGreaterThan(0);
    expect(
      fs.existsSync(
        path.join(f.home, 'projects', f.target.projectId, 'commits', f.commit, 'index.db')
      )
    ).toBe(true);
  });

  it('returns no facts or links: knowledge at a commit is deferred', async () => {
    const packet = await pack({ include: { facts: true, links: true, content: true } });
    expect(packet.knowledge).toEqual({ facts: [], links: [] });
    expect(packet.omitted.byReason.evidence).toBeUndefined();
  });

  it('a reference-only packet is the same selection with the same budget.used', async () => {
    const full = await pack();
    const refs = await pack({ include: { facts: true, links: true, content: false } });
    expect(validateSchema(refs)).toBe(true);
    expect(refs.budget.used).toBe(full.budget.used);
    const strip = (items: Packet['items']) => items.map(({ content: _c, ...rest }) => rest);
    expect(strip(refs.items)).toEqual(strip(full.items));
    expect(refs.items.some((i) => i.content !== undefined)).toBe(false);
    expect(refs.digest).not.toBe(full.digest);
    expect((await verifyPacket(refs, { repo: f.repo })).ok).toBe(true);
  });

  it('rejects an invalid request or a commit that is not full or not present', async () => {
    await expect(pack({ commit: f.commit.slice(0, 10) })).rejects.toMatchObject({
      code: 'invalid_request'
    });
    await expect(pack({ budget: { tokens: 10 } })).rejects.toMatchObject({
      code: 'invalid_request'
    });
    await expect(pack({ role: 'chef' })).rejects.toBeInstanceOf(PackError);
    await expect(pack({ commit: 'a'.repeat(40) })).rejects.toMatchObject({
      code: 'commit_not_found'
    });
  });
});

describe('context packs: budget', () => {
  beforeEach(() => {
    // One large function that matches the query, to force reference and omission decisions.
    const body = Array.from(
      { length: 220 },
      (_, i) => `  total += lookup('rotation-${i}', rotateRefreshToken);`
    ).join('\n');
    fs.writeFileSync(
      path.join(f.repo, 'src/auth/bulk.ts'),
      `export function bulkRotateRefreshTokens(lookup: Function) {\n  let total = 0;\n${body}\n  return total;\n}\n`
    );
    f.git('add', '-A');
    f.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'bulk');
    f.commit = f.git('rev-parse', 'HEAD');
  });

  it.each([256, 400, 1000, 4000])(
    'never exceeds a %i-token budget, and verify recounts it',
    async (tokens) => {
      const request = f.request({ commit: f.commit, budget: { tokens } });
      const packet = await buildPack(request, f.target);
      expect(packet.budget).toEqual({ tokens, used: packet.budget.used });
      expect(packet.budget.used).toBeLessThanOrEqual(tokens);
      expect(packet.omitted.candidates).toBe(
        packet.items.length + packet.omitted.byReason.budget + packet.omitted.byReason.duplicate
      );
      expect(validateSchema(packet)).toBe(true);
      expect((await verifyPacket(packet, { repo: f.repo })).ok).toBe(true);
    }
  );

  it('degrades to references and reports what the budget left out', async () => {
    const small = await buildPack(
      f.request({ commit: f.commit, budget: { tokens: 256 } }),
      f.target
    );
    const large = await buildPack(
      f.request({ commit: f.commit, budget: { tokens: 8000 } }),
      f.target
    );
    expect(small.items.some((i) => i.tier === 'ref') || small.omitted.byReason.budget > 0).toBe(
      true
    );
    expect(small.items.filter((i) => i.tier === 'full').length).toBeLessThan(
      large.items.filter((i) => i.tier === 'full').length
    );
    for (const ref of small.items.filter((i) => i.tier === 'ref'))
      expect(ref.content).toBeUndefined();
    expect(small.budget.used).toBeLessThan(large.budget.used);
  });
});

describe('context packs: offline verification', () => {
  it('accepts an untouched packet, reading only Git objects of the repo', async () => {
    const text = serializePacket(await pack());
    const report = await verifyPacketText(text, { repo: f.repo });
    expect(report).toMatchObject({ ok: true, commit: f.commit, failures: [] });
    expect(report.checked.items).toBeGreaterThan(0);
    // A bare clone with no working tree and no ContextOS state is enough.
    const bare = path.join(f.dir, 'bare.git');
    f.git('clone', '-q', '--bare', f.repo, bare);
    expect((await verifyPacketText(text, { repo: bare })).ok).toBe(true);
  });

  const cases: [string, (p: Packet) => void, string, boolean][] = [
    [
      'a flipped content byte',
      (p) => (p.items[0].content = p.items[0].content!.replace(/e/, 'E')),
      'content',
      true
    ],
    ['a changed blob id', (p) => (p.items[0].blob = '0'.repeat(40)), 'blob', true],
    ['a changed file hash', (p) => (p.items[0].fileSha256 = 'f'.repeat(64)), 'fileSha256', true],
    ['a range that ends mid-line', (p) => (p.items[0].range.endByte -= 2), 'range', true],
    ['a range that starts mid-line', (p) => (p.items[0].range.startByte += 2), 'range', true],
    ['a range extended over the newline', (p) => (p.items[0].range.endByte += 1), 'content', true],
    ['a range past the blob', (p) => (p.items[0].range.endByte = 1_000_000), 'range', true],
    ['a changed path', (p) => (p.items[0].path = 'src/auth/session.ts'), 'blob', true],
    ['a missing path', (p) => (p.items[0].path = 'src/nope.ts'), 'path', true],
    ['a changed budget.used', (p) => (p.budget.used += 1), 'budget', true],
    [
      'a budget below what is used',
      (p) => {
        p.budget.tokens = 256;
        p.request.budget.tokens = 256;
        p.budget.used = 100000;
      },
      'budget',
      true
    ],
    ['a dropped item', (p) => p.items.pop(), 'omitted', true],
    ['an item moved out of rank order', (p) => p.items.reverse(), 'rank', true],
    [
      'an injected fact',
      (p) =>
        p.knowledge.facts.push({
          id: 'x',
          content: 'injected',
          scope: 'project',
          evidence: [
            {
              path: p.items[0].path,
              blob: p.items[0].blob,
              fileSha256: p.items[0].fileSha256,
              chunkHash: p.items[0].chunkHash
            }
          ]
        }),
      'evidence_unverifiable',
      true
    ],
    ['a different commit', (p) => (p.project.commit = 'b'.repeat(40)), 'commit', true]
  ];
  it.each(cases)('detects %s (even when the digest is re-signed)', async (_name, mutate, code) => {
    const packet = clone(await pack());
    mutate(packet);
    const report = await verifyPacketText(resign(packet), { repo: f.repo });
    expect(report.ok).toBe(false);
    expect(report.failures.map((x) => x.code)).toContain(code);
  });

  it('detects a ref item with a wrong hash or an out-of-bounds range', async () => {
    const packet = clone(await pack({ include: { facts: true, links: true, content: false } }));
    packet.items.forEach((i) => ((i as { tier: string }).tier = 'ref'));
    // Refs verified for bounds and hashes only: a clean ref packet may differ in budget.used,
    // so fix it up through a recount from the honest verifier before tampering.
    const honest = await verifyPacket(JSON.parse(resign(packet)), { repo: f.repo });
    const used = /Recomputed (\d+)/.exec(
      honest.failures.find((x) => x.code === 'budget')?.message ?? ''
    );
    if (used) packet.budget.used = Number(used[1]);
    expect((await verifyPacketText(resign(packet), { repo: f.repo })).ok).toBe(true);
    packet.items[0].fileSha256 = 'e'.repeat(64);
    expect((await verifyPacketText(resign(packet), { repo: f.repo })).ok).toBe(false);
    packet.items[0].fileSha256 = (await pack()).items[0].fileSha256;
    packet.items[0].range.endByte = 9_999_999;
    expect((await verifyPacketText(resign(packet), { repo: f.repo })).ok).toBe(false);
  });

  it('detects tampering that forgot to re-sign, and bytes that are not canonical', async () => {
    const packet = clone(await pack());
    const stale = { ...packet, budget: { ...packet.budget, used: packet.budget.used + 1 } };
    expect(
      (await verifyPacketText(canonicalize(stale), { repo: f.repo })).failures.map((x) => x.code)
    ).toContain('digest');
    const pretty = JSON.stringify(packet, null, 2);
    expect(
      (await verifyPacketText(pretty, { repo: f.repo })).failures.map((x) => x.code)
    ).toContain('not_canonical');
  });

  it('fails closed on garbage, unknown fields, a missing commit and an unsupported index mode', async () => {
    const packet = clone(await pack());
    expect((await verifyPacketText('not json', { repo: f.repo })).ok).toBe(false);
    expect((await verifyPacketText('{}', { repo: f.repo })).ok).toBe(false);
    const extra = { ...packet, extra: 1 };
    expect((await verifyPacket(extra, { repo: f.repo })).failures[0].code).toBe('schema');
    const view = { ...packet, index: { mode: 'view', viewId: 'v', generation: 1 } };
    expect((await verifyPacket(view, { repo: f.repo })).ok).toBe(false);
    const elsewhere = path.join(f.dir, 'empty');
    fs.mkdirSync(elsewhere);
    f.git('-C', elsewhere, 'init', '-q');
    const missing = await verifyPacketText(serializePacket(packet as Packet), { repo: elsewhere });
    expect(missing.ok).toBe(false);
    expect(missing.failures.map((x) => x.code)).toContain('commit');
    expect(
      (await verifyPacketText(serializePacket(packet), { repo: path.join(f.dir, 'nope') })).ok
    ).toBe(false);
  });
});
