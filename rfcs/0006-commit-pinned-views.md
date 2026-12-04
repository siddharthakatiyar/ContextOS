# RFC 0006: Commit-pinned views

- **Status:** Draft
- **Created:** 2026-12-05
- **Targets:** v1.5 (experimental)
- **Depends on:** none
- **Depended on by:** 0004 (deterministic context packs, commit-pinned mode)

## Summary

Let a project be indexed and queried at an exact commit SHA, in addition to a branch or worktree HEAD. A **commit view** is built from the Git objects of that commit, never from a checkout, and is immutable: the same commit always yields the same indexed bytes. Every retrieved chunk can be reported with its commit, path, line range, Git blob ID and chunk hash, and the whole view can be re-verified against Git. This RFC ships the minimal useful version: a separate store, an indexing path that reads blobs, and an experimental `contextos commit` command group. Knowledge (facts and links) at a commit, an MCP surface and daemon integration are deferred.

## Motivation

### Current behaviour (verified)

- A view is one branch or worktree checkout. `WorkspaceRegistry.upsertWorktree` records a `repositories` row per `(worktree, branch_key)`, where the key is the branch name, `detached:<head>` or `working` (`src/core/workspace/registry.ts`, `branchKey`). Its database is `projects/<projectId>/views/<viewId>/index.db` (`viewDatabasePath`, `src/core/workspace/storage-paths.ts`).
- `BackgroundIndexer.runFullIndex` and `Indexer.indexFile` read files from the working tree (`discoverRepoFiles`, `fs.readFileSync`), including uncommitted edits. The `head` stored with a view is informational; the indexed bytes are whatever is on disk.
- Evidence is `{ ref, viewId, projectId, file, fileHash, chunkHash, generation }` and is re-verified by re-reading the file under the view's `rootPath` (`src/core/knowledge/graph-store.ts`).
- Retrieval goes through `WorkspaceRuntime.get(source)`, which opens a repository runtime with a lease, a watcher and checkout-identity checks (`src/core/workspace/runtime.ts`). All of that assumes a live checkout.

### Consequences

A caller that has pinned a base commit (a PR review, CI, an orchestrator handing a worker an exact `base_sha`) cannot ask "what did the code say at this commit". Answers depend on which branch happens to be checked out and on uncommitted changes, so they are not reproducible and cannot be checked against the bytes a worker sees.

### Guardrails served

1. **Accurate retrieval**: context matches the commit under review, not a moving checkout.
2. **Evidence-verified**: chunks carry blob IDs and the view re-verifies against Git.
   2, 6. **Local, deterministic**: only `git` and the existing indexer; no model calls, no service.
3. **Opt-in**: nothing changes unless `contextos commit` is used.

## Detailed design

- **Resolution.** A revision is resolved with `git rev-parse --verify <rev>^{commit}` to a full SHA (SHA-1 or SHA-256) and pinned to it. Revisions starting with `-` are rejected. The SHA, not the input, names the view.
- **Store.** `projects/<projectId>/commits/<sha>/index.db`, beside and never inside `views/`, so registry reconciliation, watchers, `clean` and every existing code path ignore it. It is an ordinary ContextOS index database (same schema and migrations) plus a `commit_view_files(path, blob_oid, size, file_hash)` table and `repository_metadata` keys `commit_sha`, `commit_tree`, `indexer_version`, `indexed_at` and `commit_view_complete`.
- **Reading blobs from Git objects.** `git ls-tree -r -z --long <sha>` lists regular-file blobs (symlinks and submodules are skipped); one `git cat-file --batch` process streams their bytes. No checkout, no `git worktree add`, no working-tree read. Root `.gitignore` and `.contextosignore` come from the commit's own blobs.
- **Same indexing pipeline.** `Indexer.indexContent` is the existing per-file pipeline (parse, chunk, relationships, embeddings) taking content instead of reading a path, so chunking is identical to a working-tree index of the same bytes. Chunks are stored under the virtual path `<root>/<relative path>`; the real file is never opened.
- **Immutability and reuse.** A complete view with the current `INDEXER_VERSION` is reused. An incomplete one (interrupted) is rebuilt; an older indexer version is rebuilt on the next `index`.
- **Provenance per chunk.** Queries return `{ commit, path, startLine, endLine, blobOid, chunkHash, score }` for each chunk. `blobOid` is what `git rev-parse <commit>:<path>` returns; `chunkHash` is the stored chunk hash. RFC 0004 can build its packet records from these without a second lookup.
- **Verification.** `contextos commit verify` re-reads each indexed blob from Git, checks that the recorded blob ID is the commit's blob for that path, and recomputes the file content hash against the stored one.
- **CLI (experimental).** `contextos commit index|query|verify|list|remove`, project from the current directory or `--project`.
- **Configuration.** Indexing patterns, ignore patterns and size limits come from the configuration of the checkout that is registered, as for any view, not from the commit's `.contextos/config.json`. This keeps the index options stable across a project's views; a per-commit configuration is deferred.

## Data model / migration

No existing table, column or file changes. New state is one database per pinned commit in a new directory. A project removed with `--purge` already deletes `projects/<id>/`, which includes `commits/`. Older ContextOS versions ignore the directory. A pinned view written by an older `INDEXER_VERSION` is rebuilt when next indexed. Covered by `tests/commit-view/commit-view.test.ts` (reuse, rebuild on older version, interrupted index, no change to existing view files).

## Compatibility & stability

Everything is new and experimental: the `commit` command group and the on-disk layout may change in minor releases. No stable surface changes. The MCP tool schemas are unchanged.

## Security

Revisions are passed after `--end-of-options` and rejected if they start with `-`. Git runs with `core.fsmonitor=false`, no pager and no prompts. The view path is built only from a validated hex SHA and a validated project ID. File content never executes. The built-in safety ignore rules (keys, `.env`, tokens, ...) apply to commit views as to any other.

## Testing & acceptance

Acceptance: "queries at an exact commit". Tests index two commits whose content differs and a working tree that matches neither, then check that each query sees only its commit's bytes; that blob IDs equal `git rev-parse <commit>:<path>`; that the repository status and HEAD are unchanged; that `verify` detects tampering; and the migration cases above.

## Alternatives

- **Check out a temporary worktree and index it.** Reuses everything, but costs disk and time, and tempts reading the working tree. Rejected: the requirement is to match Git's bytes, and blobs are already there.
- **Register commit views as `repositories` rows.** Gives MCP and daemon integration for free but pulls in leases, watchers and branch cleanup that assume a live checkout, and changes a registry schema. Deferred until those assumptions are made optional.
- **Add `commit` to `get_context` now.** Changes a stable tool's schema (additively) before the semantics for knowledge at a commit are settled. Deferred.

## Open questions

- Knowledge at a commit: should facts and links be evidenced against a commit view (`viewId` = commit view, file hash = blob content), and how should promote-on-merge use that?
- How should `get_context`/`ctx_scope` select a commit view (a `commit` argument, or a view ID)?
- Retention: automatic eviction of old commit views.
- Per-commit configuration read from the commit's `.contextos/config.json`.
- Incremental indexing of a child commit from a parent's view using tree diffs.
