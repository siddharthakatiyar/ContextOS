# RFC 0004: Deterministic context packs

- **Status:** Draft
- **Created:** 2026-12-04
- **Targets:** v1.6 (experimental, HEAD-view mode); v2.0 candidate (commit-pinned mode)
- **Depends on:** RFC 0001 (portable project identity); a future RFC for commit-pinned views
- **Depended on by:** none

## Summary

Add a context-pack operation that takes `{ project, commit, query, role, budget }` and returns a closed, versioned JSON packet. The packet lists the code ranges selected for the query: path, byte and line range, Git blob ID, chunk hash, index generation and the reason for selection. It also includes the verified facts and links whose evidence still holds at that commit. For identical inputs, the same ContextOS version and the same index content, the packet is byte-identical. Anyone can validate a packet offline against the Git objects of the commit, without a daemon or index. Packs reuse the existing retrieval pipeline in a deterministic mode. They do not call models, and they do not schedule or run agents.

## Motivation

### Current behaviour (verified)

- `get_context` (`src/mcp/registered/get-context.ts`) accepts `prompt`, scope selectors (`group`, `project`, `worktree`, `branch`, `repo`, `all_repos`, `all_worktrees`), `max_tokens` (≤ 8000), `layers`, `tier` (`stub | full`), `output_format` (`markdown | xml`), `explain`, `include_proposed`, `include_stale` and `task_id`. It returns rendered Markdown or XML text for an agent to read, not a machine-checkable record.
- The pipeline is `retrieveWorkspace` (`src/core/workspace/retrieval.ts`) → `RetrievalEngine.retrieve` (`src/core/retrieval/index.ts`) → `scoreChunks` (`src/core/retrieval/scorer.ts`) → `compile` (`src/core/compiler/index.ts`). `compile` selects a tier with `assessTier` (`src/core/compiler/tier.ts`: `exact`, `exact-implementation`, `file`, `explore`) and packs within the budget (`compressChunks`, `renderPass`, then trimming loops). `compileRankedContext` (`src/core/retrieval/knowledge-assembly.ts`) ranks verified knowledge ahead of supporting chunks.
- Output today depends on more than the query and the code:
  - **Wall clock:** `scoreChunks` sets `now = Date.now()` and applies an age signal from `chunk.updatedAt`, the index time (`scorer.ts`).
  - **Feedback:** `RetrievalEngine.retrieve` loads `getFeedbackAdjustments` for the candidates (`retrieval/index.ts`), and `executeGetContext` records retrieved chunks as implicit feedback (`recordRetrievedChunks`, `src/mcp/tools/get-context-core.ts`).
  - **Session state:** `executeGetContext` replaces chunks already sent in this session with `(sent earlier, unchanged)` through `SentRegistry`.
  - **Optional embeddings:** embedding fusion (`applyEmbeddingFusion` path in `retrieval/index.ts`) uses a local ONNX model. Whether its float results are bit-identical across CPUs and runtime builds is **unverified**.
  - **Readiness and visibility:** results can be `partial` with `unavailableSources`. Knowledge visibility depends on expiry time and task ID (`knowledgeIsVisible`, `src/core/knowledge/write-context.ts`).
  - **Compile output is not a source slice (`compressor.ts`).** `toStub` emits `<signature> — <path>:<lines>` text with `summary: '[stub]'`; `toStubOrSnippet` emits the first line plus up to 15 query-matching lines and a `// [...truncated]` marker; `stripComments` and `minifyConfigContent` rewrite `full`-tier content (comment removal, JSON minification, YAML whitespace). None of these is a literal byte range of the blob.
- **Tokenizer fallback:** `src/utils/tokens.ts` uses `gpt-tokenizer` when it loads and a heuristic otherwise.
  - **Working tree, not commit:** views index the checkout as it is on disk, including uncommitted changes. A view records `head` and a per-view `generation` (`repositories` table, `src/core/workspace/registry.ts`).
- Chunks store `start_line`, `end_line` and a content `hash`, not byte offsets (`chunks` table, `src/core/storage/schema.ts`).
- Evidence records `{ ref, viewId, projectId, file, fileHash, chunkHash, generation }` (`Evidence`, `src/core/knowledge/graph-store.ts`).
- `canonicalJson` (`src/core/maintenance/token.ts`) already produces sorted-key JSON for digests. It does **not** omit `undefined` properties: `JSON.stringify(undefined)` returns `undefined`, which the template string renders as the text `undefined`, so `{ a: undefined }` serializes as `{"a":undefined}`. Packs must reuse it only after dropping `undefined` properties (or a pack-specific copy must do so), and the validator must reject non-JSON values such as `undefined`, `NaN` and `Infinity`.

