# Commit-pinned views (experimental)

A commit-pinned view answers "what did the code say at this exact commit?" It is built from the commit's Git objects, not from a checkout, so branch switches and uncommitted edits cannot change it. Design: [RFC 0006](../rfcs/0006-commit-pinned-views.md). The commands below are experimental and may change in minor releases.

```bash
contextos commit index <rev>            # resolve to a full SHA and index that tree (reused if already complete)
contextos commit query <rev> "<prompt>" --json
contextos commit verify <rev>           # re-read blobs from Git, confirm the index matches
contextos commit list
contextos commit remove <rev>
```

Run them inside a registered project, or pass `--project <name>`. `<rev>` may be a SHA, an abbreviation or any revision that resolves to a commit; the view is named by the full SHA.

## What a query returns

`--json` returns the compiled `context` plus a `chunks` array. Each entry is:

| Field                  | Meaning                                                   |
| ---------------------- | --------------------------------------------------------- |
| `commit`               | Full commit SHA the view is pinned to                     |
| `path`                 | Repository-relative path                                  |
| `startLine`, `endLine` | Line range of the chunk                                   |
| `blobOid`              | Git blob ID of the file (`git rev-parse <commit>:<path>`) |
| `chunkHash`            | Hash of the chunk content in the index                    |
| `id`, `score`          | Qualified chunk reference and retrieval score             |

A consumer that pinned a base commit can check each `blobOid` against Git without ContextOS.

## Behaviour and limits

- Content is read with `git ls-tree` and `git cat-file --batch`. The working tree, the checked-out branch and uncommitted changes are never read.
- Only regular-file blobs are indexed. Symlinks and submodules are skipped. The configured `indexablePatterns`, `ignorePatterns` and size limits apply; the root `.gitignore` and `.contextosignore` are those of the commit. Configuration itself comes from the registered checkout, not from the commit.
- A view is immutable. `commit index` on a complete view does nothing unless `--force` is passed or the indexer version changed. Indexing builds into a temporary database beside the view and renames it into place when complete, so a failed or interrupted build (including `--force`) leaves any existing view untouched, and a partially built view is never visible. `query`, `verify` and `list` open the view read-only.
- Views are stored in `~/.contextos/projects/<id>/commits/<sha>/index.db`, separate from branch and worktree views. They are rebuildable and safe to delete.
- Context packs ([CONTEXT_PACKS.md](CONTEXT_PACKS.md)) are built on these views.
- Not yet available: facts and links at a commit, `get_context`/MCP selection of a commit, automatic eviction and incremental indexing from a parent commit.
