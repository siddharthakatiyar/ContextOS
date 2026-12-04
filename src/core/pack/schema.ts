import { PACKET_SCHEMA, REQUEST_SCHEMA, ROLES, type PackRequest, type Packet } from './types.js';

/**
 * Strict structural validation of the two pack documents, hand-written so `pack verify` has no
 * runtime dependency on a schema library. It mirrors `contracts/context-pack.v1.json`; the
 * contract tests run both against the same examples and real output. It is closed: unknown
 * properties are errors.
 */
type Obj = Record<string, unknown>;

const HEX_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SHA256 = /^[0-9a-f]{64}$/;
// Same pattern as the schema's file_path, plus single `..` and `.` segments.
// eslint-disable-next-line no-control-regex
const FILE_PATH = /^(?!\/)(?!\.\.\/)(?!.*\/\.\.\/)(?!.*\/\.\.$)(?!.*\\)(?!.*\/\/)[^\u0000]+$/;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isStr = (v: unknown, min = 0, max = Infinity): v is string =>
  typeof v === 'string' && v.length >= min && v.length <= max;

class Errors {
  readonly list: string[] = [];
  add(where: string, message: string): void {
    this.list.push(`${where}: ${message}`);
  }
  /** Closed object: all `required` present, nothing outside required + optional. */
  closed(v: unknown, where: string, required: string[], optional: string[] = []): v is Obj {
    if (!isObj(v)) {
      this.add(where, 'must be an object');
      return false;
    }
    for (const key of required) if (!(key in v)) this.add(where, `missing "${key}"`);
    for (const key of Object.keys(v))
      if (!required.includes(key) && !optional.includes(key)) this.add(where, `unknown "${key}"`);
    return true;
  }
}

function filePath(e: Errors, v: unknown, where: string): void {
  if (!isStr(v, 1, 1024) || !FILE_PATH.test(v) || v === '..' || v === '.')
    e.add(where, 'must be a repository-relative path');
}
function hex(e: Errors, v: unknown, pattern: RegExp, where: string): void {
  if (typeof v !== 'string' || !pattern.test(v)) e.add(where, 'invalid hex id');
}

function request(e: Errors, v: unknown, where: string): void {
  if (!e.closed(v, where, ['schema', 'project', 'commit', 'query', 'role', 'budget', 'include']))
    return;
  if (v.schema !== REQUEST_SCHEMA) e.add(`${where}.schema`, `must be ${REQUEST_SCHEMA}`);
  if (!isStr(v.project, 1, 512)) e.add(`${where}.project`, 'must be a string of 1-512 chars');
  hex(e, v.commit, HEX_ID, `${where}.commit`);
  if (!isStr(v.query, 1, 20000)) e.add(`${where}.query`, 'must be a string of 1-20000 chars');
  if (!(ROLES as readonly unknown[]).includes(v.role)) e.add(`${where}.role`, 'unknown role');
  if (e.closed(v.budget, `${where}.budget`, ['tokens']) && !isInt(v.budget.tokens, 256, 32000))
    e.add(`${where}.budget.tokens`, 'must be an integer 256-32000');
  if (e.closed(v.include, `${where}.include`, ['facts', 'links', 'content']))
    for (const key of ['facts', 'links', 'content'])
      if (typeof v.include[key] !== 'boolean') e.add(`${where}.include.${key}`, 'must be boolean');
}

function evidence(e: Errors, v: unknown, where: string): void {
  if (!Array.isArray(v) || v.length < 1) return e.add(where, 'must be a non-empty array');
  v.forEach((entry, i) => {
    const at = `${where}[${i}]`;
    if (!e.closed(entry, at, ['path', 'blob', 'fileSha256', 'chunkHash'])) return;
    filePath(e, entry.path, `${at}.path`);
    hex(e, entry.blob, HEX_ID, `${at}.blob`);
    hex(e, entry.fileSha256, SHA256, `${at}.fileSha256`);
    hex(e, entry.chunkHash, SHA256, `${at}.chunkHash`);
  });
}

