import { DocPage } from '@/components/docs/doc-page';
import { SourceLink } from '@/components/docs/source-link';
import { buildMetadata } from '@/lib/seo';
import Link from 'next/link';

export const metadata = buildMetadata({
  title: 'Configuration',
  description: 'Configuring the ContextOS retrieval engine via .contextos/config.json.',
  path: '/docs/reference/configuration'
});

export default function ConfigurationDocs() {
  return (
    <DocPage
      title="Configuration"
      description="Configuring the ContextOS retrieval engine via .contextos/config.json."
      prev={{ title: 'MCP Tools', href: '/docs/reference/mcp' }}
      next={{ title: 'Architecture', href: '/docs/architecture' }}
    >
      <SourceLink path="src/config/defaults.ts" />
      <h2 id="agent-maintenance">Agent maintenance</h2>
      <p>
        <code>maintenance.allowAgentMutations</code> is a boolean that defaults to <code>true</code>
        . Set it to <code>false</code> to block write actions and confirmed destructive actions in{' '}
        <Link href="/docs/reference/mcp#ctx-maintain">ctx_maintain</Link>. Read actions and
        destructive previews remain available. A read-only preview has no confirmation token.
      </p>
      <pre>
        <code>{`{
  "maintenance": {
    "allowAgentMutations": false
  }
}`}</code>
      </pre>
      <p>
        Set <code>CONTEXTOS_MAINTENANCE_READONLY=1</code> in the shared daemon environment and
        restart the daemon to enforce read-only maintenance regardless of config.
      </p>
      <h2>1.3.0 knowledge and infrastructure</h2>
      <pre>
        <code>{`knowledge:
  review: false
  sessionTtlHours: 24
indexing:
  infra: true`}</code>
      </pre>
      <p>
        Review mode defaults agent writes to proposed; explicit user decisions remain verified.
        Infra indexing stores sanitized structural chunks. Reindex after disabling it to remove
        those chunks. First-class infra entity types (D3) remain roadmap work.
      </p>
      <p>
        MCP write parameters <code>task_id</code>, <code>author</code> and <code>model</code>
        override client defaults CONTEXTOS_TASK_ID, CONTEXTOS_AUTHOR and CONTEXTOS_MODEL.
        CONTEXTOS_REVIEW_MODE=1 enables review mode. The stdio proxy forwards these values per
        connection. Set CONTEXTOS_ALLOW_AGENT_REVIEW=1 in the shared daemon environment and restart
        it to permit ctx_review accept/reject/promote; setting it only on the client cannot grant
        authority.
      </p>

      <h2>The config file</h2>
      <p>
        ContextOS works out of the box with zero configuration. To fine-tune the engine, add a{' '}
        <code>.contextos/config.json</code> file in your repository, or a global{' '}
        <code>~/.contextos/config.json</code>. Repo config overrides global, which overrides the
        built-in defaults in <code>src/config/defaults.ts</code>.
      </p>

      <pre>
        <code className="language-json">
          {`{
  "ignorePatterns": ["**/tests/fixtures/**", "**/*.generated.ts"],
  "maxTokenBudget": 1200,
  "maxRetrievalResults": 25,
  "graphExpansionDepth": 2,
  "graphExpansionMaxNodes": 20,
  "embeddingsEnabled": true,
  "embeddingsRetrieval": false,
  "pipeline": {
    "graphExpansion": true,
    "containmentDedup": true,
    "diversityFilter": true
  }
}`}
        </code>
      </pre>

      <h2>Configuration options</h2>

      <h3>
        <code>ignorePatterns</code>
      </h3>
      <p>
        Glob patterns for files/directories to skip during indexing. Noisy directories (
        <code>node_modules</code>, <code>.git</code>, <code>dist</code>, <code>__pycache__</code>,
        …) are always excluded, so use this only for repo-specific noise. Use an{' '}
        <code>ignorePatterns!</code> key (trailing <code>!</code>) to replace the defaults instead
        of merging.
      </p>

      <h3>Token &amp; retrieval budgets</h3>
      <ul>
        <li>
          <code>maxTokenBudget</code> (number): default compile budget. Default <code>1200</code>; a
          per-call <code>get_context</code> <code>max_tokens</code> accepts up to <code>8000</code>.
        </li>
        <li>
          <code>tokenBudget.model</code> (string, experimental): default model hint (
          <code>claude-*</code>, <code>gpt-*</code>, <code>gemini-*</code>, <code>deepseek-*</code>,{' '}
          <code>grok-*</code>) used to measure token budgets. A per-call <code>model</code>{' '}
          overrides it; unknown values use the default counting. See{' '}
          <code>docs/TOKEN_BUDGETS.md</code>.
        </li>
        <li>
          <code>maxRetrievalResults</code> (number): cap on scored chunks before compile. Default{' '}
          <code>25</code>.
        </li>
        <li>
          <code>ftsLimit</code> (number): per-query FTS5 hit limit. Default <code>15</code>.
        </li>
        <li>
          <code>maxChunkTokens</code> / <code>maxSymbolChunkTokens</code> (number): soft caps when
          creating chunks. Defaults <code>1500</code> / <code>900</code>.
        </li>
      </ul>

      <h3>Graph expansion</h3>
      <ul>
        <li>
          <code>graphExpansionDepth</code> (number): relationship walk depth. Default <code>2</code>
          .
        </li>
        <li>
          <code>graphExpansionMaxNodes</code> (number): cap on expanded entities. Default{' '}
          <code>20</code>.
        </li>
      </ul>

      <h3>Embeddings</h3>
      <p>
        ContextOS uses a local MiniLM model (<code>@huggingface/transformers</code>) — there is no
        external/OpenAI provider and no API key.
      </p>
      <ul>
        <li>
          <code>embeddingsEnabled</code> (boolean): generate index-time embeddings. Default{' '}
          <code>true</code>.
        </li>
        <li>
          <code>embeddingsRetrieval</code> (boolean): fuse embedding kNN into query-time retrieval.
          Default <code>false</code> — the keyword/RRF path is the accuracy baseline; embeddings act
          as a confidence-gated fallback.
        </li>
      </ul>

      <h3>
        <code>pipeline</code>
      </h3>
      <p>Toggle individual query-time stages.</p>
      <ul>
        <li>
          <code>graphExpansion</code> (boolean, default <code>true</code>)
        </li>
        <li>
          <code>embeddingFusion</code> (boolean): when unset, follows{' '}
          <code>embeddingsRetrieval</code>; set <code>true</code>/<code>false</code> to force.
        </li>
        <li>
          <code>containmentDedup</code> (boolean, default <code>true</code>)
        </li>
        <li>
          <code>diversityFilter</code> (boolean, default <code>true</code>)
        </li>
      </ul>

      <h3>
        <code>execAllowRepoScripts</code>
      </h3>
      <p>
        Whether the <code>ctx_execute</code> tool may run the indexed repository&apos;s own scripts
        (<code>npm test</code>, <code>npm run build|lint</code>, <code>npx vitest|jest</code>).
        Default <code>false</code>. Set to <code>true</code> only for trusted repositories (or
        export <code>CONTEXTOS_EXEC_ALLOW_SCRIPTS=1</code>), since those scripts execute
        repo-controlled code.
      </p>

      <h2>Environment variables</h2>
      <ul>
        <li>
          <code>CONTEXTOS_EMBEDDINGS=0</code>: disable index-time embeddings.
        </li>
        <li>
          <code>CONTEXTOS_EMBEDDINGS_RETRIEVAL=1</code>: enable embedding fusion at query time.
        </li>
        <li>
          <code>CONTEXTOS_EXEC_ALLOW_SCRIPTS=0</code>: disable <code>ctx_execute</code> script
          execution.
        </li>
        <li>
          <code>CONTEXTOS_REPO_ROOT</code>: the repository root the MCP server operates on.
        </li>
        <li>
          <code>CONTEXTOS_WORKSPACE</code>: workspace name for multi-project isolation.
        </li>
        <li>
          <code>ONNXRUNTIME_NODE_INSTALL=skip</code>: install-time option for CPU-only Linux x64
          hosts; skips optional CUDA provider files while retaining the bundled CPU runtime.
        </li>
      </ul>
    </DocPage>
  );
}
