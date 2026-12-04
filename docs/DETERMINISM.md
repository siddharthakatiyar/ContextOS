# Byte-stable output

For the same inputs, ContextOS returns byte-identical result text. This page states what the inputs are, what is guaranteed, and where the guarantee stops.

## The guarantee

Given the same **index state** (the indexed commit and working tree, plus the saved knowledge in the state directory), the same **tool arguments** (query, scope selectors, `max_tokens`, `tier`, `output_format`, `layers`, `explain`) and the same **configuration**, `get_context`, `ctx_scope`, `ctx_links`, `ctx_trace`, `ctx_review`, `ctx_impact`, `ctx_symbol`, `ctx_topics`, `ctx_read_file` and `ctx_expand` return the same bytes, across repeated calls and across a daemon restart.

What this rests on:

- **Ordering.** Every ranking and packing sort ends in an explicit tie-breaker (chunk or record ID), so equal scores never fall back to input order.
- **No clock in rankings.** The recency signal in scoring is measured against the newest candidate chunk, not the wall clock, so ranking does not drift as time passes.
- **No volatile values in bodies.** Result bodies contain no timestamps, durations or per-call random IDs. Timing is kept out of the response (it is recorded in the prompt log only).
- **Canonical JSON.** Where a tool emits JSON (the text body and `structuredContent` of `ctx_*` knowledge tools, `ctx_impact`, `ctx_maintain`, and `get_context`'s `structuredContent`), object keys are sorted at every depth and `undefined` properties are dropped. Array order is meaningful and preserved.

## `deterministicOutput`

Two features make a result depend on history instead of on the index. They are useful, so they stay on by default, and `deterministicOutput: true` turns them off:

| Behavior                                                                                             | Default                                                                                         | With `deterministicOutput: true`                       |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Persisted feedback (including implicit feedback when you read a retrieved file with `ctx_read_file`) | Adjusts chunk scores in later retrievals                                                        | Ignored                                                |
| Per-session "already sent" dedup                                                                     | A chunk body sent earlier in the same session is replaced with `(sent earlier, unchanged)`      | Disabled; every response is self-contained             |
| Import learning on read                                                                              | The first retrieval can save exact local file-import links, which later retrievals then include | Retrieval does not write; no links are learned on read |

Set it in `~/.contextos/config.json` or a project config: `{ "deterministicOutput": true }`. Without it, output is stable between calls only while that history is unchanged. For example, the first `get_context` on a group can save import links, and a later identical call then differs.

## Limits

The guarantee does **not** cover:

- **A changed index or knowledge state.** Editing files, reindexing, saving or forgetting knowledge, a changed `HEAD`, or knowledge that expires between two calls changes the answer. That is the purpose of the tools.
- **IDs minted per installation.** Project, view and worktree IDs (and therefore the `contextos:<view>:chunk:<id>` references in results) are generated when a project is registered. Two machines that registered the same repository get different IDs, so their bytes differ even for the same commit. Within one state directory they are stable across restarts.
- **Embedding fusion.** Embedding retrieval is off by default. When enabled (`embeddingsRetrieval`), results depend on the local ONNX model and are not guaranteed bit-identical across CPUs or runtime builds.
- **Model hints.** The same `model` hint (or `tokenBudget.model`) gives the same bytes, but different hints can pack differently by design. See [TOKEN_BUDGETS.md](TOKEN_BUDGETS.md).
- **Tokenizer fallback.** Token budgets use `gpt-tokenizer` when it loads and a heuristic otherwise, so a host where the tokenizer fails to load can pack differently.
- **Partial results.** If a view is unavailable, the response is marked `partial` and names the unavailable sources.
- **Absolute paths.** Some results include the checkout's absolute path. Different checkout locations produce different bytes.
- **Status and tooling output.** `contextos_status`, `get_status`, `reindex_context`, `ctx_execute` and `ctx_maintain` report live state (ages, durations, command output) and are outside the guarantee. `ctx_maintain` confirmation tokens are random by design.
- **The 30-second `get_context` cache** only returns an earlier result unchanged; it never makes output less stable.

## Test

`tests/mcp/deterministic-output.test.ts` runs the same queries repeatedly against a fresh daemon-equivalent runtime and server (a restart), with the clock moved by more than a year, and asserts identical bytes. With `deterministicOutput` it also checks independence from feedback and from the order of calls in a session.
