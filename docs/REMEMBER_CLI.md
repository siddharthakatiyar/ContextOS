# `contextos remember`: propose a fact from the command line

Agents and tools that do not speak MCP (a Slack coordinator, a CI job, a script) can propose a fact for human review:

```bash
contextos remember --project <name|path|id> [--view <view-id>] [--level project|view] \
  --category lesson --text "..." --proposed \
  --author <who> --task-id <id> [--model <model>] \
  [--evidence <view>:chunk:<id> ...] --json
```

The text may also be piped on standard input instead of `--text`. `--project` defaults to the project in the current directory; `--view` selects an exact branch or worktree view id instead (use one of the two); the fact is written to precisely that checkout, and an unknown id, a project name or a path is rejected rather than mapped to the current checkout. Scope is `project` by default (`--level view` binds the fact to that single view). Group scope is not available: a human promotes with `contextos review promote`.

`--author`, `--task-id` and `--model` default to `CONTEXTOS_AUTHOR`, `CONTEXTOS_TASK_ID` and `CONTEXTOS_MODEL`. Output with `--json`:

```json
{ "id": "…", "status": "proposed", "provenance": "agent", "disposition": "proposed", "existing": false, "scope": "project", "scopeId": "…", "viewId": "…", "projectId": "…", "evidence": 0, "author": "…", "taskId": "…" }
```

Errors exit 1 (with `{"error": "…"}` under `--json`).

## The review rule (cannot be bypassed)

- The command requires `--proposed` and has no way to write a verified fact.
- It stores the fact with provenance `agent`. `GraphStore.remember` forces every `agent` fact to status `proposed`, whatever status the caller passes, so this holds for any code path, not just the CLI. `ctx_remember` cannot create `agent` facts (its provenance is `code` or `user`).
- Evidence is **optional**. `code` facts still require evidence; `user` provenance is still only for an explicit user decision. An evidence-free `agent` fact is allowed precisely because it can only ever be a proposal.
- Evidence, when given, is validated like `ctx_remember`: it must be a chunk in the selected view and is captured against that view's current index generation. A proposal with evidence is still proposed.
- Only an explicit review accept (`contextos review accept <id>`, `review promote --accept`, or the equivalent `ctx_review` action, which needs `CONTEXTOS_ALLOW_AGENT_REVIEW=1`) verifies it. Evidence going stale and valid again does **not**: the freshness sweep restores an unreviewed proposal to `proposed` (it records `staleFrom: proposed` when the proposal goes stale). `review reject` deletes it, `task rollback <task-id>` removes everything a task proposed.
- Trust boundary: the guarantee is that no *write* command or background process verifies an agent fact. Whoever can run the local `contextos review` CLI (or has the daemon opt-in) can accept any proposal, including their own; there is no human-identity check.
- Evidence-free agent facts cannot be promoted by `task promote`/`review promote` (promotion requires evidence); a human accepts them in place. `task promote` reports a pending CLI proposal as skipped (`proposal still needs review`), not as already promoted.
- Duplicates are first-writer-wins. Proposing text that matches any existing record (pending, accepted, or a user decision) in the same scope returns that record unchanged (`"existing": true`, `"disposition": "existing"`, with its stored `status`). Its task, author, model and evidence are those of the first proposer. Consequently `task rollback` of the first task removes it, and rollback of a later task that proposed the same text finds nothing to remove. The read, the decision and the write happen in one SQLite write transaction, so concurrent writers and a concurrent review accept cannot overwrite each other.
- Text from standard input or `--text` is limited to 16 KiB.

## Export and import

An accepted agent fact is exported with status `verified` and the `verifiedAt` stamp that only a review accept writes. On ordinary import (`contextos import`) an agent fact stays accepted only if the archive carries both; a pending proposal, or an archive claiming `verified` without a stamp, is imported as `proposed`. Like the existing `user` provenance label, the archive is trusted as a whole; use a trusted source. An accepted agent fact promoted to group scope imports normally; an unaccepted group-scope agent fact is refused. If the destination already has a record with the same text, import leaves it untouched (same id, status and timestamps). `import --by-identity` still skips agent facts.

## How it runs

Like `review` and `task`, it opens the ContextOS home directly (SQLite with a busy timeout), so it works whether or not a daemon is running; the daemon sees the change through the graph revision counter. Tests use a temporary home.
