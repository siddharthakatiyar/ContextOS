import { blobOidAt, BlobReader, resolveCommit } from '../commit-view/git-objects.js';
import {
  indexCommitView,
  retrieveCommitCandidates,
  type CommitCandidate,
  type CommitViewTarget
} from '../commit-view/index.js';
import { INDEXER_VERSION } from '../daemon/background-indexer.js';
import { getPackageVersion } from '../../utils/version.js';
import { canonicalize, packetDigest, sha256Hex } from './canonical.js';
import { renderItem } from './render.js';
import { requestErrors } from './schema.js';
import { PACK_TOKENIZER, packTokenCounter } from './tokenizer.js';
import { PACKET_SCHEMA, PackError, type PackItem, type PackRequest, type Packet } from './types.js';

/** Version of the deterministic ranking profile and role tables. Any effective change bumps it. */
export const PACK_RANKER_VERSION = 1;
/** Candidates retrieved before selection; independent of the checkout's configuration. */
export const PACK_MAX_CANDIDATES = 40;
const SCORE_SCALE = 1e9;

export interface PackTarget extends CommitViewTarget {
  /** Canonical project identity recorded in the packet. */
  identity: string;
}

/** Role weighting tables (RFC 0004): data, not prompts. Multipliers on the retrieval score by path class. */
type PathClass = 'test' | 'doc' | 'config' | 'source';
const ROLE_WEIGHTS: Record<PackRequest['role'], Record<PathClass, number>> = {
  implement: { source: 1, test: 0.8, doc: 0.8, config: 0.9 },
  review: { source: 1, test: 1, doc: 0.9, config: 1 },
  debug: { source: 1, test: 0.9, doc: 0.7, config: 1 },
  test: { source: 1, test: 1.5, doc: 0.7, config: 0.8 },
  explore: { source: 1, test: 0.8, doc: 1.2, config: 1 }
};