### Why

- **Reproducibility.** Code review, CI and evaluation need to ask what context an agent was given for a change, and to get the same answer later. Rendered text tied to a session and a clock cannot answer that.
- **Auditability.** A packet says exactly which bytes of which blobs were included and why. Facts in it are included only when their evidence holds at the stated commit. Any consumer can verify this without trusting ContextOS.
- **Token efficiency.** A cached packet for `(commit, query, role, budget)` can be reused instead of being retrieved again, and the explicit budget accounting shows what was omitted.

Guardrails: the operation is deterministic local computation with no model calls (6). Evidence verification is extended to a portable form (3). The packet is a context artifact, and ContextOS does not act on it (7). Roles are generic task kinds (8).

## Detailed design

### Request

```json
{
  "schema": "contextos.pack.request/v1",
  "project": "remote:v1:github.com/acme/api",
  "commit": "4d07286c…(40 or 64 hex)",
  "query": "how are refresh tokens rotated",
  "role": "implement",
  "budget": { "tokens": 4000 },
  "include": { "facts": true, "links": true, "content": true }
}
```

- `project`: a canonical identity (RFC 0001) or a local project selector. Because `WorkspaceRegistry.project(selector)` remains local-only in RFC 0001, `pack` resolves a canonical identity across all matching local projects and selects a clean view with `head == commit` (breaking ties across clones by `viewId` ascending). The packet always records the canonical identity.
- `commit`: a full object ID. Short IDs and ref names are rejected, because they are not stable inputs. The CLI may resolve a ref to a full ID before it builds the request and must print the ID it used.
- `role`: one of `implement`, `review`, `debug`, `test`, `explore`. Each role maps to a fixed, versioned weighting table: layer preferences, test-file and config demotion or promotion, and tier hints. Roles are data, not prompts.
- `budget.tokens`: 256–32000, counted with the exact tokenizer. Packs fail if `gpt-tokenizer` cannot be loaded and never fall back to the heuristic.

### Index source modes

1. **HEAD-view mode (first version).** Served only when a registered view of the project has `head == commit` and the indexed files have no uncommitted changes (checked with `git status --porcelain` on the view root, restricted to indexable paths). Otherwise the request fails with `commit_not_indexed` or `dirty_worktree`. The packet records `index: { mode: "view", viewId, generation }`. Because view IDs and generations are local, packets from two machines differ in this field only. See Open questions.
2. **Commit-pinned mode (future RFC).** An index built from the Git objects of a commit (`git ls-tree` / `git cat-file --batch`) rather than the working tree, keyed by `(projectIdentity, commit, indexerVersion)`. The packet records `index: { mode: "commit", commit, indexer: <version> }`, which is identical on every machine. This makes packets byte-identical across machines and supports arbitrary historical commits.

### Deterministic retrieval profile

Packs call the existing pipeline with a `deterministic` profile:

| Source of variation                         | In packs                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `Date.now()` age signal                     | disabled (age weight 0)                                                                      |
| Feedback adjustments                        | not loaded (`feedbackAdjustments: {}`); retrieval records no feedback                        |
| `SentRegistry`                              | not used                                                                                     |
| Embedding fusion                            | disabled in v1                                                                               |
| Proposed, stale, session and task knowledge | excluded                                                                                     |
| Expiry                                      | evaluated against the commit's committer timestamp, not the clock                            |
| Partial results                             | fail with `index_not_ready`; never return partial packets                                    |
| Learned-link and feedback writes            | suppressed: packs are read-only                                                              |
| Ranking ties                                | broken by `(score desc, path asc, startByte asc, chunkHash asc)`                             |
| Floating-point scores                       | rounded to a fixed precision (e.g. 1e-9) before sorting and stored as integers in the packet |
| Chunk rendering                             | `verbatim`: no `stripComments`, no config minification, no mini-snippets (see Item tiers)    |

The profile is a parameter of `RetrievalEngine.retrieve` and `compile`, not a fork of them, so improvements to ranking reach packs. Every change to the profile's effective behaviour bumps `engine.ranker`.

### Packet

