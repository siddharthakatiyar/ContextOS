import { RetrievalResult, ScoredChunk } from '../retrieval/types.js';
import { CompiledContext, CompilerOptions } from './types.js';
import { compressChunks, stubLocLabel } from './compressor.js';
import { assessTier } from './tier.js';
import { estimateTokens } from '../../utils/tokens.js';
import path from 'path';
import { loadConfig } from '../../config/index.js';

export * from './types.js';
export {
  canonicalizeWhitespace,
  minifyConfigContent,
  buildSignalRegex,
  truncatePreservingSignals,
  stubLocLabel
} from './compressor.js';

function escapeXml(unsafe: string | null | undefined): string {
  if (!unsafe) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** B18: Escape `]]>` inside XML CDATA sections. */
function escapeCdata(text: string): string {
  return text.replace(/]]>/g, ']]]]><![CDATA[>');
}

/** B20: Prefer summary === '[stub]'; avoid misclassifying one-liners with em-dash. */
function isStub(chunk: ScoredChunk): boolean {
  return chunk.summary === '[stub]' || !chunk.content.trim();
}

function signatureLine(chunk: ScoredChunk): string {
  const loc = stubLocLabel(chunk);
  if (chunk.symbolName) {
    return `\`${chunk.symbolKind || 'symbol'} ${chunk.symbolName}\` — \`${loc}\``;
  }
  if (chunk.sectionTitle) {
    return `**${chunk.sectionTitle}** — \`${loc}\``;
  }
  return `\`${loc}\``;
}

function isIdentifierEntity(name: string): boolean {
  return (
    /^[a-zA-Z][a-zA-Z0-9_.-]{2,}$/.test(name) &&
    !/^(select|insert|order|desc|limit|values|update|delete|create)$/i.test(name)
  );
}

function collectSignalTerms(result: RetrievalResult, opts: CompilerOptions): string[] {
  const terms: string[] = [...(opts.signalTerms || [])];
  const intent = result.intent;
  if (intent) {
    terms.push(...(intent.identifiers || []));
    terms.push(...(intent.concepts || []));
    terms.push(...(intent.quotedTerms || []));
    const raw = intent.rawPrompt || '';
    const camel = raw.match(/[A-Za-z][a-z0-9]*[A-Z][A-Za-z0-9]*/g) || [];
    terms.push(...camel);
    const snake = raw.match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/gi) || [];
    terms.push(...snake);
    // Filename / path-like tokens (get-context, session-store.ts, defaults.ts)
    const fileish = raw.match(/[A-Za-z][\w.-]*\.(?:ts|tsx|js|jsx|mjs|cjs|md|json|ya?ml)\b/g) || [];
    terms.push(...fileish);
    const kebab = raw.match(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/gi) || [];
    terms.push(...kebab);
  }
  return [...new Set(terms.filter(Boolean))];
}

function locLabel(chunk: ScoredChunk, displayPath: string, repoRoot?: string): string {
  if (chunk.worktreeId) return stubLocLabel(chunk);
  let label = displayPath;
  if (repoRoot && chunk.sourceFile.startsWith(repoRoot)) {
    const rel = chunk.sourceFile.slice(repoRoot.length).replace(/^[/\\]/, '');
    if (rel) label = rel;
  }
  if (chunk.repoName && chunk.relativePath) label = `${chunk.repoName}/${chunk.relativePath}`;
  if (chunk.startLine != null && chunk.endLine != null) {
    return `${label}:${chunk.startLine}-${chunk.endLine}`;
  }
  return label;
}

function chunkHeader(chunk: ScoredChunk, displayPath: string, repoRoot?: string): string {
  const loc = locLabel(chunk, displayPath, repoRoot);
  if (chunk.symbolName) {
    if (chunk.parentSymbol) {
      return `\`${chunk.parentSymbol}.${chunk.symbolName}\` (\`${loc}\`):`;
    }
    return `\`${chunk.symbolKind || 'symbol'} ${chunk.symbolName}\` (\`${loc}\`):`;
  }
  if (chunk.sectionTitle) {
    return `**${chunk.sectionTitle}** (\`${loc}\`):`;
  }
  return `\`${loc}\`:`;
}

