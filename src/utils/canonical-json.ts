/**
 * Deterministic JSON: object keys are sorted (by UTF-16 code unit order) at every depth,
 * `undefined` properties are dropped like `JSON.stringify` does, and array order is preserved.
 * Used for MCP result bodies so equal data always serializes to equal bytes.
 */
export function canonicalize<T>(value: T): T {
  return sortKeys(value) as T;
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const toJSON = (value as { toJSON?: () => unknown }).toJSON;
  if (typeof toJSON === 'function') return sortKeys(toJSON.call(value));
  if (Array.isArray(value)) return value.map(sortKeys);
  const object = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(object).sort()) {
    if (object[key] !== undefined) sorted[key] = sortKeys(object[key]);
  }
  return sorted;
}

export function canonicalStringify(value: unknown, space?: number): string {
  return JSON.stringify(sortKeys(value), null, space);
}