function pathClass(file: string): PathClass {
  if (/(^|\/)(tests?|__tests__|spec)\//i.test(file) || /\.(test|spec)\.[^/]+$/i.test(file))
    return 'test';
  if (/\.(md|mdx|rst|txt)$/i.test(file) || /(^|\/)docs?\//i.test(file)) return 'doc';
  if (/\.(json|ya?ml|toml|ini)$/i.test(file)) return 'config';
  return 'source';
}

interface Located {
  candidate: CommitCandidate;
  startByte: number;
  endByte: number;
  fileSha256: string;
  text: string;
  score: number;
}

/** Byte range of lines [startLine, endLine] of `blob`. Prefers the variant whose hash is the chunk's. */
function locate(blob: Buffer, candidate: CommitCandidate): { start: number; end: number } | null {
  const starts = [0];
  for (let i = 0; i < blob.length; i++) if (blob[i] === 0x0a) starts.push(i + 1);
  const start = starts[candidate.startLine - 1];
  if (start === undefined || candidate.endLine > starts.length) return null;
  const withNewline = starts[candidate.endLine] ?? blob.length;
  const withoutNewline = starts[candidate.endLine] !== undefined ? withNewline - 1 : blob.length;
  const variants = [withoutNewline, withNewline].filter((end) => end > start);
  if (variants.length === 0) return null;
  const exact = variants.find(
    (end) => sha256Hex(blob.subarray(start, end)) === candidate.chunkHash
  );
  return { start, end: exact ?? variants[0] };
}

/**
 * Build a context packet for `request` from the commit-pinned view of `request.commit`
 * (RFC 0004, experimental). The view is indexed first when missing. No model is called, the
 * clock is not read, and nothing in the body depends on this machine.
 */
export async function buildPack(
  request: PackRequest,
  target: PackTarget,
  options: { signal?: AbortSignal } = {}
): Promise<Packet> {
  const problems = requestErrors(request);
  if (problems.length) throw new PackError('invalid_request', problems.join('; '));
  const count = packTokenCounter();
  if (!count)
    throw new PackError(
      'tokenizer_unavailable',
      'The exact tokenizer (gpt-tokenizer) could not be loaded; packs never use the heuristic estimate.'
    );
  let resolved: { commit: string };
  try {
    resolved = resolveCommit(target.root, request.commit);
  } catch (error) {
    throw new PackError('commit_not_found', (error as Error).message);
  }
  if (resolved.commit !== request.commit)
    throw new PackError('commit_not_found', 'The commit must be given as a full object id.');
  const commit = request.commit;

  await indexCommitView(target, commit, { signal: options.signal });
  const { info, candidates } = await retrieveCommitCandidates(target, commit, request.query, {
    maxChunks: PACK_MAX_CANDIDATES,
    signal: options.signal
  });

  const weights = ROLE_WEIGHTS[request.role];
  const reader = new BlobReader(target.root);
  const located: Located[] = [];
  try {
    const files = new Map<string, { bytes: Buffer; sha: string }>();
    for (const candidate of candidates) {
      let file = files.get(candidate.blobOid);
      if (!file) {
        // The index is trusted only as far as Git confirms it.
        if (blobOidAt(target.root, commit, candidate.path) !== candidate.blobOid)
          throw new PackError(
            'index_mismatch',
            `The index records a blob for ${candidate.path} that is not the commit's. Re-run: contextos commit index ${commit} --force`
          );
        const bytes = await reader.read(candidate.blobOid);
        file = { bytes, sha: sha256Hex(bytes) };
        files.set(candidate.blobOid, file);
      }
      const range = locate(file.bytes, candidate);
      if (!range) continue;
      located.push({
        candidate,
        startByte: range.start,
        endByte: range.end,
        fileSha256: file.sha,
        text: file.bytes.subarray(range.start, range.end).toString('utf8'),
        score: Math.round(candidate.score * weights[pathClass(candidate.path)] * SCORE_SCALE)
      });
    }
  } finally {
    reader.close();
  }

  // Ranking ties: (score desc, path asc, startByte asc, chunkHash asc).
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  located.sort(
    (a, b) =>
      b.score - a.score ||
      cmp(a.candidate.path, b.candidate.path) ||
      a.startByte - b.startByte ||
      cmp(a.candidate.chunkHash, b.candidate.chunkHash)
  );

  const budget = request.budget.tokens;
  const items: PackItem[] = [];
  let rendered = '';
  let partsTokens = 0;
  let omittedBudget = 0;
  let omittedDuplicate = 0;
  const fits = (part: string): { ok: boolean; text: string; parts: number } => {
    const parts = count(part);
    // Cheap rejection: token merges across a boundary save only a few tokens per item.
    if (partsTokens + parts - 64 > budget) return { ok: false, text: '', parts };
    const text = rendered + part;
    return { ok: count(text) <= budget, text, parts };
  };

  for (const entry of located) {
    const { candidate: c } = entry;
    const duplicate = items.some(
      (kept) =>
        kept.chunkHash === c.chunkHash ||
        (kept.path === c.path &&
          kept.range.startByte <= entry.startByte &&
          entry.endByte <= kept.range.endByte)
    );
    if (duplicate) {
      omittedDuplicate++;
      continue;
    }
    const base = {
      kind: 'chunk' as const,
      path: c.path,
      range: {
        startByte: entry.startByte,
        endByte: entry.endByte,
        startLine: c.startLine,
        endLine: c.endLine
      },
      blob: c.blobOid,
      fileSha256: entry.fileSha256,
      chunkHash: c.chunkHash,
      ...(c.symbol ? { symbol: c.symbol } : {}),
      reason: { rank: items.length + 1, score: entry.score, signals: c.signals }
    };
    const full = fits(
      renderItem({
        path: c.path,
        startLine: c.startLine,
        endLine: c.endLine,
        tier: 'full',
        text: entry.text
      })
    );
    if (full.ok) {
      items.push({
        ...base,
        tier: 'full',
        ...(request.include.content ? { content: entry.text } : {})
      });
      rendered = full.text;
      partsTokens += full.parts;
      continue;
    }
    // Over budget as a full range: a reference is cheaper and still verifiable.
    const ref = fits(
      renderItem({
        path: c.path,
        startLine: c.startLine,
        endLine: c.endLine,
        tier: 'ref',
        symbol: c.symbol
      })
    );
    if (ref.ok) {
      items.push({ ...base, tier: 'ref' });
      rendered = ref.text;
      partsTokens += ref.parts;
    } else omittedBudget++;
  }

  // Facts and links at a commit are deferred (RFC 0006): the packet carries none, whatever
  // include.facts / include.links say. See docs/CONTEXT_PACKS.md.
  const packet: Omit<Packet, 'digest'> = {
    schema: PACKET_SCHEMA,
    request,
    project: { identity: target.identity, commit },
    engine: {
      contextos: getPackageVersion(),
      ranker: PACK_RANKER_VERSION,
      chunker: INDEXER_VERSION,
      tokenizer: PACK_TOKENIZER
    },
    index: { mode: 'commit', commit, indexer: String(info.indexerVersion) },
    budget: { tokens: budget, used: count(rendered) },
    items,
    knowledge: { facts: [], links: [] },
    omitted: {
      candidates: items.length + omittedBudget + omittedDuplicate,
      byReason: { budget: omittedBudget, duplicate: omittedDuplicate }
    }
  };
  return { ...packet, digest: packetDigest(packet) };
}

/** Canonical serialisation of a packet: the bytes `contextos pack` prints and `pack verify` expects. */
export function serializePacket(packet: Packet): string {
  return canonicalize(packet) + '\n';
}
