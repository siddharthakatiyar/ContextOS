# Context packs (experimental)

A context pack is a closed JSON packet that lists exactly which byte ranges of which Git blobs were selected for a query at one commit, and why. For the same request, ContextOS version and configuration the packet is byte-identical, and anyone can re-check it against Git without ContextOS. Design: [RFC 0004](../rfcs/0004-deterministic-context-packs.md); schema: [`contracts/context-pack.v1.json`](../contracts/context-pack.v1.json). The commands below are experimental and may change in minor releases.

```bash
contextos pack request.json > packet.json     # or: contextos pack < request.json
contextos pack verify packet.json --repo /path/to/checkout
```

The request (`contextos.pack.request/v1`) is `{schema, project, commit, query, role, budget: {tokens}, include: {facts, links, content}}`. `project` is a canonical identity (`contextos project identity`) or a local selector, `commit` is a full 40- or 64-character object ID, and `role` is one of `implement`, `review`, `debug`, `test`, `explore`. `pack` indexes the commit into a [commit-pinned view](COMMIT_VIEWS.md) first when it is missing, then retrieves from it. It makes no model calls. Errors are printed as `{"error": {"code", "message"}}` with exit code 1.

## The packet

Each item carries `path`, `range` (`startByte`/`endByte` and `startLine`/`endLine`), `blob` (the Git blob ID at the commit), `fileSha256`, `chunkHash`, an optional `symbol`, a `tier` and a `reason` (`rank`, `score` as an integer at 1e-9 precision, and `signals`).

- `full` items are the chunk's verbatim lines. `content`, when present, is exactly the blob bytes of the range. `include.content: false` strips `content` and changes nothing else: the same selection and the same `budget.used`.
- `ref` items have no `content`. An item that does not fit the budget as a `full` range is kept as a `ref` when that fits.
- `budget.used` is the exact `gpt-tokenizer` (`o200k_base`) count of the `contextos.pack.render/v1` text (see the schema), and is never above `budget.tokens`. If the tokenizer cannot be loaded, `pack` fails; it never falls back to the heuristic estimate.
- `omitted` counts candidates left out for the budget or as duplicates (a chunk already covered by a higher-ranked range of the same file).
- `digest` is `sha256:` of the canonical JSON of the packet without `digest`. Packets are serialized as canonical JSON (sorted keys, no whitespace, UTF-8, one trailing newline) with no timestamps, durations, session IDs, view IDs or absolute paths.

## Determinism

Same request, same ContextOS version (`engine.*`), same indexer version and same configuration give the same bytes: on repeated runs, after `contextos commit index --force`, when the clock moves, and under a different state directory or project ID. Retrieval runs a deterministic profile: no feedback adjustments, no recency signal, no embeddings, no session state and no writes; the view is opened read-only; ranking ties break by `(score, path, startByte, chunkHash)`. The retrieval configuration of the registered checkout still applies (for example graph expansion limits), so two checkouts with different configuration can produce different packets; `engine.ranker` is bumped whenever the profile's effective behaviour changes.

`chunkHash` is the hash the chunker recorded. For most chunks it equals the SHA-256 of the item's byte range; some chunk kinds (for example summaries of large symbols) hash different text, so `pack verify` does not require the two to match.

## `contextos pack verify`

`pack verify <packet> --repo <path>` needs only the packet and a Git checkout (or bare repository) containing the commit. It reads Git objects only (`git ls-tree`, `git cat-file --batch`) and never executes repository code. It exits 1 with a JSON report (`{ok, commit, checked, failures: [{code, at, message}]}`) unless every check passes:

- the bytes are the canonical serialization and the schema is satisfied (unknown fields are failures);
- `digest` matches the body, and `request`, `project`, `index` and `budget.tokens` agree;
- every item's `path` is a regular file at the commit whose blob ID is `blob` and whose SHA-256 is `fileSha256`; the range lies inside the blob on line boundaries, its line numbers match its bytes, and `content` (when present) equals the range bytes;
- `reason.rank` is the item's position, and `omitted.candidates` equals items plus omitted;
- `budget.used` equals the recount of the render text read from the blobs, and is within `budget.tokens`.

Anything it cannot confirm is a failure: a packet with an index mode other than `commit`, a tokenizer other than `o200k_base`, or a missing commit is rejected. The library exports the same checks (`verifyPacket`, `verifyPacketText`, `verifyPacketFile` from `src/core/pack`).

## Limits and deferred work

- **Facts and links are always empty.** RFC 0006 defers knowledge at a commit: saved evidence is recorded against a view's indexed file hash, not a portable blob hash, so it cannot be verified at an arbitrary commit. `include.facts` and `include.links` are accepted and the sections are returned empty (`omitted.byReason.evidence` is absent). Nothing is guessed. `pack verify` refuses any fact or link whose chunk containment it cannot check offline (`evidence_unverifiable`).
- Reference items are verified for path, blob, hashes and bounds, as in the RFC; a reference cannot prove which chunk it names beyond its line-aligned range.
- Only commit-pinned mode (`index.mode: "commit"`) is produced. The HEAD-view mode in the RFC is not implemented.
- No MCP `ctx_pack` tool and no result cache yet. Role tables are fixed and minimal (path-class weights: tests, docs, configuration); they are not user-configurable.
- `engine.chunker` currently carries the indexer version, as there is no separate chunker version.
