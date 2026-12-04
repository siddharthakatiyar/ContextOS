# Stability & Versioning Policy

ContextOS follows [Semantic Versioning](https://semver.org/). This document defines what "stable" means for each public surface so you can depend on ContextOS in your daily workflow.

> Summary: from v1.0 onward, breaking changes to any surface below happen only in a **major** version bump, with a deprecation notice first where practical.

## Versioning

- **MAJOR** — backward-incompatible changes to a stable surface below.
- **MINOR** — new, backward-compatible functionality.
- **PATCH** — backward-compatible bug fixes.

From v1.0.0 onward, breaking changes to any stable surface happen only in a **major** version bump (v2.0), with a deprecation notice first where practical. Pre-1.0 (`0.x`) releases changed behavior in minor versions while the engine stabilized.

## Stable surfaces

### 1. CLI

The documented commands are stable: `init`, `reindex`, `serve`, `query`, `status`, `watch`, `visualize`, `clean`, `export`, `import`, `analytics`, `workspace`, `daemon`. Their names, core flags, and documented output will not change incompatibly within a major version.

### 2. MCP interface

The default registered MCP tools (`get_context`, `reindex_context`, `contextos_status`, `ctx_execute`, `ctx_read_file`, `ctx_expand`, `ctx_topics`, `ctx_remember`, `learn_fact`, `forget_fact`, `rate_chunk`, `ctx_symbol`, `get_neighbors`, and `get_symbol`) keep their names and input schemas within a major version. New optional parameters may be added in minor releases. Tools exposed only through `legacyTools` are deprecated compatibility surfaces and are not covered by this guarantee.

### 3. Configuration

Keys defined in [`config.schema.json`](config.schema.json) will not be removed or have their types changed within a major version. The reference defaults live in `src/config/defaults.ts`. Config is read from `.contextos/config.json` (repo) and `~/.contextos/config.json` (global).

### 4. On-disk database

The SQLite index is an **ephemeral, rebuildable** artifact — it is not a stable public interface. Schema migrations are applied automatically, and a corrupted index self-heals by rebuilding. Do not depend on the internal table layout.

### Experimental surfaces

New surfaces start experimental, per [`rfcs/README.md`](rfcs/README.md): they are documented in the CHANGELOG, may change in minor releases, and are not covered by the guarantees above until they have shipped and are listed here. Currently experimental:

- **Project identity and linking (RFC 0001):** `contextos project identity`, `project identity set|unset`, `project link`, `project unlink`, `--link` on `init` and `project add`, `project remove --purge --force`, `import --by-identity`, the `projectIdentity` export field, cross-clone visibility of project `user` decisions, and the `identity.autoLink` and `identity.remote` configuration keys. The additive `identity` field of `ctx_scope` follows the same stability.
- **Agent-managed groups:** the `ctx_maintain` `group_assign` action (`args: {group, add?, remove?}`) and its preview and result fields.
- **Per-model token budgets:** the optional `model` argument of `get_context`, `contextos query --model`, the `tokenBudget.model` configuration key, and the per-family margins in [`docs/TOKEN_BUDGETS.md`](docs/TOKEN_BUDGETS.md). Margins may be tuned in minor releases.
- **Tool-schema compatibility:** the `contextos tools schema` command (`--provider`, `--flat`, `--check`, `--legacy`), the flat schema variant and the per-provider rules in [`docs/TOOL_SCHEMA_COMPATIBILITY.md`](docs/TOOL_SCHEMA_COMPATIBILITY.md). Provider rules are tracked from their documentation and may change in minor releases.
- **Commit-pinned views (RFC 0006):** `contextos commit index|query|verify|list|remove`, the `projects/<id>/commits/<sha>/` on-disk layout and the per-chunk `commit`/`blobOid`/`chunkHash` fields they report. See [`docs/COMMIT_VIEWS.md`](docs/COMMIT_VIEWS.md).
- **Promote-on-merge:** `contextos task promote`, the `ctx_maintain` `task_promote` action (`args: {task_id, merge_commit}`) and its preview and result fields, `promoteOnMerge()`, and the drop reasons in [`docs/PROMOTE_ON_MERGE.md`](docs/PROMOTE_ON_MERGE.md). The choice of verification view (the registered view at the merge commit) may change once commit-pinned views can hold knowledge.
- **Context packs (RFC 0004):** `contextos pack` and `contextos pack verify`, the `contextos.pack.request/v1` and `contextos.pack/v1` documents, and the `engine.ranker` and render-text rules they depend on. Facts and links are empty until knowledge at a commit exists. See [`docs/CONTEXT_PACKS.md`](docs/CONTEXT_PACKS.md).
- **Byte-stable output:** the `deterministicOutput` configuration key and the guarantee described in [`docs/DETERMINISM.md`](docs/DETERMINISM.md).

## Deprecation policy

When a stable feature must change incompatibly:

1. It is marked deprecated in the release notes / `CHANGELOG.md` and kept working for at least one subsequent minor release where practical.
2. The removal ships in the next major version.

Security fixes may be exempt from the deprecation window when a vulnerability requires an immediate change.

## Reporting

- Bugs / behavior changes: open a GitHub issue.
- Security issues: see [`SECURITY.md`](SECURITY.md).
