import fs from 'node:fs';
import { BlobReader, listBlobs, resolveCommit } from '../commit-view/git-objects.js';
import { canonicalize, packetDigest, sha256Hex } from './canonical.js';
import { renderFact, renderItem, renderLink } from './render.js';
import { packetErrors } from './schema.js';
import { PACK_TOKENIZER, packTokenCounter } from './tokenizer.js';
import type { PackEvidence, Packet } from './types.js';

/**
 * Offline packet validation (RFC 0004): re-checks every claim in a packet against the Git
 * objects of a checkout, with no daemon, index or ContextOS state. It fails closed: anything it
 * cannot confirm is a failure, and a packet verifies only when `failures` is empty.
 */
export interface PackFailure {
  code: string;
  /** JSON-path-like location, for example `items[2].fileSha256`. */
  at: string;
  message: string;
}

export interface PackVerifyReport {
  ok: boolean;
  commit?: string;
  checked: { items: number; evidence: number };
  failures: PackFailure[];
}

export interface PackVerifyOptions {
  /** A Git checkout (or bare repository) that contains the packet's commit. */
  repo: string;
}

/**
 * Verify a packet given as the raw bytes that were produced or transported. Besides the checks
 * on the parsed document, the bytes must be exactly the canonical serialisation (one trailing
 * newline allowed), so a re-formatted or re-ordered packet is rejected.
 */
export async function verifyPacketText(
  text: string,
  options: PackVerifyOptions
): Promise<PackVerifyReport> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return fail('invalid_json', '$', `Not valid JSON: ${(error as Error).message}`);
  }
  const report = await verifyPacket(parsed, options);
  try {
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (canonicalize(parsed) !== body)
      report.failures.push({
        code: 'not_canonical',
        at: '$',
        message: 'The packet bytes are not its canonical JSON serialisation.'
      });
  } catch {
    /* A document canonicalize rejects was already reported by verifyPacket. */
  }
  report.ok = report.failures.length === 0;
  return report;
}

export function verifyPacketFile(
  file: string,
  options: PackVerifyOptions
): Promise<PackVerifyReport> {
  return verifyPacketText(fs.readFileSync(file, 'utf8'), options);
}

function fail(code: string, at: string, message: string): PackVerifyReport {
  return { ok: false, checked: { items: 0, evidence: 0 }, failures: [{ code, at, message }] };
}

const lineAt = (blob: Buffer, byte: number): number => {
  let line = 1;
  for (let i = 0; i < byte; i++) if (blob[i] === 0x0a) line++;
  return line;
};