```json
{
  "schema": "contextos.pack/v1",
  "request": { "…normalized request…" },
  "project": { "identity": "remote:v1:github.com/acme/api", "commit": "4d07286c…" },
  "engine": { "contextos": "1.6.0", "ranker": 1, "chunker": 4, "tokenizer": "gpt-tokenizer/<encoding>" },
  "index": { "mode": "view", "viewId": "…", "generation": 42 },
  "budget": { "tokens": 4000, "used": 3712 },
  "items": [
    {
      "kind": "chunk",
      "path": "src/auth/refresh.ts",
      "range": { "startByte": 1024, "endByte": 2310, "startLine": 40, "endLine": 78 },
      "blob": "<git blob id>",
      "fileSha256": "<sha256 of blob content>",
      "chunkHash": "<as recorded by the chunker>",
      "symbol": "rotateRefreshToken",
      "tier": "full",
      "reason": { "rank": 1, "score": 18250000000, "signals": ["identifier:rotateRefreshToken", "path:auth"] },
      "content": "…"
    }
  ],
  "knowledge": {
    "facts": [{ "id": "…", "content": "…", "scope": "project", "evidence": [{ "path": "…", "blob": "…", "fileSha256": "…", "chunkHash": "…" }] }],
    "links": [{ "id": "…", "source": "…", "target": "…", "type": "imports", "evidence": ["…"] }]
  },
  "omitted": { "candidates": 37, "byReason": { "budget": 30, "duplicate": 7 } },
  "digest": "sha256:<sha256 of canonicalJson(packet without digest)>"
}
```

- The packet is serialized with `canonicalJson` after `undefined` properties are removed (see Current behaviour): sorted keys, no insignificant whitespace, UTF-8, arrays in the order above. It contains no timestamps, latencies, session IDs or absolute paths.
- `range.startByte` and `endByte` are computed at pack time from the blob content and the chunk's line range, because byte offsets are not stored today. Whether to add them to the `chunks` table is an implementation choice.
- `content` can be omitted (`include.content: false`) to produce a reference-only packet; `budget.used` does not change (see Item tiers). `tier` is `full` or `ref`, never the compiler's `stub`.
- `reason.signals` uses the signal names already produced for `explain` output, so it is not a new vocabulary.
- Facts and links are included only if they are `verified`, visible at project or group scope, and **every** evidence item matches the commit: the blob at `path` in `commit` has SHA-256 `fileSha256` and contains a chunk with `chunkHash`. Records that fail are counted in `omitted.byReason.evidence`.

### Item tiers and what `pack verify` checks

Because compile output is not a literal source slice (see Motivation), a pack never embeds compiler-rendered text as `content`. Every item has one of two tiers, chosen by the deterministic profile's own selection step (rank order, then the budget), not by `compressChunks`:

- **`full`**: the chunk's complete verbatim range. `content`, when present, is exactly the blob bytes `[startByte, endByte)`, decoded as UTF-8. `pack verify` checks byte equality. The profile bypasses `stripComments`, `minifyConfigContent`, mini-snippets and the `(sent earlier, unchanged)` substitution.
- **`ref`**: a reference with no `content` field: `path`, `range`, `blob`, `fileSha256`, `chunkHash` and optional `symbol`. It stands in where a stub would. `pack verify` checks only that the path resolves to the blob at the commit, the hashes match, and the range lies within the blob. The human-readable stub label (`signature — path:lines`) is derived on demand by consumers and is not part of the packet.

Both tiers carry range and hashes, so a reference-only packet (`include.content: false`) is the same packet with `content` stripped from `full` items. It differs only in size, not in item selection or `budget.used`.

**`budget.used`** is defined independently of `include.content` and of what is serialized: it is the exact-tokenizer count of the concatenation, in item order, of

1. for each `full` item, `<path>:<startLine>-<endLine>\n` followed by the blob bytes of its range and a newline (read from the blob when `content` is absent);
2. for each `ref` item, the single line `<path>:<startLine>-<endLine> <symbol or "-">\n`;
3. for each fact and link, its `content` text (facts) or `<source> <type> <target>` (links), each followed by a newline.

This string is the `contextos.pack.render/v1` text, specified once in the schema documentation and implemented by one function shared by `pack` and `pack verify`. `budget.used` must be ≤ `budget.tokens`. With `include.content: false` the value is unchanged, because the budget bounds what a consumer would read after resolving the references, not the size of the JSON file. Selection uses this same count when filling the budget, so the profile never needs to trim rendered text afterwards.

### Offline validation

`contextos pack verify <packet.json> [--repo <path>]` needs only Git and the packet:

1. Validate the schema version and recompute `digest`.
2. For each item, read `git cat-file blob <blob>`, check that `path` at `commit` resolves to `blob`, check `fileSha256`, and check that the byte range lies within the blob. For `full` items the range's bytes must equal `content` when `content` is present. `ref` items are verified for bounds and hashes only.
3. For each fact or link, check every evidence entry against `commit` in the same way.
4. Recompute `budget.used` from the `contextos.pack.render/v1` text defined above (reading range bytes from the blobs, so reference-only packets verify too) and check that it equals the stored value and is ≤ `budget.tokens`.

