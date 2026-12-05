# `contextos remember`: propose a fact from the command line

Agents and tools that do not speak MCP (a Slack coordinator, a CI job, a script) can propose a fact for human review:

```bash
contextos remember --project <name|path|id> [--view <view-id>] [--level project|view] \
  --category lesson --text "..." --proposed \
  --author <who> --task-id <id> [--model <model>] \
  [--evidence <view>:chunk:<id> ...] --json
```

The text may also be piped on standard input instead of `--text`. `--project` defaults to the project in the current directory; `--view` selects an exact branch or worktree view instead (use one of the two). Scope is `project` by default (`--level view` binds the fact to that single view). Group scope is not available: a human promotes with `contextos review promote`.

`--author`, `--task-id` and `--model` default to `CONTEXTOS_AUTHOR`, `CONTEXTOS_TASK_ID` and `CONTEXTOS_MODEL`. Output with `--json`:

```json
{ "id": "…", "status": "proposed", "existing": false, "scope": "project", "scopeId": "…", "viewId": "…", "projectId": "…", "evidence": 0, "author": "…", "taskId": "…" }
```

Errors exit 1 (with `{"error": "…"}` under `--json`).

## The review rule (cannot be bypassed)

- The command requires `--proposed` and has no way to write a verified fact.
- It stores the fact with provenance `agent`. `GraphStore.remember` forces every `agent` fact to status `proposed`, whatever status the caller passes, so this holds for any code path, not just the CLI. `ctx_remember` cannot create `agent` facts (its provenance is `code` or `user`).
- Evidence is **optional**. `code` facts still require evidence; `user` provenance is still only for an explicit user decision. An evidence-free `agent` fact is allowed precisely because it can only ever be a proposal.
- Evidence, when given, is validated like `ctx_remember`: it must be a chunk in the selected view and is captured against that view's current index generation. A proposal with evidence is still proposed.
- Only `contextos review accept <id>` (or `ctx_review`, which needs `CONTEXTOS_ALLOW_AGENT_REVIEW=1`) verifies it. `review reject` deletes it, `task rollback <task-id>` removes everything a task proposed.
- Evidence-free agent facts cannot be promoted by `task promote`/`review promote` (promotion requires evidence); a human accepts them in place.
- A proposal never replaces knowledge that is already accepted or a user decision with the same text: the existing record is returned (`"existing": true`). Re-proposing the same pending text is idempotent.

## How it runs

Like `review` and `task`, it opens the ContextOS home directly (SQLite with a busy timeout), so it works whether or not a daemon is running; the daemon sees the change through the graph revision counter. Tests use a temporary home.