/** Longest common directory prefix of absolute-ish paths (at least 2 segments). */
function commonDirPrefix(files: string[]): string {
  if (files.length < 2) return '';
  const split = files.map((f) => f.replace(/\\/g, '/').split('/').filter(Boolean));
  const minLen = Math.min(...split.map((s) => s.length));
  if (minLen < 2) return '';
  const prefix: string[] = [];
  for (let i = 0; i < minLen - 1; i++) {
    const part = split[0][i];
    if (split.every((s) => s[i] === part)) prefix.push(part);
    else break;
  }
  // Need a meaningful prefix (e.g. src/core) — at least 2 segments
  if (prefix.length < 2) return '';
  return prefix.join('/');
}

/**
 * Path-alias legend only when exact token count is net-positive.
 * Returns map sourceFile → display path, plus optional legend lines.
 */
function buildPathAliases(chunks: ScoredChunk[]): {
  display: Map<string, string>;
  legend: string;
} {
  const display = new Map<string, string>();
  const files = [
    ...new Set(
      chunks.map((c) => c.sourceFile).filter((f) => f && f !== 'session' && f !== 'memory.fact')
    )
  ];
  for (const f of files) display.set(f, path.basename(f));

  const prefix = commonDirPrefix(files);
  if (!prefix || files.length < 2) {
    return { display, legend: '' };
  }

  const aliased = new Map<string, string>();
  for (const f of files) {
    const norm = f.replace(/\\/g, '/');
    if (norm.includes(prefix + '/')) {
      aliased.set(f, '@/' + norm.slice(norm.indexOf(prefix + '/') + prefix.length + 1));
    } else {
      aliased.set(f, path.basename(f));
    }
  }
  const legend = `@=${prefix}\n`;

  // Compare token cost: basename headers vs aliased+legend (approximate via sample headers)
  const without = files.map((f) => `\`${path.basename(f)}\``).join('\n');
  const withAlias = legend + files.map((f) => `\`${aliased.get(f)}\``).join('\n');
  if (estimateTokens(withAlias) < estimateTokens(without)) {
    return { display: aliased, legend };
  }
  return { display, legend: '' };
}

/** Merge same-file full-body code chunks into one fence where possible. */
function formatMergedFileGroup(
  chunks: ScoredChunk[],
  displayPath: string,
  repoRoot?: string
): string {
  if (chunks.length === 0) return '';
  if (chunks.length === 1) {
    const chunk = chunks[0];
    let out = chunkHeader(chunk, displayPath, repoRoot) + '\n';
    if (chunk.language) {
      out += `\`\`\`${chunk.language}\n${chunk.content.trim()}\n\`\`\`\n`;
    } else {
      out += `${chunk.content.trim()}\n`;
    }
    return out;
  }

  // Same language? single fence with separators
  const langs = new Set(chunks.map((c) => c.language || ''));
  const canMerge = langs.size === 1 && [...langs][0] !== '';
  if (!canMerge) {
    return chunks
      .map((c) => {
        let out = chunkHeader(c, displayPath, repoRoot) + '\n';
        if (c.language) out += `\`\`\`${c.language}\n${c.content.trim()}\n\`\`\`\n`;
        else out += `${c.content.trim()}\n`;
        return out;
      })
      .join('');
  }

  const lang = chunks[0].language!;
  const labels = chunks
    .map((c) => {
      if (c.symbolName) return c.symbolName;
      if (c.sectionTitle) return c.sectionTitle;
      if (c.startLine != null) return `L${c.startLine}`;
      return '';
    })
    .filter(Boolean);
  const uniqueLabels = [...new Set(labels)].join(', ');
  const loc = locLabel(
    {
      ...chunks[0],
      startLine: chunks[0].startLine,
      endLine: chunks[chunks.length - 1].endLine ?? chunks[0].endLine
    },
    displayPath,
    repoRoot
  );
  let out = uniqueLabels ? `\`${uniqueLabels}\` (\`${loc}\`):\n` : `\`${loc}\`:\n`;
  out += `\`\`\`${lang}\n`;
  out += chunks.map((c) => c.content.trim()).join('\n//---\n');
  out += `\n\`\`\`\n`;
  return out;
}

function formatLayerChunks(
  chunks: ScoredChunk[],
  pathDisplay: Map<string, string>,
  repoRoot?: string
): string {
  // Group consecutive same-file chunks
  const groups: ScoredChunk[][] = [];
  for (const c of chunks) {
    const last = groups[groups.length - 1];
    if (last && last[0].sourceFile === c.sourceFile && c.language) {
      last.push(c);
    } else {
      groups.push([c]);
    }
  }
  let out = '';
  for (const g of groups) {
    const display = pathDisplay.get(g[0].sourceFile) || path.basename(g[0].sourceFile);
    out += formatMergedFileGroup(g, display, repoRoot);
  }
  return out;
}

