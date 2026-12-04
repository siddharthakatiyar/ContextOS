# Promote-on-merge (experimental)

Workers (human or agent) that run under a task ID save what they learn as facts and links in the namespace `task:<id>`. Those records are private to the task and expire. Promote-on-merge turns the ones that are still true after the work was merged into shared project knowledge.

```bash
contextos task promote <task-id> --merge-commit <rev>            # preview (verify and report, no writes)
contextos task promote <task-id> --merge-commit <rev> --yes      # promote what verifies
contextos task promote <task-id> --merge-commit <rev> --json
```

`--scope view:<id>|project:<name>|<repo>` selects the project (default: the view in the current directory). Agents use `ctx_maintain(action="task_promote", args={"task_id":"...","merge_commit":"<sha>"})`. In code: `promoteOnMerge()` from `src/core/knowledge/promote-on-merge.ts`.

## What it does

1. Resolves `--merge-commit` to a full SHA and finds the **target view**: the registered, ready view of the project whose `HEAD` is exactly that commit. Several matches need `--scope view:<id>`; none is an error that says to check the commit out and index it.
2. For each fact and link of the task, re-checks every piece of evidence in the target view: the same file path must exist there and hold a chunk with the same chunk hash (hashes of the `File Structure` summary chunk use the repo-relative path, so they match across checkouts once the file has been indexed by a version that includes this change) (and the same section and symbol when several chunks in a file share a hash). It then captures fresh evidence from the target view.
3. Promotes what verifies: namespace `project`, scope `project`, status `verified`, no expiry, evidence re-anchored on the target view (link endpoints too). `taskId`, `author` and `model` are kept.
4. Reports the rest. Nothing is deleted: dropped records stay in the task namespace, where they expire or can be rolled back.

The report lists `promoted`, `dropped` (with a reason), `skipped` and a count of `alreadyPromoted`.

| Dropped reason                                                                            | Meaning                                                                                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `file deleted`                                                                            | The evidence file is not in the merged view.                                                          |
| `content changed`                                                                         | The file exists but no chunk has the evidence's hash (the code the claim rests on changed).           |
| `ambiguous evidence`                                                                      | Several chunks match and the section/symbol does not pick one.                                        |
| `evidence view unavailable`, `evidence outside target project`, `evidence not verifiable` | The task view is gone, belongs to another project, or the target view could not capture the evidence. |
| `stale`, `expired`                                                                        | Already stale, or expired longer ago than the grace window (see [Task expiry](#task-expiry)).      |
| `conflicts with existing knowledge`, `promotion refused`                                  | An equal project record exists, or `promoteKnowledge` refused it.                                     |

Skipped, never touched: `user` decisions, group-scope records ("needs a human") and non-graph records (legacy facts, session notes).

## Task expiry

Task records expire 24 hours after they are written by default (`knowledge.sessionTtlHours`), which is often shorter than a review. Expired records are hidden from retrieval and listings immediately, but promote-on-merge still considers records that expired up to **7 days (168 hours)** ago: every record is re-verified against the merge commit anyway, and a promoted record gets no expiry. To match, the expiry sweep keeps expired `task:` records for the same 168 hours before deleting them (other expired records are deleted as before). Older records are dropped as `expired`. `contextos task promote --expired-grace-hours <n>` (or `expiredGraceHours` in the API) narrows the window; `0` restores strict behaviour, and values above 168 add nothing because the sweep has deleted those records. To keep records visible to retrieval for longer, raise `knowledge.sessionTtlHours`.

## Safety rules

- **Project scope only.** Nothing is promoted to `group` scope and nothing becomes a `user` decision; both need a human (`contextos review promote --to group`, `ctx_remember` with `provenance: "user"`).
- **Dry run first.** The CLI previews unless `--yes` is given; `--dry-run` forces the preview. The preview makes no writes (the graph revision is unchanged).
- **Idempotent.** A re-run promotes nothing new (`alreadyPromoted` counts the earlier result) and writes nothing.
- **Per-record atomicity.** Each record is promoted in its own transaction, so one conflict drops that record without blocking the others.

## Review mode and agent permissions

- The CLI is a human action, like `contextos review promote`: it needs no environment flag. It promotes `proposed` records (what review mode produces) and `verified` ones, writing `accept` and `promote` audit entries attributed to the current user.
- `ctx_maintain task_promote` is a **destructive** action. It follows the usual flow: a call without `confirm_token` returns a dry-run preview and a one-use `confirmToken`; repeat the identical call with the token after a person approves. The token proves the preview is current; it does not prove approval.
- Because it accepts `proposed` knowledge into shared scope, `task_promote` is **refused unless the daemon runs with `CONTEXTOS_ALLOW_AGENT_REVIEW=1`**, the same gate as `ctx_review` `accept`/`promote`. The preview works without the flag and says `promotionAllowed: false`. It is also refused when maintenance mutations are disabled (`CONTEXTOS_MAINTENANCE_READONLY=1` or `maintenance.allowAgentMutations=false`). Clients cannot grant the flag.
- If the task's records changed between preview and confirmation, the confirmation fails with a fresh preview and token.

## Which view is verified against

Verification uses **the branch or worktree view whose HEAD is the merge commit**, not a commit-pinned view. Commit-pinned views ([COMMIT_VIEWS.md](COMMIT_VIEWS.md)) are immutable and independent of the checkout, which would be the cleaner target, but they are not registered views, so evidence cannot be anchored on them yet ("facts and links at a commit" is not available). Promoted knowledge has to point at a durable registered view, so the merged view is used. When commit-pinned knowledge exists this can switch to verifying against the pinned view. Until then:

- The merge commit must be checked out and indexed in a registered checkout (usually the main branch after pull) at the time you run the command. A later commit on top is not accepted.
- The task's own view must still be registered. If the worktree was removed first, its records are not visible to the project scope and are not promoted.

## Limits

- Evidence matches by chunk hash. `File Structure` summary chunks embed the absolute file path, so evidence anchored on them never matches in another checkout and is dropped as `content changed`; evidence on code or config chunks matches.
- A claim whose evidence is unchanged is promoted even if other parts of the file changed.
- Hash equality shows that the code the claim cites is intact; it does not re-judge the claim itself. Promotion is evidence-verified, not human-reviewed.

## Rollback after promotion

Promoted records keep their `taskId`, so `contextos task rollback <task-id>` (or `ctx_maintain task_rollback`) after a revert removes them together with the task's remaining records. User decisions are still preserved.