function item(e: Errors, v: unknown, where: string): void {
  if (
    !e.closed(
      v,
      where,
      ['kind', 'path', 'range', 'blob', 'fileSha256', 'chunkHash', 'tier'],
      ['symbol', 'reason', 'content']
    )
  )
    return;
  if (v.kind !== 'chunk') e.add(`${where}.kind`, 'must be "chunk"');
  filePath(e, v.path, `${where}.path`);
  hex(e, v.blob, HEX_ID, `${where}.blob`);
  hex(e, v.fileSha256, SHA256, `${where}.fileSha256`);
  hex(e, v.chunkHash, SHA256, `${where}.chunkHash`);
  if (v.symbol !== undefined && !isStr(v.symbol, 1, 512))
    e.add(`${where}.symbol`, 'must be a string of 1-512 chars');
  if (v.tier !== 'full' && v.tier !== 'ref') e.add(`${where}.tier`, 'must be "full" or "ref"');
  if (e.closed(v.range, `${where}.range`, ['startByte', 'endByte', 'startLine', 'endLine'])) {
    const r = v.range;
    if (!isInt(r.startByte, 0)) e.add(`${where}.range.startByte`, 'must be an integer >= 0');
    if (!isInt(r.endByte, 1)) e.add(`${where}.range.endByte`, 'must be an integer >= 1');
    if (!isInt(r.startLine, 1)) e.add(`${where}.range.startLine`, 'must be an integer >= 1');
    if (!isInt(r.endLine, 1)) e.add(`${where}.range.endLine`, 'must be an integer >= 1');
  }
  if (v.reason !== undefined) {
    const at = `${where}.reason`;
    if (e.closed(v.reason, at, ['rank', 'score', 'signals'])) {
      if (!isInt(v.reason.rank, 1)) e.add(`${at}.rank`, 'must be an integer >= 1');
      if (typeof v.reason.score !== 'number' || !Number.isInteger(v.reason.score))
        e.add(`${at}.score`, 'must be an integer');
      if (!Array.isArray(v.reason.signals) || !v.reason.signals.every((s) => isStr(s, 1, 256)))
        e.add(`${at}.signals`, 'must be an array of 1-256 char strings');
    }
  }
  if (v.tier === 'full' && v.reason === undefined) e.add(where, 'a full item needs "reason"');
  if (v.tier === 'ref' && v.content !== undefined) e.add(where, 'a ref item has no "content"');
  if (v.content !== undefined && typeof v.content !== 'string')
    e.add(`${where}.content`, 'must be a string');
}

function knowledge(e: Errors, v: unknown, where: string): void {
  if (!e.closed(v, where, ['facts', 'links'])) return;
  if (!Array.isArray(v.facts)) e.add(`${where}.facts`, 'must be an array');
  else
    v.facts.forEach((f, i) => {
      const at = `${where}.facts[${i}]`;
      if (!e.closed(f, at, ['id', 'content', 'scope', 'evidence'])) return;
      if (!isStr(f.id, 1, 128)) e.add(`${at}.id`, 'must be a string of 1-128 chars');
      if (!isStr(f.content, 1)) e.add(`${at}.content`, 'must be a non-empty string');
      if (f.scope !== 'project' && f.scope !== 'group')
        e.add(`${at}.scope`, 'must be "project" or "group"');
      evidence(e, f.evidence, `${at}.evidence`);
    });
  if (!Array.isArray(v.links)) e.add(`${where}.links`, 'must be an array');
  else
    v.links.forEach((l, i) => {
      const at = `${where}.links[${i}]`;
      if (!e.closed(l, at, ['id', 'source', 'target', 'type', 'evidence'])) return;
      if (!isStr(l.id, 1, 128)) e.add(`${at}.id`, 'must be a string of 1-128 chars');
      if (!isStr(l.source, 1, 512)) e.add(`${at}.source`, 'must be a string of 1-512 chars');
      if (!isStr(l.target, 1, 512)) e.add(`${at}.target`, 'must be a string of 1-512 chars');
      if (typeof l.type !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(l.type))
        e.add(`${at}.type`, 'invalid link type');
      evidence(e, l.evidence, `${at}.evidence`);
    });
}