/** Group stubs by file for compact listing (path + line ranges for targeted reads). */
function formatStubs(stubs: ScoredChunk[]): string {
  if (stubs.length === 0) return '';
  const byFile = new Map<string, ScoredChunk[]>();
  for (const s of stubs) {
    const key = stubLocLabel({ ...s, startLine: null, endLine: null });
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key)!.push(s);
  }
  let out = '### Also\n';
  for (const [, list] of byFile) {
    if (list.length === 1) {
      out += `- ${signatureLine(list[0])}\n`;
    } else {
      const fileKey = stubLocLabel({ ...list[0], startLine: null, endLine: null });
      const parts = list.map((s) => {
        const range =
          s.startLine != null && s.endLine != null ? `:${s.startLine}-${s.endLine}` : '';
        if (s.symbolName) return `${s.symbolKind || 'symbol'} ${s.symbolName}${range}`;
        if (s.sectionTitle) return `${s.sectionTitle}${range}`;
        return stubLocLabel(s);
      });
      out += `- \`${fileKey}\`: ${[...new Set(parts)].map((p) => `\`${p}\``).join(', ')}\n`;
    }
  }
  out +=
    '\n> Use `ctx_expand` to extract query-centered windows from these files without flooding your context.\n\n';
  return out;
}

function renderXmlDocument(
  full: ScoredChunk[],
  stubs: ScoredChunk[],
  entities: RetrievalResult['expandedEntities'],
  pathDisplay: Map<string, string>,
  legend: string,
  repoRoot?: string
): string {
  const byLayer: Record<string, ScoredChunk[]> = {
    session: [],
    repo: [],
    workspace: [],
    global: []
  };
  for (const chunk of full) byLayer[chunk.layer]?.push(chunk);

  const formatXmlChunk = (chunk: ScoredChunk): string => {
    let src = pathDisplay.get(chunk.sourceFile) || path.basename(chunk.sourceFile);
    if (repoRoot && chunk.sourceFile.startsWith(repoRoot)) {
      const rel = chunk.sourceFile.slice(repoRoot.length).replace(/^[/\\]/, '');
      if (rel) src = rel;
    }
    if (chunk.repoName && chunk.relativePath) src = `${chunk.repoName}/${chunk.relativePath}`;
    let out = `<chunk id="${escapeXml(chunk.id)}" layer="${escapeXml(chunk.layer)}" source="${escapeXml(src)}"`;
    if (chunk.symbolName) {
      out += ` symbol="${escapeXml(chunk.symbolName)}" kind="${escapeXml(chunk.symbolKind)}"`;
    }
    if (chunk.worktreeId)
      out += ` project="${escapeXml(chunk.projectId)}" view="${escapeXml(chunk.viewId)}" branch="${escapeXml(chunk.branch ?? 'detached/working')}" worktree="${escapeXml(chunk.worktreeId)}"`;
    if (chunk.sectionTitle) out += ` section="${escapeXml(chunk.sectionTitle)}"`;
    if (chunk.startLine != null) out += ` start="${chunk.startLine}"`;
    if (chunk.endLine != null) out += ` end="${chunk.endLine}"`;
    out += `>\n<![CDATA[\n${escapeCdata(chunk.content.trim())}\n]]>\n</chunk>\n`;
    return out;
  };

  const formatXmlStub = (chunk: ScoredChunk): string => {
    let src = stubLocLabel(chunk);
    if (repoRoot && chunk.sourceFile.startsWith(repoRoot)) {
      const rel = chunk.sourceFile.slice(repoRoot.length).replace(/^[/\\]/, '');
      if (rel) {
        src =
          rel +
          (chunk.startLine != null && chunk.endLine != null
            ? `:${chunk.startLine}-${chunk.endLine}`
            : '');
      }
    }
    if (chunk.repoName && chunk.relativePath)
      src = `${chunk.repoName}/${chunk.relativePath}:${chunk.startLine ?? 1}`;
    if (chunk.worktreeId) src = stubLocLabel(chunk);
    let out = `  <stub source="${escapeXml(src)}" symbol="${escapeXml(chunk.symbolName || '')}"`;
    if (chunk.startLine != null) out += ` start="${chunk.startLine}"`;
    if (chunk.endLine != null) out += ` end="${chunk.endLine}"`;
    return `${out} />\n`;
  };

  let output = `<contextos_context>\n`;
  if (legend) output += `<path_alias>${escapeXml(legend.trim())}</path_alias>\n`;

  for (const layer of ['session', 'repo', 'workspace', 'global'] as const) {
    if (byLayer[layer].length === 0) continue;
    output += `<layer name="${layer}">\n`;
    for (const chunk of byLayer[layer]) output += formatXmlChunk(chunk);
    output += `</layer>\n`;
  }

  if (stubs.length > 0) {
    output += `<stubs>\n`;
    for (const stub of stubs) output += formatXmlStub(stub);
    output += `</stubs>\n`;
  }

  if (entities.length > 0) {
    output += `<related>\n`;
    for (const entity of entities) {
      output += `  <entity name="${escapeXml(entity.entity)}" rel="${escapeXml(entity.relationshipType)}" />\n`;
    }
    output += `</related>\n`;
  }
  return `${output}</contextos_context>\n`;
}

/**
 * Render complete XML elements greedily under the requested budget.  XML cannot
 * be cut at an arbitrary character boundary without risking malformed output,
 * so optional chunks/stubs/relationships are omitted as whole elements.  A
 * budget smaller than the empty document's framing returns a valid empty XML
 * document and reports its unavoidable framing cost.
 */
function renderXmlWithinBudget(
  full: ScoredChunk[],
  stubs: ScoredChunk[],
  entities: RetrievalResult['expandedEntities'],
  pathDisplay: Map<string, string>,
  legend: string,
  repoRoot: string | undefined,
  maxTokens: number,
  includeIds = false
): { output: string; tokenCount: number; includedChunkIds?: string[] } {
  const selectedFull: ScoredChunk[] = [];
  const fits = (
    candidateFull: ScoredChunk[],
    candidateStubs: ScoredChunk[],
    candidateEntities: RetrievalResult['expandedEntities']
  ) =>
    renderXmlDocument(
      candidateFull,
      candidateStubs,
      candidateEntities,
      pathDisplay,
      legend,
      repoRoot
    );

  for (const chunk of full) {
    const candidate = [...selectedFull, chunk];
    if (estimateTokens(fits(candidate, [], [])) <= maxTokens) selectedFull.push(chunk);
  }

  const selectedStubs: ScoredChunk[] = [];
  for (const stub of stubs) {
    const candidate = [...selectedStubs, stub];
    if (estimateTokens(fits(selectedFull, candidate, [])) <= maxTokens) selectedStubs.push(stub);
  }

  const selectedEntities: RetrievalResult['expandedEntities'] = [];
  for (const entity of entities) {
    const candidate = [...selectedEntities, entity];
    if (estimateTokens(fits(selectedFull, selectedStubs, candidate)) <= maxTokens) {
      selectedEntities.push(entity);
    }
  }

  let output = fits(selectedFull, selectedStubs, selectedEntities);
  let tokenCount = estimateTokens(output);
  if (tokenCount > maxTokens && legend) {
    // An alias legend is optional.  If it is the only reason the complete
    // document misses the budget, retry with basename paths and no legend.
    const basenameDisplay = new Map<string, string>();
    for (const chunk of full)
      basenameDisplay.set(chunk.sourceFile, path.basename(chunk.sourceFile));
    output = renderXmlDocument(
      selectedFull,
      selectedStubs,
      selectedEntities,
      basenameDisplay,
      '',
      repoRoot
    );
    tokenCount = estimateTokens(output);
  }
  if (tokenCount > maxTokens) {
    output = '<contextos_context />';
    tokenCount = estimateTokens(output);
  }
  return {
    output,
    tokenCount,
    ...(includeIds
      ? {
          includedChunkIds:
            output === '<contextos_context />'
              ? []
              : [...selectedFull, ...selectedStubs].map((chunk) => chunk.id)
        }
      : {})
  };
}

function renderPass(
  compressedChunks: ScoredChunk[],
  result: RetrievalResult,
  opts: CompilerOptions,
  maxTokens: number
): {
  output: string;
  tokenCount: number;
  stubs: ScoredChunk[];
  includedChunkIds?: string[];
  includedStubChunkIds?: string[];
  stubBlockStart?: number;
} {
  const full = compressedChunks.filter((c) => !isStub(c));
  const stubs = compressedChunks.filter((c) => isStub(c));
  const repoRoot = opts.repoRoot;

  const byLayer: Record<string, ScoredChunk[]> = {
    session: [],
    repo: [],
    workspace: [],
    global: []
  };

  for (const chunk of full) {
    byLayer[chunk.layer]?.push(chunk);
  }

  const entities = result.expandedEntities.filter((e) => isIdentifierEntity(e.entity)).slice(0, 3);

  const { display: pathDisplay, legend } = buildPathAliases(full);

  if (opts.outputFormat === 'xml') {
    const xml = renderXmlWithinBudget(
      full,
      stubs,
      entities,
      pathDisplay,
      legend,
      repoRoot,
      maxTokens,
      opts.explain
    );

    return {
      output: xml.output,
      tokenCount: xml.tokenCount,
      stubs,
      ...(opts.explain
        ? {
            includedChunkIds: xml.includedChunkIds || [],
            includedStubChunkIds: stubs.map((chunk) => chunk.id)
          }
        : {})
    };
  }

  // Cap stubs to limit framing tokens
  const cappedStubs = stubs.slice(0, 3);

  // Markdown — compact framing
  let output = legend ? legend : '';

  const layerLabels: Record<string, string> = {
    session: 'Session',
    repo: 'Repo',
    workspace: 'Workspace',
    global: 'Global'
  };

  const populatedLayers = (['session', 'repo', 'workspace', 'global'] as const).filter(
    (l) => byLayer[l].length > 0
  );

  for (const layer of populatedLayers) {
    if (populatedLayers.length > 1) {
      output += `### ${layerLabels[layer]}\n`;
    }
    output += formatLayerChunks(byLayer[layer], pathDisplay, repoRoot);
  }

  const stubsBlock = formatStubs(cappedStubs);
  const stubBlockStart = opts.explain && stubsBlock ? output.length : undefined;
  if (stubsBlock) {
    output += stubsBlock;
  }

  return {
    output,
    tokenCount: estimateTokens(output),
    stubs,
    ...(opts.explain
      ? {
          includedChunkIds: [
            ...full.map((chunk) => chunk.id),
            ...cappedStubs.map((chunk) => chunk.id)
          ],
          includedStubChunkIds: cappedStubs.map((chunk) => chunk.id)
        }
      : {}),
    ...(stubBlockStart !== undefined ? { stubBlockStart } : {})
  };
}

