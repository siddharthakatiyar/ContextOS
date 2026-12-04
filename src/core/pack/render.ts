/**
 * `contextos.pack.render/v1`: the text `budget.used` is counted over (RFC 0004). One function,
 * shared by `pack` and `pack verify`, so both sides count the same bytes.
 */
export interface RenderItem {
  path: string;
  startLine: number;
  endLine: number;
  tier: 'full' | 'ref';
  symbol?: string;
  /** Blob bytes of the item's range, decoded as UTF-8. Used by `full` items only. */
  text?: string;
}

export function renderItem(item: RenderItem): string {
  const head = `${item.path}:${item.startLine}-${item.endLine}`;
  return item.tier === 'full' ? `${head}\n${item.text ?? ''}\n` : `${head} ${item.symbol ?? '-'}\n`;
}

export function renderFact(content: string): string {
  return `${content}\n`;
}

export function renderLink(link: { source: string; type: string; target: string }): string {
  return `${link.source} ${link.type} ${link.target}\n`;
}
