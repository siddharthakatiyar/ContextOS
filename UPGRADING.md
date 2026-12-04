# Upgrading ContextOS

## Unreleased (promote-on-merge follow-ups)

No schema migration. Two behaviour changes:

- **`File Structure` chunk hashes are now checkout-independent.** The hash (and the displayed `File: ...` line) used the absolute file path; it now uses the repo-relative path. Unchanged files keep their old hash until they are next indexed (edited, or `contextos reindex`), so nothing is rewritten on upgrade and nothing crashes. Evidence anchored on a `File Structure` chunk (for example file-level import links) goes stale once, when its file is reindexed, and is then reported by `contextos verify` like any other changed evidence; re-save it if you still need it. Evidence on symbol and whole-file chunks is unaffected. Until both checkouts are reindexed, promote-on-merge keeps dropping `File Structure` evidence as `content changed`.
- **Expired task records are kept for 7 days.** The expiry sweep no longer deletes expired `task:` records until 168 hours after they expire (they stay hidden from retrieval), so promote-on-merge can still promote them. Other expired records are deleted as before.

## Unreleased (commit-pinned views, experimental)

No migration. Commit-pinned views are opt-in (`contextos commit index <rev>`) and stored in a new `projects/<id>/commits/<sha>/index.db`, separate from branch and worktree views, so existing indexes, the registry and knowledge are untouched. Older versions ignore the directory. To free the space, run `contextos commit remove <rev>` or delete the `commits/` directory; they are rebuildable from Git.

## Unreleased (byte-stable output)

No migration. Two small, intentional output differences: `get_context` ranking uses recency relative to the newest candidate chunk rather than the current time, so results can order slightly differently than before (and no longer drift with the clock), and the JSON emitted by `ctx_*` tools now has alphabetically sorted keys. Tool input schemas are unchanged and the JSON content is the same; only key order differs, so clients that parse JSON are unaffected. To also make results independent of feedback and session history, set `deterministicOutput: true`; see [docs/DETERMINISM.md](docs/DETERMINISM.md).

## Unreleased (project identity, experimental)

The registry (`~/.contextos/registry.db`) gains two additive tables, `project_identities` and `project_links`, the first time the new version opens it. If the registry already has projects, ContextOS takes an online backup in `pre-migration-backups/` first (once; guarded by the `identities_migrated` marker) and records each project's existing path-based identity. Opening the registry runs no Git commands. The first reconcile after upgrading re-checks each project once (the discovery fingerprint now includes `<git-common-dir>/config`) and records its identity remote; `git remote add`, `set-url` and `remove` are picked up the same way.

Nothing is shared or merged automatically. Clones of one repository get the same canonical identity but stay separate projects until you run `contextos project link <project> <other>` (or pass `--link` to `contextos init` / `contextos project add`). A second clone that shares an identity and a directory name with an existing project is now registered as `<name>-2` instead of failing, and `init`, `project add` and `contextos status` print the link command. If you want clones to be linked as they are registered, set `identity.autoLink` to `true` in `~/.contextos/config.json`; it is ignored anywhere else. Use `contextos project identity set <project> <value>` when two clones use different remote spellings or hosts. Existing links are kept if a remote later changes or disappears; `contextos project identity` reports the mismatch and `contextos project unlink` removes a link.

**Linked clones share project decisions.** Once clones are linked, project-scope `user` decisions saved in one clone appear in the others. A decision that carries source evidence is checked against the reading clone's own files and disappears there (use `include_stale` to see it) once the file differs from the one the decision was recorded against; nothing is rewritten in the writing clone. Decisions without evidence are always shared. `code`-provenance facts and verified links are not shared across clones. `contextos project remove --purge` on a linked project moves its evidence-free decisions to a surviving linked clone and refuses to delete evidence-bearing ones without `--force`. No new database tables or columns are added by this behaviour, so the downgrade notes below still apply: older versions simply treat each clone's decisions independently.

**Downgrading** is safe. Older versions ignore both tables, so linked projects behave as independent projects again and no views or knowledge are lost. Both tables use `ON DELETE CASCADE`, so `contextos project remove --purge` on an older version still succeeds and removes the project's identity and link rows. When you upgrade again, projects created in the meantime are recognized automatically.

## 1.3.1

Reconnect your coding agent after upgrading so it loads the new `ctx_maintain` MCP tool. The first tool call replaces a verified previous-version daemon automatically when it has no connected MCP clients. If other clients are connected, the daemon keeps serving compatible calls and new tools explain that a restart is needed. Close the other ContextOS clients and reconnect, or use `contextos daemon start` after closing connected sessions to restart explicitly.