export function compile(result: RetrievalResult, opts: CompilerOptions): CompiledContext {
  const signalTerms = collectSignalTerms(result, opts);
  const tier = opts.tier || assessTier(result);
  const ctxOpts = {
    sentRegistry: opts.sentRegistry,
    signalTerms,
    identifiers: result.intent?.identifiers || [],
    concepts: result.intent?.concepts || [],
    tier
  };

  let activeMaxTokens = opts.maxTokens;
  if (tier === 'exact' || tier === 'exact-implementation') {
    activeMaxTokens = Math.max(activeMaxTokens, opts.maxExactTokens || 4000);
  }

  const framingFloor = opts.framingReserve ?? loadConfig().framingReserve ?? 48;
  const firstPassBudget = Math.max(380, activeMaxTokens - framingFloor);
  let repackChunkBudget: number | undefined;

  let compressedChunks = compressChunks(result.chunks, firstPassBudget, ctxOpts);
  let renderResult = renderPass(compressedChunks, result, opts, activeMaxTokens);

  if (renderResult.tokenCount > activeMaxTokens) {
    const deficit = renderResult.tokenCount - activeMaxTokens;
    repackChunkBudget = Math.max(380, firstPassBudget - deficit - 15);
    compressedChunks = compressChunks(result.chunks, repackChunkBudget, ctxOpts);
    renderResult = renderPass(compressedChunks, result, opts, activeMaxTokens);
  }

  let { output } = renderResult;
  let tokenCount: number;

  let removedGeneratedStubBlock = false;
  if (opts.explain) {
    let stubBlockStart = renderResult.stubBlockStart;
    const firstTrim = trimOutputToBudgetWithBoundary(output, activeMaxTokens, stubBlockStart);
    output = firstTrim.output;
    stubBlockStart = firstTrim.stubBlockStart;
    removedGeneratedStubBlock = firstTrim.removedStubBlock;
    tokenCount = estimateTokens(output);
    if (tokenCount > activeMaxTokens) {
      const secondTrim = trimOutputToBudgetWithBoundary(output, activeMaxTokens, stubBlockStart);
      output = secondTrim.output;
      removedGeneratedStubBlock ||= secondTrim.removedStubBlock;
      tokenCount = estimateTokens(output);
    }
  } else {
    output = trimOutputToBudget(output, activeMaxTokens);
    tokenCount = estimateTokens(output);
    if (tokenCount > activeMaxTokens) {
      output = output.replace(/\n### Also\n[\s\S]*?(?=\n### |\n*$)/, '\n');
      tokenCount = estimateTokens(output);
    }
  }

  // Compression budgets content before repository citations and code fences.
  // Drop whole lower-ranked bodies when framing still exceeds the hard limit;
  // a lone oversized body becomes a location stub rather than a broken fence.
  while (tokenCount > activeMaxTokens && compressedChunks.length) {
    const bodies = compressedChunks.filter((chunk) => !isStub(chunk));
    if (bodies.length > 1) {
      const dropped = bodies[bodies.length - 1];
      compressedChunks = compressedChunks.filter((chunk) => chunk.id !== dropped.id);
    } else if (bodies.length === 1) {
      compressedChunks = compressedChunks.map((chunk) => ({ ...chunk, summary: '[stub]' }));
    } else {
      compressedChunks = compressedChunks.slice(0, -1);
    }
    renderResult = renderPass(compressedChunks, result, opts, activeMaxTokens);
    output = renderResult.output;
    tokenCount = renderResult.tokenCount;
    removedGeneratedStubBlock = false;
  }

  const compiled: CompiledContext = {
    output,
    tokenCount
  };
  if (opts.explain) {
    const includedIds = new Set(renderResult.includedChunkIds || []);
    if (opts.outputFormat !== 'xml' && removedGeneratedStubBlock) {
      for (const id of renderResult.includedStubChunkIds || []) includedIds.delete(id);
    }
    const originalById = new Map(result.chunks.map((chunk) => [chunk.id, chunk]));
    const includedChunks = compressedChunks
      .filter((chunk) => includedIds.has(chunk.id))
      .map((chunk) => {
        const original = originalById.get(chunk.id);
        const representation = isStub(chunk)
          ? 'stub'
          : original && chunk.content === original.content
            ? 'body'
            : 'excerpt';
        return { id: chunk.id, representation } as const;
      });
    const includedSet = new Set(includedChunks.map((chunk) => chunk.id));
    compiled.knowledgeText = new Map(
      compressedChunks
        .filter((c) => c.sourceFile === 'memory.fact' && includedSet.has(c.id) && !isStub(c))
        .map((c) => [c.id, c.content.trim()])
    );
    compiled.diagnostics = {
      tier,
      outputFormat: opts.outputFormat || 'markdown',
      configuredMaxTokens: opts.maxTokens,
      effectiveMaxTokens: activeMaxTokens,
      firstPassChunkBudget: firstPassBudget,
      ...(repackChunkBudget !== undefined ? { repackChunkBudget } : {}),
      framingReserve: framingFloor,
      signalTerms,
      includedChunks,
      omittedChunkIds: result.chunks.filter((chunk) => !includedSet.has(chunk.id)).map((c) => c.id)
    };
  }
  return compiled;
}

/** Drop low-value framing sections when over budget (never touches code fences). */
function trimOutputToBudget(output: string, maxTokens: number): string {
  const tok = estimateTokens(output);
  if (tok <= maxTokens) return output;
  return output.replace(/\n### Also\n[\s\S]*?(?=\n### |\n*$)/, '\n');
}

function trimOutputToBudgetWithBoundary(
  output: string,
  maxTokens: number,
  stubBlockStart?: number
): { output: string; stubBlockStart?: number; removedStubBlock: boolean } {
  if (estimateTokens(output) <= maxTokens) {
    return {
      output,
      ...(stubBlockStart !== undefined ? { stubBlockStart } : {}),
      removedStubBlock: false
    };
  }

  const trimPattern = /\n### Also\n[\s\S]*?(?=\n### |\n*$)/;
  const match = trimPattern.exec(output);
  if (!match) {
    return {
      output,
      ...(stubBlockStart !== undefined ? { stubBlockStart } : {}),
      removedStubBlock: false
    };
  }

  const trimmed = output.replace(trimPattern, '\n');
  const matchEnd = match.index + match[0].length;
  const removedStubBlock =
    stubBlockStart !== undefined && stubBlockStart >= match.index && stubBlockStart < matchEnd;
  const adjustedStubBlockStart =
    stubBlockStart !== undefined && !removedStubBlock && stubBlockStart >= matchEnd
      ? stubBlockStart - match[0].length + 1
      : stubBlockStart;
  return {
    output: trimmed,
    ...(adjustedStubBlockStart !== undefined ? { stubBlockStart: adjustedStubBlockStart } : {}),
    removedStubBlock
  };
}
