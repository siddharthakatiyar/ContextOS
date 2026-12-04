"use client";

import { DocPage } from "@/components/docs/doc-page";
import { SourceLink } from "@/components/docs/source-link";

export function BenchmarksContent() {
  return (
    <DocPage
      title="Benchmarks & Performance"
      description="Performance metrics, latency, and context compression benchmarks for ContextOS."
      prev={{ title: "Architecture", href: "/docs/architecture" }}
      next={{ title: "Algorithms", href: "/docs/algorithms/retrieval-pipeline" }}
    >
      <SourceLink path="scripts/run-benchmarks.ts" />

      <h2>Compression Benchmarks</h2>
      <p>
        ContextOS solves this by aggressively stripping out noise: omitting unchanged imports, stripping documentation strings, and extracting only the exact code blocks necessary to satisfy the query.
      </p>

      <p className="text-sm text-neutral-400">
        The figures below are from a recorded Redis 7.x checkout run. They are
        corpus-, query-, and configuration-specific measurements rather than
        release guarantees.
      </p>

      <div className="my-12 p-8 bg-[#050505] border border-neutral-800 rounded-xl overflow-hidden relative">
        <h3 className="text-xl font-bold mb-6 mt-0">Standard 100-Query Benchmark</h3>
        
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <div className="flex flex-col gap-2">
            <span className="text-neutral-500 font-mono text-sm uppercase tracking-widest">Average Tokens / Query</span>
            <div className="flex items-end gap-4">
              <span className="text-4xl font-bold text-white">589</span>
            </div>
            <p className="text-xs text-neutral-400 mt-2">Average token usage per query across the 100-query benchmark.</p>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-neutral-500 font-mono text-sm uppercase tracking-widest">Retrieval Latency</span>
            <div className="flex items-end gap-4">
              <span className="text-4xl font-bold text-white">&lt; 50ms</span>
            </div>
            <p className="text-xs text-neutral-400 mt-2">P99 Latency for retrieving from local SQLite database (including BM25 and Vector matching).</p>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-neutral-500 font-mono text-sm uppercase tracking-widest">Exact Function Accuracy</span>
            <div className="flex items-end gap-4">
              <span className="text-4xl font-bold text-green-400">98%</span>
            </div>
            <p className="text-xs text-neutral-400 mt-2">Successfully pinpointing the exact AST node (function/class) required to answer the query.</p>
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-neutral-500 font-mono text-sm uppercase tracking-widest">Conceptual Accuracy</span>
            <div className="flex items-end gap-4">
              <span className="text-4xl font-bold text-blue-400">96%</span>
            </div>
            <p className="text-xs text-neutral-400 mt-2">Successfully mapping the semantic intent of the query to correct codebase domains.</p>
          </div>
        </div>
      </div>

      <h2>Reproduce the recorded harness</h2>
      <p>
        Build the CLI, provide a Redis checkout, and keep embedding downloads
        out of the fixture comparison when you want deterministic keyword-only
        results:
      </p>
      <pre><code>{`npm run build
CONTEXTOS_EMBEDDINGS=0 CONTEXTOS_REDIS_REPO=/path/to/redis \\
  node scripts/bench/run-redis-bench.mjs --output-dir "$TMPDIR/contextos-redis-results"`}</code></pre>
      <p>
        The generated <code>redis-results.json</code> reports aggregate
        <code>expectedFileRecallPercent</code>, <code>anyHitRatePercent</code>,
        and targeted/generic token averages. The checked-in fixture runner is
        separate: <code>npm run bench -- --json</code> copies the
        <code>retrieval-examples/</code> fixtures into temporary projects and
        reports <code>passRatePercent</code>, <code>averageRecallPercent</code>,
        <code>expectedFileRecallPercent</code>, and <code>anyHitRatePercent</code>.
      </p>

      <h2 id="limits">Limits</h2>
      <p>
        Concurrency and scale limits measured on an Apple M4 laptop (16 GiB) with a closed-loop, no
        think-time load. Treat them as ceilings. The full method and tables are in the{" "}
        <a href="https://github.com/siddharthakatiyar/ContextOS/blob/main/validation/2026-12-05-concurrency-scale.md">concurrency and scale report</a>.
      </p>
      <ul>
        <li><strong>Writes:</strong> 16,159 acknowledged <code>ctx_remember</code>/<code>ctx_link</code> writes from 8 to 128 sessions, none lost or duplicated, no SQLite busy or lock errors reached clients.</li>
        <li><strong>Sessions per workspace daemon:</strong> about 6 to 9 operations/s on a 77-checkout group regardless of session count. Recommended maximum 16 for interactive latency, 32 as a hard cap.</li>
        <li><strong>Group size:</strong> per-call cost rose about 5x from 8 to 60 repositories. Prefer 20 projects or fewer per group; avoid <code>all_repos</code> retrieval on large groups.</li>
        <li><strong>Initial indexing:</strong> 60 repositories plus 17 worktrees (7,003 files) in 138 s serially or 47 s with four parallel <code>repo add</code> runs; under 340 MiB per process; about 30 KB of disk per file.</li>
        <li><strong>Incremental reindex:</strong> edit to searchable in about 0.8 s (8 watched repositories) to 1.6 s (32). Only checkouts with an open session are watched.</li>
      </ul>
      <p>
        Reproduce with <code>npm run build &amp;&amp; npm run bench:scale -- --help</code>. It is opt-in and is not part of CI.
      </p>

      <h2>Throughput & Scalability</h2>
      
      <p>
        The backend Daemon handles indexing asynchronously. Rather than blocking your LLM queries, indexing happens passively in the background using SQLite WAL mode.
      </p>

      <ul className="flex flex-col gap-4 mt-6">
        <li className="flex gap-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded px-2 py-1 text-xs font-mono h-fit">1,000,000 files</div>
          <div className="text-neutral-300">Hard limit on total files parsed per workspace to prevent Out-Of-Memory (OOM) errors and sandbox escapes.</div>
        </li>
        <li className="flex gap-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded px-2 py-1 text-xs font-mono h-fit">~2ms / file</div>
          <div className="text-neutral-300">Average parsing time using the Tree-sitter AST parser, enabling rapid initial indexing.</div>
        </li>
        <li className="flex gap-4">
          <div className="bg-neutral-900 border border-neutral-800 rounded px-2 py-1 text-xs font-mono h-fit">pLimit(5)</div>
          <div className="text-neutral-300">Concurrency cap on file watchers, preventing CPU starvation during massive branch swaps (e.g., <code>git checkout</code>).</div>
        </li>
      </ul>

    </DocPage>
  );
}
