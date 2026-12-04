import { prepareFactForContext, applyFactMetadata } from '../../core/knowledge/presentation.js';
import crypto from 'crypto';
import { RetrievalEngine } from '../../core/retrieval/index.js';
import { compile } from '../../core/compiler/index.js';
import { SessionStore } from '../../core/session/session-store.js';
import { SessionManager } from '../../core/session/index.js';
import { KnowledgeStore } from '../../core/memory/knowledge-store.js';
import { PromptsRepo } from '../../core/storage/prompts-repo.js';
import { estimateTokens } from '../../utils/tokens.js';
import { recordRetrievedChunks } from './feedback.js';
import { loadConfig } from '../../config/index.js';

import { mergeMemoryPipeline } from '../../core/session/memory-merge.js';
import { globalSentRegistry } from '../../core/session/sent-registry.js';

export interface GetContextOpts {
  includeStale?: boolean;
  includeProposed?: boolean;
  maxTokens?: number;
  taskId?: string;
  layers?: string[];
  outputFormat?: 'markdown' | 'xml';
  repoRoot?: string;
  tier?: 'stub' | 'full';
}

export interface GetContextDeps {
  sentRegistry?: import('../../core/session/sent-registry.js').SentRegistry;
  engine: RetrievalEngine;
  sessionManager: SessionManager;
  knowledgeStore: KnowledgeStore;
  promptsRepo: PromptsRepo;
  sessionStore: SessionStore;
}

export async function executeGetContext(
  prompt: string,
  opts: GetContextOpts,
  deps: GetContextDeps
) {
  const { engine, sessionManager, knowledgeStore, promptsRepo, sessionStore } = deps;
  const sentRegistry = deps.sentRegistry ?? globalSentRegistry;
  let maxTokens = opts.maxTokens ?? loadConfig().maxTokenBudget;
  let maxExactTokens = loadConfig().maxExactTokenBudget;

  if (opts.tier === 'stub') {
    maxTokens = Math.min(maxTokens, 250);
    maxExactTokens = Math.min(maxExactTokens, 250);
  }

  const layers = opts.layers ?? ['session', 'workspace', 'repo'];
  const outputFormat = opts.outputFormat ?? 'markdown';
  const repoRoot = opts.repoRoot ?? process.cwd();

  // Record user prompt event
  sessionStore.addEvent({
    sessionId: sessionManager.getSessionId(),
    eventType: 'user_prompt',
    content: prompt.length > 2000 ? prompt.substring(0, 2000) + '... [truncated]' : prompt,
    relatedFiles: null
  });

  const result = await engine.retrieve(prompt, {
    maxChunks: loadConfig().maxRetrievalResults,
    layers,
    repoRoot
  });

  const sessionChunks = await sessionManager.getSessionContext(opts.taskId);
  knowledgeStore.setTaskContext(opts.taskId);
  const matches = layers.includes('repo')
    ? knowledgeStore.searchFacts(prompt, Number.MAX_SAFE_INTEGER)
    : [];
  const hiddenStale = matches.filter((f) => f.status === 'stale' && !opts.includeStale).length;
  const knowledgeHealth = hiddenStale
    ? `${hiddenStale} stale facts hidden; run get_context include_stale:true or contextos verify`
    : undefined;
  const knowledgeFacts = matches
    .filter(
      (f) =>
        (opts.includeStale || f.status !== 'stale') &&
        (opts.includeProposed || f.status !== 'proposed')
    )
    .slice(0, 2)
    .map(prepareFactForContext);
  result.chunks = mergeMemoryPipeline(result.chunks, sessionChunks, knowledgeFacts, result.intent)
    .map((chunk) => applyFactMetadata(chunk, knowledgeFacts))
    .sort(
      (a, b) => Number(a.status === 'stale') - Number(b.status === 'stale') || b.score - a.score
    );

  const config = loadConfig();
  if (
    config.sentDedupEnabled !== false &&
    !config.deterministicOutput &&
    result.chunks.length > 0
  ) {
    const leader = result.chunks[0];
    for (let i = 1; i < result.chunks.length; i++) {
      const c = result.chunks[i];
      if (c.content && c.hash) {
        if (sentRegistry.hasBeenSent(c.hash)) {
          c.content = `(sent earlier, unchanged)`;
          c.tokenCount = estimateTokens(c.content);
        } else {
          sentRegistry.markSent(c.hash);
        }
      }
    }
    if (leader.hash) {
      sentRegistry.markSent(leader.hash);
    }
  }

  const compiled = compile(result, {
    maxTokens,
    maxExactTokens,
    sentRegistry,
    outputFormat,
    signalTerms: [...(result.intent?.identifiers || []), ...(result.intent?.concepts || [])]
  });

  recordRetrievedChunks(result.chunks);

  promptsRepo.insert({
    id: crypto.randomUUID(),
    prompt: prompt.length > 2000 ? prompt.substring(0, 2000) + '... [truncated]' : prompt,
    extractedConcepts: JSON.stringify(result.intent.concepts),
    retrievedChunkIds: JSON.stringify(result.chunks.map((c) => c.id)),
    compiledTokenCount: compiled.tokenCount,
    latencyMs: result.latencyMs,
    createdAt: Date.now()
  });

  sessionStore.addEvent({
    sessionId: sessionManager.getSessionId(),
    eventType: 'context_retrieved',
    content: `Retrieved ${result.chunks.length} chunks. Token count: ${compiled.tokenCount}.`,
    relatedFiles: null
  });

  return {
    text:
      (knowledgeHealth
        ? outputFormat === 'xml'
          ? `<!-- ${knowledgeHealth.replace(/--/g, '—')} -->\n`
          : knowledgeHealth + '\n\n'
        : '') + compiled.output,
    ...(knowledgeHealth ? { knowledgeHealth } : {}),
    compiled,
    result
  };
}