This release adds no database migration. Routine maintenance starts with the `status` action. See the [maintenance action reference](README.md#agent-driven-maintenance-131).

`maintenance.allowAgentMutations` defaults to `true`. Set it to `false` to disable maintenance writes and confirmed destructive actions. Set `CONTEXTOS_MAINTENANCE_READONLY=1` in the daemon environment and restart the daemon to force read-only maintenance regardless of config. Destructive previews remain available in read-only mode without a token.

Call `task_rollback` or `verify_apply` without a token to preview its effects. After approving the preview, repeat the call with the same arguments, scope and verbosity and pass the returned `confirmToken` as `confirm_token`. The token is valid once, for up to 10 minutes, on the same daemon. If the affected record IDs or the evidence verification plan change, the tool refuses execution and returns a fresh preview for review. MCP task rollback reports and skips user decisions.

Initialization, package updates and actual backup restoration remain CLI-only. `update_check` reports the installed version and the `contextos update` command, with an optional registry lookup via `args.check_registry: true`. `backup_restore_preview` returns the restore command. Stop the daemon before running an actual restore.

Maintenance actions return `invalid_args` for unknown arguments. ContextOS chooses where to save backups and knowledge exports within its state directory.

## 1.3.0

Install the package and reconnect your coding agent. Existing schema 7 databases migrate automatically to schema 8; no manual SQL is needed. Before migration, ContextOS attempts an online SQLite backup in `pre-migration-backups/` beside each database, retaining the newest three per database. Backup failures warn and do not block migration; take an explicit `contextos backup --out <new-directory>` before an important upgrade. Use `contextos backup verify <directory>` and `contextos backup restore <directory> --dry-run` to inspect recovery. Stop the daemon before restoring.

New configuration keys are `knowledge.review` (default `false`), `knowledge.sessionTtlHours` (default `24`) and `indexing.infra` (default `true`). Review mode makes agent writes proposed by default; explicit user decisions remain verified. Stale records are hidden by default, and proposals require `include_proposed: true`. Use `include_stale: true` for diagnostic reads. These flags do not bypass expiry or task isolation. Session notes remain private to their session; task namespaces are private to the matching task.

Set `CONTEXTOS_TASK_ID`, `CONTEXTOS_AUTHOR` and `CONTEXTOS_MODEL` on the MCP client to attribute writes, or pass `task_id`, `author` and `model` explicitly to override those defaults. `CONTEXTOS_REVIEW_MODE=1` enables review mode for that client. The stdio proxy forwards these values per connection to the shared daemon. `CONTEXTOS_ALLOW_AGENT_REVIEW=1` must instead be set in the **daemon's environment** to permit `ctx_review` accept/reject/promote; setting it only on a client cannot grant review authority. Restart the daemon after changing that authorization. The CLI review commands remain available for human review.

Relevant verified knowledge now reserves leading retrieval slots and boosts its evidence. Raw config is demoted unless explicitly requested. Infra files are now indexed as sanitized structural chunks; normal ignores and safety exclusions still apply. Set `indexing.infra: false` and reindex to remove those chunks. First-class infra entity types (D3) remain roadmap work.

Use `contextos verify --dry-run` to inspect freshness, then `--fix` to persist checks. Use `contextos review list --status proposed`, `contextos task list`, `contextos infra import --dry-run` and `contextos impact --base <ref>` to inspect new capabilities. Task rollback skips user decisions unless `--include-user` is supplied; preview with `contextos task rollback <task-id> --dry-run` before confirming with `--yes`. Connecting a daemon client no longer reindexes unchanged repositories; changed sources and incompatible indexing formats still trigger necessary updates.

## 1.2.5 patch

No action is required. MCP responses are now compact by default: `ctx_link`, `ctx_remember`, `ctx_unlink` and `ctx_forget` return a short result instead of echoing every view, `ctx_scope` and `ctx_links` return summaries (pass `verbose: true` for the full payload; `ctx_links` also takes `limit` and `offset`), and `get_context` honours `max_tokens` and includes fact text. `ctx_read_file`, `ctx_expand` and `ctx_execute` return their content, unreadable source files are reported as retryable indexing failures, and `contextos update --version <semver>` works with a space-separated version. `contextos init` with no path no longer registers a non-Git parent folder that contains registered projects; pass the folder path explicitly to do that.

## 1.2.4 patch

No action is required. 1.2.3 was never published to npm; install 1.2.4 to get its fast MCP handshake and lazy daemon startup. The first `get_context` after an upgrade or daemon restart now retries once if indexing or checkout reconciliation is still settling, instead of returning a transient "views changed" error.

## 1.2.3 patch

No action is required. `contextos serve` now answers the MCP handshake and tool listing immediately, so coding agents that time out after 30 seconds no longer fail while the daemon starts. The daemon opens repositories on demand and stays up for 30 minutes of inactivity by default (`CONTEXTOS_DAEMON_IDLE_MS` still overrides it). The first tool call after an idle period can still take a moment while the daemon starts.

## 1.2.2 patch

No action is required. Adding a project to a group no longer rewrites client configuration or agent-instruction files in other registered projects, and generated files are hidden through `.git/info/exclude`. To register a project without any integration files, use `contextos init --no-integrations`. Views with a few unindexable files now stay ready with a warning; retry them with `contextos reindex --failed`. `contextos daemon start --detach` runs the daemon in the background. `--group` is now the primary selector and `--workspace` remains an alias.

## 1.2.1 patch

Global instruction setup is now explicit. A default global npm installation leaves user-wide coding-agent instruction files unchanged, including managed blocks from an earlier installation. To preview and apply changes yourself:

```bash
contextos enable --dry-run --json
contextos enable
# Or select one installed client:
contextos enable --agent claude
```

Project setup remains separate. `contextos init` configures a selected project. By default, a global npm install also refreshes **known existing projects**: it can stop verified older daemons, copy legacy indexes into global storage, and update project instructions/MCP configuration. It does not discover or initialize arbitrary new projects. Use `CONTEXTOS_SKIP_SETUP=1` to skip this automatic migration. Local npm installation does not run that project migration hook.

### The two controls in released 1.2.0

Version **1.2.0** automatically writes global instructions unless `CONTEXTOS_GLOBAL_INSTRUCTIONS=0` is set. That variable does **not** disable project migration, daemon shutdown, or project instruction updates. For 1.2.0, use both controls to suppress both install-time hooks:

```bash
CONTEXTOS_GLOBAL_INSTRUCTIONS=0 CONTEXTOS_SKIP_SETUP=1 npm install -g @siddharthakatiyar/contextos@1.2.0
```

PowerShell equivalent:

```powershell
$env:CONTEXTOS_GLOBAL_INSTRUCTIONS = "0"
$env:CONTEXTOS_SKIP_SETUP = "1"
npm install -g @siddharthakatiyar/contextos@1.2.0
```

In **1.2.1**, `CONTEXTOS_GLOBAL_INSTRUCTIONS` no longer enables an installation hook; global instructions change only through `contextos enable`. `CONTEXTOS_SKIP_SETUP=1` still controls automatic existing-project migration.

An environment setting applied only to `npm install` does not apply to later CLI sessions. First use of `query`, `serve`, `watch`, `reindex`, `status`, or `init` can still perform existing-project migration. Keep `CONTEXTOS_SKIP_SETUP=1` in that session if you want migration to remain deferred. When ready, remove that setting and run `contextos setup --upgrade --no-index --json`; omit `--no-index` to index immediately. Staged self-upgrades suppress both install-time hooks until the package swap completes.

### Removing global instructions installed by earlier versions

Run `contextos enable --dry-run --json` to find the effective supported instruction paths without changing them. Inspect these common locations; configured agent home directories can override them:

| Client                   | User-wide instruction file                               |
| ------------------------ | -------------------------------------------------------- |
| Codex                    | `~/.codex/AGENTS.md`                                     |
| Claude Code              | `~/.claude/AGENTS.md`, imported by `~/.claude/CLAUDE.md` |
| Grok Build               | `~/.grok/AGENTS.md`                                      |
| OpenCode                 | `~/.config/opencode/AGENTS.md`                           |
| Gemini CLI / Antigravity | `~/.gemini/GEMINI.md`                                    |
| Amp                      | `~/.config/amp/AGENTS.md`                                |
| Copilot CLI              | `~/.copilot/copilot-instructions.md`                     |
| Windsurf                 | `~/.codeium/windsurf/memories/global_rules.md`           |

Back up the file, then remove only the section between the following markers, including the markers. Keep all user-written text outside that section:

```text
<!-- contextos:managed:start -->
...ContextOS managed instructions...
<!-- contextos:managed:end -->
```

Do not delete an entire instruction file that also contains your own guidance. In Claude's global `CLAUDE.md`, keep `@AGENTS.md` if the imported file still contains useful instructions. Remove the import only if you have removed the now-empty imported file and confirmed the import was added for ContextOS. Cursor's optional instructions live in its manual User Rules settings and must be removed there. Removing these instruction blocks does not delete indexes, memories, projects, or MCP registrations.

## Direct upgrades from 1.0.x and older project storage

Before upgrading an important project, stop its old daemon explicitly and back up both `~/.contextos/` and the project's `.contextos/` folder. Version 1.0.x does not support authenticated upgrade control: automatic setup refuses to signal that daemon and leaves saved data available for recovery. Stop it using that release's command in each project:

```bash
cd ~/projects/backend
contextos daemon stop
contextos daemon status
```

Check that the old process has actually exited before migration. The tested 1.0.3 daemon can close its database and remove its PID file while a 30-minute cleanup timer keeps the process alive; its stop command may keep waiting. Record the daemon PID before stopping it and check that process in your operating system's process manager. If it remains, stop that specific old ContextOS process manually after its database has closed. The new installer never force-kills it. The direct-upgrade recovery test terminates only its own isolated fixture process to cover this case.

After installing the new package, retry setup with `contextos setup --upgrade --no-index --json`. A reported failure is not permission to delete an index: repair the reported issue (for example, invalid project MCP JSON), then retry the same command. Legacy indexes remain in their original directories. An unavailable project remains registered for later recovery.

Migration copies the local SQLite index into the corresponding global project/worktree view, preserving saved knowledge and history. Legacy workspace registrations are imported when present. New data is stored under `~/.contextos/`; each checked-out worktree/branch view has a separate index. New retrieval can rebuild parsed content while retaining memories and history. The original local database and any backups remain available; never restore over a database while a daemon is using it.

Existing group memberships and explicit MCP commands are preserved. Reconnect your coding agent after setup. A custom MCP entry pinned to an older executable/version needs updating separately. Automatic process verification currently supports Linux and macOS; other platforms require stopping older daemons manually.

New projects still use `contextos init`. A project can join multiple groups without duplicating its index. Use `contextos clean --dry-run` to inspect obsolete worktree/branch data before cleanup. `contextos project remove <project> --purge` deletes stored project data while retaining source files; it is unrelated to removing global instructions.

## 0.9.x to 1.0.0

### 1. Automatic schema migration (no action required)

v1.0.0 ships Schema v6, which adds FTS5 trigram indices for extremely fast and accurate substring searches. The daemon detects the schema version automatically on startup via `INDEXER_VERSION` and triggers a background re-index. No manual steps are required.

### 2. SemVer stability guarantees now apply

From v1.0.0 onward, all stable CLI commands, MCP tools, and configuration keys are covered by the full SemVer stability policy described in [`STABILITY.md`](STABILITY.md). Breaking changes will only appear in a future v2.0 major release, with a deprecation notice first.

### 3. Reindex recommendation

After upgrading, run `contextos reindex` once to ensure the trigram FTS tables are fully populated and retrieval performance is optimal.

---

## 0.8.x to 0.9.x

### 1. Reindex after upgrading

Run `contextos reindex` once after upgrading so schema/chunking refinements take effect.

### 2. Embedding fusion is off by default

`pipeline.embeddingFusion` now follows `embeddingsRetrieval` (off by default) instead of being unintentionally forced on. Retrieval uses the keyword/RRF path as the baseline, with embeddings as a confidence-gated fallback. To keep fusion always on, set it explicitly:

```json
{ "pipeline": { "embeddingFusion": true } }
```

### 3. ctx_execute repository scripts are opt-in

Current releases leave `ctx_execute` repository scripts disabled by default. To run a repository's own `npm`/`npx` scripts, set `execAllowRepoScripts: true` or `CONTEXTOS_EXEC_ALLOW_SCRIPTS=1` only for a trusted repository. `CONTEXTOS_EXEC_ALLOW_SCRIPTS=0` explicitly keeps them disabled.

## 0.7.x to 0.8.x

The `0.8.0` release introduces a massive architectural shift to a zero-dependency local SQLite architecture.

### 1. Redis and Qdrant are no longer required

If you previously had `docker-compose` files or local instances of Redis and Qdrant running to support ContextOS, you can safely shut them down. ContextOS now uses `better-sqlite3` and `sqlite-vec` internally.

### 2. Initialization is now non-blocking

When you run `contextos init`, the CLI will now return instantly. A background daemon is spawned to index the repository.

- You can check progress via `contextos status`.
- You can immediately start using `contextos query`, though results will be limited until the index completes.

### 3. Configuration Changes

The `contextos.json` schema has been updated. The `redis_url` and `qdrant_url` fields are deprecated and ignored.

If you want to enable the new Hybrid Embedding Fusion (which uses the Xenova local embedding model), add the following to your `contextos.json`:

```json
{
  "pipeline": {
    "embeddingFusion": true
  }
}
```

## 0.6.x to 0.7.x

### 1. MCP Tool Consolidation

The `ctx_search`, `ctx_graph`, and `ctx_ast` tools have been removed. They are replaced by a single, unified `ctx_retrieve` tool. Update your AI Assistant prompts to call `ctx_retrieve` instead.

### 2. Token Budgets

The `max_results` configuration has been deprecated in favor of `maxTokenBudget`. ContextOS now measures actual LLM tokens instead of arbitrary chunk counts.