It exits non-zero with a JSON report of failures. A small, dependency-light validator module is kept separate from the daemon so it can be reused in CI.

### Surfaces (all experimental)

| Surface | Form                                                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| CLI     | `contextos pack --project <p> --commit <sha> --query <q> --role <r> --budget <n> [--out file] [--no-content]` and `contextos pack verify` |
| MCP     | `ctx_pack` tool with the request object as input and the packet as JSON text (and structured content); annotated read-only                |
| HTTP    | none of its own; remote clients call `ctx_pack` over RFC 0002                                                                             |

## Data model / migration

- No schema changes are required for HEAD-view mode. Byte offsets and blob IDs are computed from Git at pack time.
- Optional cache: `~/.contextos/projects/<projectId>/packs/<digest-of-request+index>.json`, private files, size-capped with LRU eviction. It is safe to delete at any time.
- Commit-pinned views need their own storage and migration design (separate RFC).

## Compatibility & stability

- `get_context` and its output are unchanged. The deterministic profile is used only by packs.
- `contextos.pack/v1` is versioned independently of the package version. Breaking packet changes bump to `v2`, and `pack verify` keeps validating every older schema it has shipped.
- Determinism guarantee, stated in the documentation: same request, same ContextOS version and engine fields, and same index content give byte-identical packets. Different ContextOS versions may produce different packets and must say so through `engine.*`.
- `ctx_pack`, the CLI commands and the packet schema stay experimental until at least one release with commit-pinned mode.

## Security

- Packets contain source code. They follow the same confinement rules as `ctx_read_file` (workspace-root only, ignore rules respected) and inherit RFC 0003 bindings and scopes (`read`).
- `.env`-style files excluded by ignore rules are never packed. SECURITY.md's note that reads are confined but not filtered applies to packets as well.
- `pack verify` reads only Git objects and never executes repository code or hooks. Git runs with the same hardening as `ctx_execute` (`core.fsmonitor=false`, `--no-textconv`).
- The digest proves integrity, not origin. Signing packets is out of scope (see Open questions).

## Testing & acceptance

- **Golden packets:** for fixture repositories (`tests/fixtures`), pack a fixed set of requests and compare bytes with checked-in goldens.
- **Repeatability:** pack the same request twice in one process, in two processes, after a full reindex, and after `rate_chunk` and ordinary `get_context` calls (which write feedback). All must be byte-identical.
- **Clock independence:** run with a faked clock years ahead; packets are unchanged.
- **Order independence:** shuffle candidate order before ranking; packets are unchanged.
- **Cross-platform:** CI computes packet digests on Linux and macOS for the same fixture and compares them (commit-pinned mode, or a HEAD-view fixture with normalized `index` fields).
- **Validator mutation tests:** flipping a content byte of a `full` item, changing a blob ID, changing a range, editing a fact's evidence, or altering `budget.used` each make `pack verify` fail. A `ref` item with a wrong hash or an out-of-bounds range fails; the same packet with `content` stripped keeps the same `budget.used` and still verifies. A fixture whose query would trigger comment stripping, JSON minification and a mini-snippet in `get_context` yields only verbatim `full` and content-free `ref` items.
- **Evidence filter:** a fact whose evidence file changed after it was saved is excluded at the new commit and included at the old one.
- **Acceptance:** golden and repeatability tests pass on CI; `get_context` benchmarks (`scripts/bench`) are unchanged.

## Alternatives

1. **Make `get_context` deterministic.** Its session dedup, feedback learning and recency signals are deliberate token-saving features for interactive agents. A separate profile keeps both.
2. **Return only references, never content.** Smaller packets, but consumers would need repository access. Kept as `include.content: false`.
3. **Pack at HEAD only, without a commit input.** Simpler, but not reproducible after the next commit. The commit is the key input.
4. **Model-based summarization of packs.** Violates "no model calls in core". Consumers may summarize packets themselves.

## Open questions

1. In HEAD-view mode, should `index.viewId` and `generation` be kept out of the digest, so that packets from different machines at the same commit match, or should byte-identity be claimed only after commit-pinned views exist?
2. Is the `role` list (`implement`, `review`, `debug`, `test`, `explore`) right, and should users be able to define role tables in config?
3. Should embedding fusion ever be allowed in packs, for example with a pinned model hash and quantized scores?
4. Should packets be signable (for example with an SSH key through `git`-compatible signing) for use across trust boundaries?
5. Should the pack cache be shared with the RFC 0002 server so that remote clients benefit from it?