export function requestErrors(value: unknown): string[] {
  const e = new Errors();
  request(e, value, 'request');
  return e.list;
}

export function packetErrors(value: unknown): string[] {
  const e = new Errors();
  const where = 'packet';
  if (
    !e.closed(value, where, [
      'schema',
      'request',
      'project',
      'engine',
      'index',
      'budget',
      'items',
      'knowledge',
      'omitted',
      'digest'
    ])
  )
    return e.list;
  const v = value;
  if (v.schema !== PACKET_SCHEMA) e.add(`${where}.schema`, `must be ${PACKET_SCHEMA}`);
  request(e, v.request, `${where}.request`);
  if (e.closed(v.project, `${where}.project`, ['identity', 'commit'])) {
    if (!isStr(v.project.identity, 1, 512)) e.add(`${where}.project.identity`, 'invalid');
    hex(e, v.project.commit, HEX_ID, `${where}.project.commit`);
  }
  if (e.closed(v.engine, `${where}.engine`, ['contextos', 'ranker', 'chunker', 'tokenizer'])) {
    const g = v.engine;
    if (
      typeof g.contextos !== 'string' ||
      !/^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/.test(g.contextos)
    )
      e.add(`${where}.engine.contextos`, 'must be a version');
    if (!isInt(g.ranker, 1)) e.add(`${where}.engine.ranker`, 'must be an integer >= 1');
    if (!isInt(g.chunker, 1)) e.add(`${where}.engine.chunker`, 'must be an integer >= 1');
    if (typeof g.tokenizer !== 'string' || !/^gpt-tokenizer\/.+$/.test(g.tokenizer))
      e.add(`${where}.engine.tokenizer`, 'must be gpt-tokenizer/<encoding>');
  }
  // Only commit-pinned mode is produced and verified by this implementation.
  if (e.closed(v.index, `${where}.index`, ['mode', 'commit', 'indexer'])) {
    if (v.index.mode !== 'commit') e.add(`${where}.index.mode`, 'only "commit" is supported');
    hex(e, v.index.commit, HEX_ID, `${where}.index.commit`);
    if (!isStr(v.index.indexer, 1, 64)) e.add(`${where}.index.indexer`, 'invalid');
  }
  if (e.closed(v.budget, `${where}.budget`, ['tokens', 'used'])) {
    if (!isInt(v.budget.tokens, 256, 32000)) e.add(`${where}.budget.tokens`, 'out of range');
    if (!isInt(v.budget.used, 0)) e.add(`${where}.budget.used`, 'must be an integer >= 0');
  }
  if (!Array.isArray(v.items)) e.add(`${where}.items`, 'must be an array');
  else v.items.forEach((entry, i) => item(e, entry, `${where}.items[${i}]`));
  knowledge(e, v.knowledge, `${where}.knowledge`);
  if (e.closed(v.omitted, `${where}.omitted`, ['candidates', 'byReason'])) {
    if (!isInt(v.omitted.candidates, 0)) e.add(`${where}.omitted.candidates`, 'invalid');
    if (
      e.closed(
        v.omitted.byReason,
        `${where}.omitted.byReason`,
        ['budget', 'duplicate'],
        ['evidence']
      )
    ) {
      for (const key of ['budget', 'duplicate', 'evidence'])
        if (v.omitted.byReason[key] !== undefined && !isInt(v.omitted.byReason[key], 0))
          e.add(`${where}.omitted.byReason.${key}`, 'must be an integer >= 0');
    }
  }
  if (typeof v.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v.digest))
    e.add(`${where}.digest`, 'must be sha256:<hex>');
  return e.list;
}

export function isPackRequest(value: unknown): value is PackRequest {
  return requestErrors(value).length === 0;
}
export function isPacket(value: unknown): value is Packet {
  return packetErrors(value).length === 0;
}
