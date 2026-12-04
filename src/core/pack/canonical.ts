import crypto from 'node:crypto';

/**
 * Canonical JSON for context packs (RFC 0004): sorted keys, no insignificant whitespace,
 * `undefined` properties dropped. Values JSON cannot represent (`undefined` array entries,
 * NaN, Infinity, bigint, functions, symbols) throw instead of serialising to something else.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new Error('Non-finite number is not valid JSON.');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value
          .map((entry) => {
            if (entry === undefined) throw new Error('undefined is not valid in a JSON array.');
            return canonicalize(entry);
          })
          .join(',')}]`;
      }
      const object = value as Record<string, unknown>;
      return `{${Object.keys(object)
        .filter((key) => object[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalize(object[key])}`)
        .join(',')}}`;
    }
    default:
      throw new Error(`${typeof value} is not valid JSON.`);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** `sha256:<hex>` of the canonical JSON of the packet without its `digest` field. */
export function packetDigest(packet: Record<string, unknown>): string {
  const rest = { ...packet };
  delete rest.digest;
  return `sha256:${sha256Hex(canonicalize(rest))}`;
}
