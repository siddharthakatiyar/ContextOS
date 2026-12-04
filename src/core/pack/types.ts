export const REQUEST_SCHEMA = 'contextos.pack.request/v1';
export const PACKET_SCHEMA = 'contextos.pack/v1';
export const ROLES = ['implement', 'review', 'debug', 'test', 'explore'] as const;
export type PackRole = (typeof ROLES)[number];

export interface PackRequest {
  schema: typeof REQUEST_SCHEMA;
  project: string;
  commit: string;
  query: string;
  role: PackRole;
  budget: { tokens: number };
  include: { facts: boolean; links: boolean; content: boolean };
}

export interface PackEvidence {
  path: string;
  blob: string;
  fileSha256: string;
  chunkHash: string;
}

export interface PackItem {
  kind: 'chunk';
  path: string;
  range: { startByte: number; endByte: number; startLine: number; endLine: number };
  blob: string;
  fileSha256: string;
  chunkHash: string;
  symbol?: string;
  tier: 'full' | 'ref';
  reason?: { rank: number; score: number; signals: string[] };
  content?: string;
}

export interface PackFact {
  id: string;
  content: string;
  scope: 'project' | 'group';
  evidence: PackEvidence[];
}

export interface PackLink {
  id: string;
  source: string;
  target: string;
  type: string;
  evidence: PackEvidence[];
}

export interface Packet {
  schema: typeof PACKET_SCHEMA;
  request: PackRequest;
  project: { identity: string; commit: string };
  engine: { contextos: string; ranker: number; chunker: number; tokenizer: string };
  index: { mode: 'commit'; commit: string; indexer: string };
  budget: { tokens: number; used: number };
  items: PackItem[];
  knowledge: { facts: PackFact[]; links: PackLink[] };
  omitted: {
    candidates: number;
    byReason: { budget: number; duplicate: number; evidence?: number };
  };
  digest: string;
}

/** Failure with a stable machine-readable code. */
export class PackError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'PackError';
  }
}
