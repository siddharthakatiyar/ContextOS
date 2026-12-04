import { z } from 'zod';
import { Layer } from '../core/storage/types.js';

/**
 * Feature flags for individual retrieval pipeline stages.
 * All default to `true` — set any to `false` to skip that stage.
 */
export interface PipelineConfig {
  /** Walk the relationship graph to pull in related chunks. Default: true */
  graphExpansion?: boolean;
  /** Fuse embedding kNN results into scoring. Default: follows embeddingsRetrieval. */
  embeddingFusion?: boolean;
  /** Drop redundant class/method/segment duplicates after scoring. Default: true */
  containmentDedup?: boolean;
  /** Apply per-file diversity decay to prevent one file dominating results. Default: true */
  diversityFilter?: boolean;
}

export interface ContextOSConfig {
  knowledge?: { review?: boolean; sessionTtlHours?: number };
  maintenance?: { allowAgentMutations?: boolean };
  /**
   * Project identity (RFC 0001, experimental). `autoLink` is honored only from the global
   * `~/.contextos/config.json`; `remote` only from the global or per-project config. Repository
   * `.contextos/config.json` may set neither.
   */
  identity?: { autoLink?: boolean; remote?: string };
  dbPath: string;
  globalContextDir: string;

  indexing?: { infra?: boolean };
  indexablePatterns: string[];
  ignorePatterns: string[];
  maxChunkTokens: number;
  /** Soft threshold: function/method bodies above this also emit additive segment chunks. */
  maxSymbolChunkTokens: number;

  maxRetrievalResults: number;
  maxTokenBudget: number;
  /** Ceiling for token budget when doing exact symbol lookup. Default: 4000 */
  maxExactTokenBudget: number;
  layerBoosts: Record<Layer, number>;
  graphExpansionDepth: number;
  graphExpansionMaxNodes: number;
  maxGraphBoost?: number;
  diversityDecay?: number;
  diversityPenaltyStart?: number;

  ftsLimit: number;
  busyTimeout: number;

  /** Local embedding hybrid search (index-time). Disable via CONTEXTOS_EMBEDDINGS=0. */
  embeddingsEnabled: boolean;
  /** When true, fuse embedding kNN into retrieval. Default false — keyword path is the accuracy baseline. */
  embeddingsRetrieval: boolean;

  cursor: {
    autoGenerateConfig: boolean;
  };
  memoryInjection: 'relevant' | 'always' | 'off';
  sentDedupEnabled: boolean;
  /**
   * Byte-stable retrieval output: ignore persisted feedback adjustments and per-session
   * "already sent" dedup so the same query, index state, budget and config always compile to the
   * same bytes. Default false.
   */
  deterministicOutput: boolean;
  legacyTools: boolean;
  tokenCalibration: number;
  /**
   * Optional default model hint (e.g. `claude-*`, `gpt-*`, `gemini-*`) used to measure token
   * budgets for that model family. A per-call `model` overrides it. Unknown values keep the
   * default counting.
   */
  tokenBudget?: { model?: string };
  framingReserve: number;
  adaptiveResponse: boolean;
  /**
   * Allow ctx_execute to run the target repository's own scripts (npm test /
   * npm run build|lint / npx vitest|jest). These execute repo-controlled code,
   * so disable on untrusted repositories. Default: false. Env
   * CONTEXTOS_EXEC_ALLOW_SCRIPTS overrides this.
   */
  execAllowRepoScripts?: boolean;
  /** Per-stage feature flags for the retrieval pipeline. */
  pipeline?: PipelineConfig;
}

/** Partial zod schema for config.json — validates known keys; unknown keys are stripped with a warning. */
export const configJsonSchema = z
  .object({
    knowledge: z
      .object({ review: z.boolean().optional(), sessionTtlHours: z.number().positive().optional() })
      .optional(),
    maintenance: z.object({ allowAgentMutations: z.boolean().optional() }).optional(),
    identity: z
      .object({ autoLink: z.boolean().optional(), remote: z.string().min(1).optional() })
      .optional(),
    indexing: z.object({ infra: z.boolean().optional() }).optional(),
    dbPath: z.string().optional(),
    globalContextDir: z.string().optional(),
    indexablePatterns: z.array(z.string()).optional(),
    ignorePatterns: z.array(z.string()).optional(),
    maxChunkTokens: z.number().positive().optional(),
    maxSymbolChunkTokens: z.number().positive().optional(),
    maxRetrievalResults: z.number().int().positive().optional(),
    maxTokenBudget: z.number().int().positive().optional(),
    maxExactTokenBudget: z.number().int().positive().optional(),
    layerBoosts: z
      .object({
        session: z.number().optional(),
        repo: z.number().optional(),
        workspace: z.number().optional(),
        global: z.number().optional()
      })
      .partial()
      .optional(),
    graphExpansionDepth: z.number().int().nonnegative().optional(),
    graphExpansionMaxNodes: z.number().int().positive().optional(),
    maxGraphBoost: z.number().optional(),
    diversityDecay: z.number().optional(),
    diversityPenaltyStart: z.number().int().nonnegative().optional(),
    ftsLimit: z.number().int().positive().optional(),
    busyTimeout: z.number().int().nonnegative().optional(),
    embeddingsEnabled: z.boolean().optional(),
    embeddingsRetrieval: z.boolean().optional(),
    cursor: z
      .object({
        autoGenerateConfig: z.boolean().optional()
      })
      .partial()
      .optional(),
    memoryInjection: z.enum(['relevant', 'always', 'off']).optional(),
    sentDedupEnabled: z.boolean().optional(),
    deterministicOutput: z.boolean().optional(),
    legacyTools: z.boolean().optional(),
    tokenCalibration: z.number().positive().optional(),
    tokenBudget: z
      .object({ model: z.string().min(1).max(128).optional() })
      .partial()
      .optional(),
    framingReserve: z.number().nonnegative().optional(),
    adaptiveResponse: z.boolean().optional(),
    execAllowRepoScripts: z.boolean().optional(),
    pipeline: z
      .object({
        graphExpansion: z.boolean().optional(),
        embeddingFusion: z.boolean().optional(),
        containmentDedup: z.boolean().optional(),
        diversityFilter: z.boolean().optional()
      })
      .partial()
      .optional()
  })
  .passthrough();

export type ConfigJson = z.infer<typeof configJsonSchema>;
