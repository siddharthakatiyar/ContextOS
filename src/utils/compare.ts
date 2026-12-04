/** Locale-independent ordering on UTF-16 code units; use for every deterministic tie-break. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
