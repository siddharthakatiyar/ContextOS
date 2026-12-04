import { Layer } from '../storage/types.js';

export interface ChunkCreationOptions {
  layer: Layer;
  workspaceName?: string;
  importance?: number;
  maxChunkTokens?: number;
  /** Override for segment threshold (defaults to config.maxSymbolChunkTokens). */
  maxSymbolChunkTokens?: number;
  /** Checkout root. When set, path text that feeds chunk hashes is repo-relative, so the same file hashes the same in every checkout. */
  rootDir?: string;
}