export async function verifyPacket(
  value: unknown,
  options: PackVerifyOptions
): Promise<PackVerifyReport> {
  const problems = packetErrors(value);
  if (problems.length)
    return {
      ok: false,
      checked: { items: 0, evidence: 0 },
      failures: problems.map((message) => ({ code: 'schema', at: '$', message }))
    };
  const packet = value as Packet;
  const failures: PackFailure[] = [];
  const bad = (code: string, at: string, message: string) => failures.push({ code, at, message });
  const checked = { items: 0, evidence: 0 };
  const commit = packet.project.commit;

  // 1. Digest and internal consistency.
  if (packetDigest(packet as unknown as Record<string, unknown>) !== packet.digest)
    bad('digest', 'digest', 'The digest does not match the packet body.');
  if (packet.request.commit !== commit)
    bad('commit', 'request.commit', 'Differs from project.commit.');
  if (packet.index.commit !== commit) bad('commit', 'index.commit', 'Differs from project.commit.');
  if (packet.budget.tokens !== packet.request.budget.tokens)
    bad('budget', 'budget.tokens', 'Differs from request.budget.tokens.');
  const { budget: omittedBudget, duplicate } = packet.omitted.byReason;
  const omittedEvidence = packet.omitted.byReason.evidence ?? 0;
  if (
    packet.omitted.candidates !==
    packet.items.length + omittedBudget + duplicate + omittedEvidence
  )
    bad(
      'omitted',
      'omitted.candidates',
      'Does not equal items + omitted budget + omitted duplicate + omitted evidence.'
    );
  if (omittedEvidence && !packet.request.include.facts && !packet.request.include.links)
    bad(
      'omitted',
      'omitted.byReason.evidence',
      'Omitted evidence although neither facts nor links are included.'
    );
  if (!packet.request.include.content && packet.items.some((i) => i.content !== undefined))
    bad('content', 'items', 'A reference-only request must not carry content.');
  if (!packet.request.include.facts && packet.knowledge.facts.length)
    bad('knowledge', 'knowledge.facts', 'Facts present although include.facts is false.');
  if (!packet.request.include.links && packet.knowledge.links.length)
    bad('knowledge', 'knowledge.links', 'Links present although include.links is false.');
  if (packet.engine.tokenizer !== PACK_TOKENIZER)
    bad('tokenizer', 'engine.tokenizer', `This verifier counts with ${PACK_TOKENIZER}.`);

  // 2. The commit and its tree, read from Git objects only.
  let tree: Map<string, string>;
  try {
    if (resolveCommit(options.repo, commit).commit !== commit) throw new Error('mismatch');
    tree = new Map(listBlobs(options.repo, commit).map((blob) => [blob.path, blob.blobOid]));
  } catch {
    bad('commit', 'project.commit', `Commit ${commit} is not in ${options.repo}.`);
    return { ok: false, commit, checked, failures };
  }

  const reader = new BlobReader(options.repo);
  const cache = new Map<string, Buffer>();
  const blobBytes = async (oid: string): Promise<Buffer> => {
    let bytes = cache.get(oid);
    if (!bytes) {
      bytes = await reader.read(oid);
      cache.set(oid, bytes);
    }
    return bytes;
  };
  const rendered: string[] = [];
  const seenHash = new Set<string>();
  const seenRange = new Set<string>();
  try {
    // 3. Items.
    for (const [i, item] of packet.items.entries()) {
      const at = `items[${i}]`;
      checked.items++;
      const rangeKey = `${item.path}\0${item.range.startByte}\0${item.range.endByte}`;
      if (seenHash.has(item.chunkHash) || seenRange.has(rangeKey))
        bad('duplicate', at, 'Duplicates an earlier item (same chunkHash or same path and range).');
      seenHash.add(item.chunkHash);
      seenRange.add(rangeKey);
      if (item.reason && item.reason.rank !== i + 1)
        bad('rank', `${at}.reason.rank`, `Expected rank ${i + 1}.`);
      const actual = tree.get(item.path);
      if (actual === undefined) {
        bad('path', `${at}.path`, `${item.path} is not a regular file at the commit.`);
        continue;
      }
      if (actual !== item.blob)
        bad(
          'blob',
          `${at}.blob`,
          `${item.path} is blob ${actual} at the commit, not ${item.blob}.`
        );
      let bytes: Buffer;
      try {
        bytes = await blobBytes(actual);
      } catch (error) {
        bad('blob', `${at}.blob`, (error as Error).message);
        continue;
      }
      if (sha256Hex(bytes) !== item.fileSha256)
        bad('fileSha256', `${at}.fileSha256`, 'The blob content does not hash to fileSha256.');
      const { startByte, endByte, startLine, endLine } = item.range;
      if (endByte <= startByte || endByte > bytes.length) {
        bad(
          'range',
          `${at}.range`,
          `Bytes [${startByte}, ${endByte}) are outside the ${bytes.length}-byte blob.`
        );
        continue;
      }
      // The chunker counts the empty line after a final newline, so a range that ends right
      // after a newline may name the following line as its last.
      const last = lineAt(bytes, endByte - 1);
      const lastOk = endLine === last || (bytes[endByte - 1] === 0x0a && endLine === last + 1);
      const onLines =
        (startByte === 0 || bytes[startByte - 1] === 0x0a) &&
        (endByte === bytes.length || bytes[endByte - 1] === 0x0a || bytes[endByte] === 0x0a);
      if (!onLines)
        bad('range', `${at}.range`, 'The range does not start and end on line boundaries.');
      if (lineAt(bytes, startByte) !== startLine || !lastOk)
        bad('range', `${at}.range`, 'The line numbers do not match the byte range.');
      const slice = bytes.subarray(startByte, endByte);
      const text = slice.toString('utf8');
      // The chunk hash covers the range's bytes, with or without the line's newline.
      const trimmed = bytes[endByte - 1] === 0x0a ? slice.subarray(0, -1) : slice;
      const extended = bytes[endByte] === 0x0a ? bytes.subarray(startByte, endByte + 1) : slice;
      if (![slice, trimmed, extended].some((part) => sha256Hex(part) === item.chunkHash))
        bad('chunkHash', `${at}.chunkHash`, 'The bytes of the range do not hash to chunkHash.');
      if (packet.request.include.content && item.tier === 'full' && item.content === undefined)
        bad(
          'content',
          `${at}.content`,
          'A full item must carry content when include.content is true.'
        );
      if (item.tier === 'full' && item.content !== undefined && item.content !== text)
        bad('content', `${at}.content`, 'content is not the blob bytes of the range.');
      rendered.push(
        renderItem({
          path: item.path,
          startLine,
          endLine,
          tier: item.tier,
          symbol: item.symbol,
          text
        })
      );
    }

    // 4. Knowledge evidence. Blob and file hash are checked here; whether a blob contains a
    // chunk with `chunkHash` needs the chunker, so evidence is refused rather than assumed.
    const checkEvidence = async (entries: PackEvidence[], at: string) => {
      for (const [j, ev] of entries.entries()) {
        checked.evidence++;
        const where = `${at}.evidence[${j}]`;
        const oid = tree.get(ev.path);
        if (oid !== ev.blob) {
          bad('evidence', where, `${ev.path} is not blob ${ev.blob} at the commit.`);
          continue;
        }
        if (sha256Hex(await blobBytes(oid)) !== ev.fileSha256)
          bad('evidence', where, 'The blob content does not hash to fileSha256.');
        bad(
          'evidence_unverifiable',
          where,
          'Chunk containment of chunkHash cannot be verified offline yet.'
        );
      }
    };
    for (const [i, fact] of packet.knowledge.facts.entries()) {
      await checkEvidence(fact.evidence, `knowledge.facts[${i}]`);
      rendered.push(renderFact(fact.content));
    }
    for (const [i, link] of packet.knowledge.links.entries()) {
      await checkEvidence(link.evidence, `knowledge.links[${i}]`);
      rendered.push(renderLink(link));
    }
  } finally {
    reader.close();
  }

  // 5. Budget, from the blobs, with the same render and tokenizer as `pack`.
  const count = packTokenCounter();
  if (!count)
    bad('tokenizer', 'budget.used', 'The exact tokenizer (gpt-tokenizer) is unavailable.');
  else {
    const used = count(rendered.join(''));
    if (used !== packet.budget.used)
      bad(
        'budget',
        'budget.used',
        `Recomputed ${used} tokens, the packet says ${packet.budget.used}.`
      );
    if (used > packet.budget.tokens)
      bad(
        'budget',
        'budget.used',
        `${used} tokens exceed the ${packet.budget.tokens}-token budget.`
      );
  }
  return { ok: failures.length === 0, commit, checked, failures };
}
