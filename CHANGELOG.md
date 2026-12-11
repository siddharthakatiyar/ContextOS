# Changelog

![AI Agent using ContextOS semantic search](docs/public/query-where.gif)

All notable changes to ContextOS are documented here.

This project follows Semantic Versioning and Keep a Changelog.

---

## [Unreleased]

### Fixed

- A daemon started through the npm bin symlink (for example `~/.nvm/versions/node/vX/bin/contextos`) is now recognized as ContextOS on Linux and macOS. Before, it counted as unverified and every command, including `contextos status`, failed with "Cannot verify ContextOS daemon PID".
- Automatic project setup at CLI startup no longer fails the command when it cannot verify or stop an old daemon. It prints a warning to stderr and the command continues; `contextos setup --upgrade` still reports the failure.
- `contextos upgrade` on Linux no longer refuses to run because it cannot read another user's processes (for example root's PID 1). An unreadable process owned by the current user still stops the upgrade.
- Moving the managed instructions from CLAUDE.md to AGENTS.md now removes them from CLAUDE.md only once AGENTS.md has them. When AGENTS.md is not written, CLAUDE.md keeps (or gets) the section. Without `--client`, doctor's instruction check also accepts guidance in CLAUDE.md or a file it imports (`@AGENTS.md`).
- `contextos init` skips a registered worktree whose directory was deleted, with a warning, instead of failing with "Repository unavailable" after registering the project.
- When every file fails to index, the error (and the view's last error) now names the first failing file and its reason. `contextos status` and doctor already list the first 100 per-file failures.
- `contextos daemon start` refuses to run when the package on disk changed version after the process started (for example a daemon restarted partway through `npm install -g`), so it never runs a mix of old and new code.

### Removed

- The checked-in CycloneDX SBOM (`docs/sbom.cdx.json`) and its generator script. It had drifted from the lockfile; THIRD-PARTY-NOTICES.md explains how to generate one on demand, and its license summary is refreshed from the current lockfile.

## [1.3.2] - 2026-12-09

### Added

- **`contextos remember --proposed`**: a CLI write for agents and tools that cannot use MCP (for example a Slack coordinator recording lessons). It saves a fact with the new `agent` provenance, always as `proposed`, with `--author`, `--task-id`, `--model`, `--category` and optional `--evidence <chunk-ref>`. Evidence is not required, but an evidence-free fact can never be verified by this command: the graph store itself forces `agent` facts to `proposed`, so only `contextos review accept` (or `ctx_review`) can verify one. It runs directly against the home like `review` and `task`, reuses `GraphStore.remember` validation, never overwrites an existing fact with the same text (first writer wins), and is project or view scope only (no group). See [docs/REMEMBER_CLI.md](docs/REMEMBER_CLI.md).
- **Concurrency and scale validation** (roadmap item 10): opt-in benchmark `npm run bench:scale` (`scripts/bench/concurrency-scale.mjs`) measuring many simultaneous MCP sessions, initial indexing of many repositories and worktrees, and incremental reindex, with a published report and documented limits in [validation/2026-12-05-concurrency-scale.md](validation/2026-12-05-concurrency-scale.md). Not part of `vitest run` or CI.
- Promote-on-merge no longer loses a task's knowledge when the PR is reviewed for more than 24 hours: expired `task:` records are kept by the expiry sweep and still considered by `contextos task promote` / `task_promote` for 168 hours after expiry (`--expired-grace-hours` narrows it). Expired records stay hidden from normal retrieval.
- `File Structure` chunk hashes now use the repo-relative path instead of the absolute one, so the same file hashes the same in every checkout and its evidence verifies across checkouts. Existing indexes pick up the new hash when a file is next indexed; evidence on `File Structure` chunks may go stale once (see UPGRADING.md).
- `contextos commit index --force` no longer mutates a live view in place: indexing now builds into a temporary database and renames it over the view only when complete, so an interrupted rebuild leaves the existing view intact. `commit query` and `commit verify` open the view read-only.
- **Experimental:** promote-on-merge (roadmap item 7). `contextos task promote <task-id> --merge-commit <rev>` (previews unless `--yes`), `ctx_maintain task_promote` (`args: {task_id, merge_commit}`) and the library function `promoteOnMerge()` re-verify the facts and links a task saved in `task:<id>` against the merged code and promote the ones whose evidence still holds to `project` scope, re-anchoring their evidence on the merged view. Dropped records (file deleted, content changed, ambiguous evidence, expired and so on) are reported with a reason and left in the task namespace; nothing is deleted. User decisions and group-scope records are never touched, and nothing becomes group scope. The action uses the usual dry-run preview and one-use confirmation token, and is refused unless the daemon runs with `CONTEXTOS_ALLOW_AGENT_REVIEW=1` (the `ctx_review` accept/promote gate) or when maintenance mutations are disabled. Verification uses the registered view whose HEAD is the merge commit, because commit-pinned views cannot yet anchor knowledge. Re-runs are idempotent and `task rollback` still removes promoted records. `promoteKnowledge` gains optional `dryRun` and `rebind` options (additive); the `ctx_maintain` `action` enum gains one value. See [docs/PROMOTE_ON_MERGE.md](docs/PROMOTE_ON_MERGE.md).
- **Experimental:** deterministic context packs (roadmap item 5, RFC 0004). `contextos pack` takes a `contextos.pack.request/v1` document (file or stdin), indexes the requested commit into a commit-pinned view if needed, and prints a canonical-JSON `contextos.pack/v1` packet: the selected items with path, byte and line range, Git blob ID, file SHA-256, chunk hash, rank, score and signals, verbatim `content` (or `ref` items when a range does not fit), an exact-tokenizer `budget.used` that never exceeds the requested budget, and a digest. It makes no model calls and the same request gives the same bytes, including after a forced reindex, when the clock changes and under another state directory. `contextos pack verify <packet> --repo <path>` re-checks the digest, blobs, file hashes, ranges, content and budget against Git objects alone and fails closed. Retrieval gains an opt-in `deterministic` option (no feedback, no recency). Facts and links are returned empty: knowledge at a commit is deferred by RFC 0006. See [docs/CONTEXT_PACKS.md](docs/CONTEXT_PACKS.md).
- **Experimental:** tool-schema compatibility per provider (roadmap item 14). `contextos tools schema --provider <anthropic|anthropic-strict|openai|openai-strict|gemini|deepseek|xai>` prints the tool catalog in that provider's function-calling format, `--check` validates it against the provider's documented JSON Schema subset (exit 1 on violations), and `--flat` opts into a lossy variant without unions, `additionalProperties`, `$ref`, `$schema` or formats. It narrows unions but relaxes constraint keywords, so the server can still reject a flat-valid call; for Gemini it also omits optional free-form object parameters, since Gemini rejects objects without `properties`. The MCP server's own tool output is unchanged. Per-provider rules with sources are in [docs/TOOL_SCHEMA_COMPATIBILITY.md](docs/TOOL_SCHEMA_COMPATIBILITY.md). New `tests/mcp/schema-compat.test.ts` fails when a new tool breaks a provider's rules. Strict modes are validated, not generated.
- **Experimental:** commit-pinned views (roadmap item 2, RFC 0006). `contextos commit index <rev>` indexes the exact tree of a commit by reading Git objects (`git ls-tree` and `git cat-file --batch`), with no checkout and no working-tree reads, and pins the view to the full commit SHA. `contextos commit query <rev> <prompt>` retrieves from that view and, with `--json`, reports for every chunk the commit, path, line range, Git blob ID and chunk hash; `commit verify` re-reads the blobs from Git and confirms the index matches those bytes; `commit list` and `commit remove` manage views. Root `.gitignore` and `.contextosignore` are taken from the commit. A pinned view is immutable, reused once complete, and rebuilt if it was interrupted or written by an older indexer version. Views live in a new `projects/<id>/commits/<sha>/` directory; existing branch and worktree views, the registry and the MCP tools are unchanged. `Indexer` gains `indexContent` (index supplied content instead of reading a path) and `createIndexIgnore` accepts ignore-file text. Knowledge (facts and links) at a commit and an MCP `commit` argument are not part of this release. See [docs/COMMIT_VIEWS.md](docs/COMMIT_VIEWS.md).
- **Experimental:** per-model token budgets (roadmap item 15). `get_context` accepts an optional `model` hint (`claude-*`, `gpt-*`, `gemini-*`, `deepseek-*`, `grok-*`, also as `provider/model`), and `contextos query` accepts `--model`. The hint selects how `max_tokens` is measured: OpenAI models use their exact local tokenizer (`o200k_base`, or `cl100k_base` for `gpt-4` and `gpt-3.5`), and families without a local tokenizer are counted with `o200k_base` times a documented safety margin (Claude 1.25, Gemini, DeepSeek and Grok 1.15), so packed output stays within the budget. A configured default is available as `tokenBudget.model`; a per-call `model` overrides it. An unknown or absent hint keeps today's counting exactly. Nothing is downloaded and no dependency is added, and the same hint gives the same bytes. The `get_context` schema change is one additive optional field, and `config.schema.json` gains `tokenBudget`. See [docs/TOKEN_BUDGETS.md](docs/TOKEN_BUDGETS.md).
- **Experimental:** `ctx_maintain group_assign` lets an agent create a group and add or remove already-registered projects (`args: {group, add?, remove?}`, by project name or ID). It uses the same dry-run preview and single-use confirmation token as `task_rollback` and `verify_apply`, is refused when maintenance mutations are disabled (`CONTEXTOS_MAINTENANCE_READONLY=1` or `maintenance.allowAgentMutations=false`), and reuses the registry code behind `contextos group create/add/remove`. It cannot register new paths and removal keeps project indexes and knowledge. The `ctx_maintain` `action` enum gains one value (additive).
- **Byte-stable output.** The same query against the same index state, arguments and configuration now returns identical bytes across calls and daemon restarts (see [docs/DETERMINISM.md](docs/DETERMINISM.md) for the guarantee and its limits). Retrieval scoring no longer reads the wall clock (recency is relative to the newest candidate chunk), the remaining ranking and packing sorts have explicit ID tie-breakers, and JSON emitted by the `ctx_*` knowledge tools, `ctx_impact`, `ctx_maintain` and `get_context`'s `structuredContent` has sorted keys. New config key `deterministicOutput` (default `false`) additionally ignores persisted feedback, per-session already-sent dedup and import learning on read, so output no longer depends on earlier calls. Added `tests/mcp/deterministic-output.test.ts`.
- **Experimental:** remote-stable project identity (RFC 0001, part 1). Each project now records an identity: a user override, else the normalized URL of its Git remote, else the path hash it has always used. New commands `contextos project identity [project]`, `project identity set|unset`, `project link <project> <other>` and `project unlink <project>`, and `--link` on `contextos init` and `contextos project add`, let you link clones of the same repository. Nothing changes for a project you do not link.
- **Experimental:** knowledge across linked clones (RFC 0001, part 2). Project-scope `user` decisions saved in one linked clone are visible in the others through `get_context`, `ctx_scope` and `ctx_review`. A decision with source evidence is re-verified against the reading clone's own checkout (file and chunk hash, no matching branch required) and is hidden there, unless `include_stale` is set, once that file diverges; the writing clone and the stored record are never changed by another clone's checkout. Decisions without evidence are visible in every linked clone. Identical decisions held by several clones are shown once (the reader's own copy wins), and `ctx_forget` removes a decision, including equal copies, for the whole link group. `code`-provenance facts and verified links stay in their origin clone. `contextos verify` still reports only local results.
- **Experimental:** `contextos project remove <project> --purge` moves a linked project's evidence-free project decisions to a surviving linked clone and refuses to purge evidence-bearing project decisions unless `--force` is passed. Unlinked projects purge exactly as before.
- **Experimental:** `contextos export` and `ctx_maintain export_knowledge` now include `projectIdentity` (additive), and `contextos import --by-identity` imports only evidence-free project decisions from an export whose canonical identity matches the destination project. The default `contextos import` is unchanged.
- **Experimental:** `identity.autoLink` (global config only, default `false`) and `identity.remote` (global or per-project config, default `origin`). `identity.*` in a repository's `.contextos/config.json` is ignored with a warning.
- A second clone whose directory name collides with a project of the same remote identity is registered as `<name>-2` instead of failing, and `init`, `project add` and `status` print a `project link` hint. Explicit `--name` collisions and collisions between unrelated repositories still fail.
- `ctx_scope` now reports `identity: { canonical, kind, linkGroup, linkedProjects }` for each project (additive).
- Remote URLs are normalized locally (credentials, query strings, fragments and default ports are dropped; the host is lowercased and the path case preserved) and read with `git -c core.fsmonitor=false`.

### Changed

- Dependencies: better-sqlite3 13.2.0 (from 12.10.0), chalk 6.0.1 (from 5.6.2) and glob 15 (from 14). All support the existing Node >=22.12.0 requirement.
- Retrieval recency scoring is measured against the newest candidate chunk instead of the current time. Rankings can differ slightly from earlier versions, but no longer change as time passes. JSON key order in `ctx_*` results is now alphabetical (content is unchanged).
- The registry gains `project_identities` and `project_links` tables (additive, `ON DELETE CASCADE`), migrated once on first open with a pre-migration backup. Project discovery now also fingerprints `<git-common-dir>/config`, so the first reconcile after upgrading re-checks every project once to record its remote. Older versions ignore the new tables; see UPGRADING.md.
- Every MCP tool now advertises `readOnlyHint`, `destructiveHint` and `openWorldHint` annotations so clients can auto-approve inspection tools and prompt for `ctx_execute`, `ctx_forget`, `ctx_unlink`, `ctx_review` and `ctx_maintain`.
- Rewrite the `ctx_execute`, `ctx_maintain`, `ctx_review`, `ctx_forget`, `ctx_unlink`, `ctx_remember`, `reindex_context` and status tool descriptions to state their real limits, and point `ctx_read_file` at `ctx_symbol` instead of the legacy `get_symbol`.
- Stop running the packed-install smoke test on Windows in CI and the release workflow to save Actions minutes; Linux and macOS remain covered.
- Replace the Markdown issue templates with GitHub issue forms. Bug reports now ask for the ContextOS, Node.js and OS versions, the MCP client, steps, expected and actual behavior, and logs. Blank issues are disabled and security reports are directed to SECURITY.md.
- Add Dependabot version updates for npm (root and the `docs` workspace) and GitHub Actions: weekly, minor and patch grouped, at most five open pull requests.
- Add SUPPORT.md describing where to ask questions, file bugs and report vulnerabilities, linked from CONTRIBUTING.md.
- Add an RFC process in `rfcs/` and four draft RFCs (remote-stable project identity, Streamable HTTP transport, principals and token scopes, deterministic context packs), listed under "Proposed" in ROADMAP.md pending maintainer review.

### Fixed

- A dead first-use setup lease could be taken by two concurrent sessions at once. Reclaiming renamed the lease away and put it back if it was not the dead one, and a third session could create a lease in that window. Reclaimers now serialise on an SQLite write lock (`~/.contextos/setup-reclaim.db`, released by the OS if the holder exits) and remove the lease only if it is still the file judged dead.
- First-use setup no longer blocks other sessions. It held the global upgrade lock for the whole per-checkout refresh (about 29 s for 77 checkouts); the lock now covers only stopping old daemons and checking registrations (34 ms for 77 already-registered checkouts; registering a missing checkout still happens under it), and the per-project refresh runs outside it, split across sessions with per-project leases (so two worktrees of one project are never refreshed by two sessions at once) and an atomically merged completion record. Dead leases are reclaimed by exactly one session (see the setup-lease entry above), and `AGENTS.md`, `CLAUDE.md` and agent config files are written by temp file and rename. The lock is also released on SIGINT, SIGTERM and SIGHUP. See `validation/2026-12-05-concurrency-scale.md`.
- Several MCP sessions starting at once on first use (after an install, an upgrade or registering projects) no longer fail with `Another ContextOS upgrade is already in progress` or `upgrade lock ... is unreadable`. A launch that loses the first-use setup race now waits for the winner and re-checks, and the unreadable-lock grace period runs from when the lock first becomes unreadable. In the benchmark 24% of launches failed before the fix and none after.
- Linked-clone retrieval rechecks portable evidence on repeated queries, works with an offline writer checkout, and includes saved role facts in repository overviews. Review anchors linked decisions to the reader, deduplicates surviving copies across selected clones, and sweeps expiry within the selected scope.
- `contextos import --by-identity` always checks the archive identity and skips destination conflicts that would change provenance or remove evidence.

### Security

- `ctx_execute` now rejects `find -fprint`, `-fprint0`, `-fprintf` and `-fls`, and `tree -o`, which write files. `git branch` is limited to listing (no create, delete, move or upstream changes) and `tsc` is limited to `--noEmit` unless `execAllowRepoScripts` is enabled. git runs with `core.fsmonitor=false`, `--no-ext-diff` and `--no-textconv`, and `--ext-diff`, `--textconv` and `--no-index` are rejected.
- In review mode an agent can no longer self-verify by passing `status: "verified"`; the write is saved as `proposed`. `provenance: "user"` writes are unchanged.
- `repoScriptsAllowed` now requires an explicit `execAllowRepoScripts: true` instead of anything other than `false`.
- Document in SECURITY.md that maintenance confirmation tokens are not human authentication, that reads are confined but not filtered, and which git configuration hostile repositories can abuse.

## [1.3.1] - 2026-12-02

### Added

- Add `ctx_maintain` so agents can inspect status, verify knowledge, diagnose problems, manage backups, import infrastructure, export knowledge and check for updates through MCP.
- Require a dry run and a single-use confirmation token for task rollback and verification changes. MCP rollback always preserves user decisions.
- Add `maintenance.allowAgentMutations` and the daemon override `CONTEXTOS_MAINTENANCE_READONLY=1` for read-only maintenance. Audit write and destructive executions.

### Changed

- Refresh managed agent instructions to start maintenance with `ctx_maintain` status and obtain user approval for destructive previews.

### Fixed

- Replace an idle, verified daemon when an MCP client connects with a different CLI version. Preserve active client sessions and return restart instructions when the running daemon lacks a requested tool.
- Reject unknown or destination arguments to `ctx_maintain` with `invalid_args`.

## [1.3.0] - 2026-12-01

### Added

- Add knowledge review and task attribution: `ctx_review`, `contextos review`, `contextos task`, optional `task_id`/`author`/`model`, review mode and task-private knowledge with expiry.
- Add `contextos verify` for source-evidence checks and `contextos backup` for online SQLite backups, checksum/integrity verification and recovery. Schema 7 upgrades automatically to 8 with pre-migration backups.
- Index sanitized Compose, Dockerfile, Kubernetes, Helm, Terraform, shell and `.env.example` structures; add deterministic `contextos infra import|list` and configurable `indexing.infra`.
- Add `ctx_impact` and `contextos impact` for recorded consumers, contract changes and deployment associations, with explicit partial-coverage warnings.

### Changed

- Hide stale knowledge by default and exclude proposals unless `include_proposed` is requested; keep session notes private. `include_stale` permits diagnostic reads without accepting proposals.
- Rank relevant verified knowledge ahead of supporting chunks, boost its current evidence, and demote raw config unless the query asks for it.
- Preserve user decisions during task rollback unless `--include-user` is explicit. Forward client task/author/model/review context through the stdio proxy while keeping agent review authorization daemon-side.
- Reuse unchanged repository indexes when a daemon client connects, rather than scheduling a fresh scan.
- Refresh managed agent instructions for the new tools, visibility controls and maintenance commands.

### Roadmap

- First-class infrastructure entity types (D3) are not shipped; infrastructure currently uses indexed config chunks and evidence-backed facts/links.

## [1.2.5] - 2026-11-28

### Fixed

- Default `ctx_links` to 20 compact connections with endpoint locations, bounded rationales, evidence refs and pagination cursors; compact `ctx_trace` nodes and links, retaining full metadata through `verbose: true`.

- Add opt-in, explicitly inferred same-file trace adjacency and gap hints; accept project root directory selectors and suggest known projects for unknown names.

- Return IDs for session notes and support removing individual notes or session-event references, with reasons when nothing is removed.

- Preserve reconciled Git identity mismatch details in project status text and JSON.

- Refuse implicit initialization of non-Git parent folders containing registered projects, with explicit path and existing-registration exceptions.

- Route update/upgrade version options to the subcommand while preserving top-level CLI version flags.

- Record unreadable source files as indexing failures with partial coverage and failed-file retry support; keep genuine binary files skipped.

- Fail pending tool calls promptly when a daemon connection closes, and reconnect through a fresh MCP session on retry.

- Return file ranges, expansion windows and command output in structured tool results; accept selected repository paths for import and contract inspection.

- Bound MCP retrieval payloads, compact knowledge writes and scope summaries, and paginate unique saved links; include fact text and project attribution.

## [1.2.4] - 2026-11-26

Version 1.2.3 was tagged but never published to npm because its release validation caught the race fixed below; 1.2.4 contains everything in 1.2.3.

### Fixed

- Retry context retrieval once from a fresh scope when startup indexing or checkout reconciliation invalidates the first read after a live daemon upgrade. Preserve per-view failure details and retire stale runtimes before retrying, without changing the local MCP handshake.

## [1.2.3] - 2026-11-26

### Fixed

- Answer MCP initialization, discovery probes, ping, and tool listing locally before daemon startup, using a tool catalog generated from the real server registrations. Report backend startup failures as actionable tool errors.
- Open repository runtimes and watchers on demand for connected clients; reconcile Git asynchronously with bounded concurrency and event-loop yields, and reuse persisted discovery fingerprints across daemon restarts.
- Keep idle daemons available for 30 minutes by default (still configurable), release shared leases and runtime files during shutdown, and recover stale or recycled-PID leases only after verifying daemon ownership. Never signal an unverified daemon PID.
- Add an isolated 50-repository cold-start benchmark and regression coverage for slow startup, tool catalog parity, lazy views, discovery recovery, and lease cleanup.

## [1.2.2] - 2026-11-24

### Added

- Add `daemon start --detach` (`--background`) with readiness confirmation, PID and a private runtime log; show the running daemon version and group in `daemon status`.
- Add `init --no-integrations` and `reindex --failed` for recovering partially indexed views without reprocessing successful files.
- Add `contextos update` as an alias of `contextos upgrade`, and mention it in the startup update notice.
- Tell agents explicitly to call ContextOS before reading or searching for questions about services, infrastructure and relationships, and to save verified discoveries (`ctx_remember`, `ctx_link`) as they work.

### Fixed

- Replace an existing daemon on `daemon start`, reporting its PID and version; refresh managed integrations in every registered checkout of the selected project on `init` and `project add`.

- Keep project/group registration and disabled integrations free of checkout writes, including agent instructions; ordinary initialization no longer upgrades every registered project.
- Hide generated, untracked project integrations using Git's local exclude file, including linked worktrees, without changing tracked files or user ignore rules. Preserve user-authored instruction content.
- Report disabled project integrations accurately.
- Keep partially indexed views ready with capped file error diagnostics in status and doctor output and complete scan progress. All-file and storage failures remain failures.
- Skip automatic registration of non-Git parent directories containing registered projects, with explicit group/project selection guidance; warn on explicit initialization while preserving standalone non-Git projects.
- Re-verify Git repository identity mismatches without blocking the event loop, compare canonical filesystem identities, and check other registered worktrees before marking a project unavailable. Include expected/actual common directories and the checked root in identity errors.
- Recover unavailable views despite cached discovery fingerprints, back off repeated unavailable-view checks, and reconcile project list/status before displaying persisted availability.
- Standardize group selection with `--group` and the compatible `--workspace` alias, and show checkout counts in project and group listings.
- Hide unsupported-platform automatic patch notices unless `--verbose` is enabled, and print a concrete manual npm upgrade command on macOS.
- Identify stale MCP script configuration files and server entries in doctor output, with repair guidance; include actual group and project paths in membership repair commands.

## [1.2.1] - 2026-11-20

### Fixed

- Global npm installation leaves user-wide agent instructions unchanged; use `contextos enable` explicitly to install or refresh them. Automatic existing-project migration remains a separate control.
- Document 1.2.0's independent global-instruction and project-migration opt-outs, deferred first-use migration, and manual removal of older managed blocks.
- Validate direct 1.0.3 upgrades and saved-data recovery, and packed installs on Linux, macOS and Windows before publication.
- Publish the exact checksum-verified tarball that passed validation, without rebuilding from the checkout.
- Update the documentation site's Next.js dependency to 16.4.6 to address GHSA-mfr8-8qww-v76h and unblock fresh builds.

## [1.2.0] - 2026-11-15

### Fixed

- Wait for the live workspace daemon to watch a newly indexed or re-added project before initialization returns, preventing immediate queries from racing its first scan.
- Restart verified daemons on the first setup for a new version even when an older process reads the replaced package manifest; new daemons retain their startup version.
- Keep default indexing progress on stderr so the first `contextos query --json` remains valid JSON while a migrated or unindexed project rebuilds.

### Changed

- Validate the installable package in isolated user homes, including automatic migration, cold JSON queries, grouped retrieval, and MCP use before publishing.
- Update package metadata and managed instruction blocks for 1.2.0.

## [1.1.1] - 2026-11-15

### Added

- Add `ctx_trace` for bounded, directed traversal of recorded verified links, with ordered witness paths, citations, explicit gaps and scope isolation.
- Add on-demand `ctx_resolve_import` and `ctx_contract` tools. Agents can inspect exact local dependencies and OpenAPI/gRPC operations during normal work, then save established relationships with `ctx_link`. No background agent discovery or model calls are added.
- Index protobuf RPC signatures, OpenAPI operations/schemas and Go module manifests. Advance the indexer version so selected views rebuild with the updated parser.
- Save exact local JS/TS file dependencies during combined retrieval with deterministic provenance and fresh mapping evidence. Surface unresolved local imports as transient suggestions; preserve existing agent-authored links.
- Global npm installs enable managed instructions for detected supported coding agents by default; local installs do not. Add `contextos enable` for refresh and `CONTEXTOS_GLOBAL_INSTRUCTIONS=0` to opt out during installation.
- Add read-only `contextos setup --check --json`, structured `init --json`, and native project MCP registration for installed Codex, Grok and OpenCode clients. Project enrollment remains an explicit user decision.
- Extend doctor with instruction/import inventories, project/worktree readiness, client registration and separate retrieval/write permission observations; preserve unknown runtime policy rather than guessing.
- Automatically upgrade known projects during global npm installation and migrate unregistered legacy projects on first use. Gracefully stop verified older daemons, refresh managed instructions and missing MCP setup, retain legacy data, and defer full scans until retrieval. Add `contextos setup --upgrade` for pending setup and immediate indexing.
- Global project storage organized into groups and per-worktree, per-branch index views.
- Automatic discovery and indexing of checked-out Git worktrees, plus `contextos group`, `project`, `worktree`, and cleanup commands.
- Evidence-backed agent knowledge tools for verified facts and cross-project links. Ambiguous or speculative connections are not stored.
- Group and worktree retrieval, qualified result references, and one MCP server serving a selected group.

### Changed

- Store new registry, index, graph, and runtime data under `~/.contextos/`; do not create new per-project `.contextos` data directories.
- Keep group membership, project identity, worktree identity, and branch-view identity separate so a project can join multiple groups without sharing branch indexes.
- Preserve existing local databases as migration sources and move new indexing writes to global storage.
- Retain verified knowledge only while its supporting indexed evidence remains valid.
- Store shared agent instructions in `AGENTS.md`, with a deduplicated `@AGENTS.md` import in `CLAUDE.md`. Initialization migrates older generated sections while preserving user-authored guidance.

### Fixed

- Canonicalize temporary test roots so macOS path aliases do not break instruction diagnostics or global installation checks.

## [1.1.0] - 2026-11-03

### Added

- Add `contextos doctor` diagnostics and `contextos query --explain` retrieval and compilation details.
- Add read-only `contextos upgrade --dry-run` plans for recognized global npm, local npm/pnpm/Yarn, and source-checkout installs.
- Fix doctor configuration discovery and improve daemon read/expand helper behavior.

### Changed

- Enable automatic stable patch updates by default before MCP `serve` on supported Linux global npm installs. Updates stay within the installed major/minor line, use staged verification and rollback, and can be disabled with `contextos updates policy notify`.

## [1.0.3] - 2026-11-02

### Security

- Update the Next.js documentation toolchain and runtime dependency lock records to patched releases.
- Refresh dependency overrides for URI parsing, HTTP middleware, and query-string handling.

### Changed

- Synchronize the package and documentation workspace versions, dependency inventory, and CycloneDX SBOM for v1.0.3.

## [1.0.2] - 2026-09-22

### Fixed

- **Indexing integrity**: per-file persistence is transactional, removed or ignored files are reconciled after full scans, edited files retain their repository layer, and duplicate symbols or headings receive distinct chunk IDs.
- **Chunking and retrieval**: fenced Markdown blocks stay intact, oversized content respects token limits, fully stripped FTS terms fail safely, short symbols remain retrievable, and Rust import relationships are indexed.
- **Daemon reliability**: indexing honors the daemon's project root, startup and watcher reindexes are single-flight with atomic status writes, reconnects use bounded backoff, and malformed database recovery avoids deleting a database held by a live daemon.
- **Workspace isolation**: private state paths reject unsafe symlink redirects, configuration caches are scoped to canonical repositories, and `ctx_expand` enforces file, line, window, and token bounds.

### Security

- **Script execution is opt-in**: repository-controlled `ctx_execute` scripts stay disabled by default. Trusted repositories can enable them with `execAllowRepoScripts: true` or `CONTEXTOS_EXEC_ALLOW_SCRIPTS=1`.

### Changed

- **Dependencies and release records**: the dependency graph and Next.js toolchain were updated, lock and SBOM records were synchronized, and the package now ships its configuration schema and third-party notices with verified native and font license references.
- **Documentation**: CLI, initialization, configuration, recovery, security, benchmark, ONNX CPU installation, and stability guidance now match the current behavior.

---

## [1.0.1] - 2026-08-15

### Fixed

- **Docs**: Stabilized hero terminal scrolling on the documentation site (#29).

### Changed

- Security dependency bumps for the `npm_and_yarn` group across the root and docs workspaces (#30).

---

## [1.0.0] - 2026-08-04

First stable release of ContextOS.

See the full [release notes](./v1.0.0-release-notes.md) for highlights.

### Added

- **v1.0.0 Stable**: ContextOS is now production-ready. Documented CLI commands, default MCP tools, and configuration keys are covered by the stability policy in `STABILITY.md`. The rebuildable SQLite index remains an internal implementation detail.

---

## [0.9.5] - 2026-07-27

### Changed

- Release version bump to `v0.9.5`.

---

## [0.9.4] - 2026-07-26

### Added

- **Token Clamping & Optimizations**: Implemented stub tier optimizations and strict token clamping to ensure bounded context windows.
- **Auto-Reindexing**: The daemon now automatically detects structural schema/indexer changes (via `INDEXER_VERSION`) and gracefully triggers a background repo re-index on update without requiring manual user intervention.
- **Trigram FTS**: Migrated to database schema v6 with FTS5 trigram indices for extremely fast and accurate substring searches.

---

## [0.9.3] - 2026-07-25

### Fixed

- **Parser Engine**: Fixed a critical bug where `.js` and `.jsx` files containing Flow type annotations (such as the React repository) would cause Tree-sitter AST syntax errors, resulting in the symbol extractor silently missing functions and variables. ContextOS now correctly utilizes the robust `tsx` parser for these extensions, fully supporting modern Flow and JSX syntax.

---

## [0.9.2] - 2026-07-23

> **AI agents now retrieve semantic context before wandering through your repository.**

This release significantly improves the experience of using ContextOS with MCP-compatible AI Agents. It also makes large repository indexing substantially more resilient during massive filesystem changes.

### 🚀 Highlights

- AI Agents now automatically receive semantic retrieval instructions during `contextos init`, ensuring they prioritize `get_context` before falling back to expensive file exploration.
- Massive filesystem events (such as `git checkout`, `git switch`, or `npm install`) are now intelligently coalesced into a single background re-index instead of triggering thousands of individual updates.
- Better defaults for AI coding workflows with no additional configuration.

---

### Added

#### Native Agent Guidance

ContextOS now configures supported AI coding agents to prefer semantic retrieval before broad repository searches.

Supported today:

- Any AI Agent (via automatic configuration generation)
- MCP clients supporting the official `instructions` field

This dramatically reduces unnecessary exploration while improving retrieval accuracy.

---

#### Watcher Burst Detection

Large filesystem bursts are now detected automatically.

Instead of processing thousands of individual file events, ContextOS now:

- detects filesystem floods
- pauses incremental indexing
- performs a single optimized repository sweep

Common examples include:

- `git checkout`
- `git switch`
- `git rebase`
- `npm install`
- dependency updates

This keeps indexing responsive even on very large repositories.

---

### Changed

- Improved initialization experience for AI Agents.
- Better indexing behaviour during large repository updates.

---

### Fixed

- AI Agents now automatically receive retrieval guidance even if they ignore the MCP SDK `instructions` field.

---

## Upgrade

Simply run

```bash
npm update -g @siddharthakatiyar/contextos
```

## [0.9.0] - 2026-07-22

Security hardening and robust large repository support for the upcoming v1.0 release.

### Added

- **Path Traversal Guards**: Added explicit sandbox boundaries so the indexer refuses to parse `../../` files beyond workspace roots.
- **Malicious Repo Protection**: Implemented a hard cap (1,000,000 files) on glob limits to prevent Out-Of-Memory (OOM) crashes on massive directories (like `~/`).
- **DOS Protection**: Throttled concurrent file watcher events with an asynchronous queue (`pLimit`), preventing daemon crashes from CPU starvation during huge `git checkout` branch swaps.
- **`execAllowRepoScripts` opt-out**: At the time of the 0.9.0 release, this flag (and `CONTEXTOS_EXEC_ALLOW_SCRIPTS` env) disabled `ctx_execute` running a repository's own npm/npx scripts on untrusted repos. Current releases default this capability to disabled and require an explicit opt-in for trusted repos.
- **`STABILITY.md`**: Documented the SemVer / deprecation / public-surface stability policy.
- **CI**: macOS runners added to the test matrix; the publish workflow now verifies the pushed tag matches `package.json`.

### Changed

- Clarified `contextos serve` behavior in documentation, explaining it is managed by MCP clients and should not be run manually.
- **Retrieval default**: `pipeline.embeddingFusion` now follows `embeddingsRetrieval` (off by default; confidence-gated) instead of being forced on — queries no longer run embedding-kNN fusion unless you opt in. See UPGRADING.
- **Benchmark**: the suite now measures ContextOS only (competitor comparison arms removed).
- **Storage**: prepared statements are cached per connection and extra SQLite PRAGMAs (`synchronous=NORMAL`, cache/mmap/temp_store) are applied for faster indexing.

### Fixed

- **`ctx_expand`** now validates file paths against the workspace root (previously an unguarded arbitrary file read).
- **Workspace boundary** checks in `ctx_read_file` / `reindex_context` / `ctx_execute` resolve symlinks (realpath) and reject a bare `..` argument.
- **Dependencies**: bumped `brace-expansion` (ReDoS) and `esbuild` via `npm audit fix`.
- **Parser**: tree-sitter is no longer a shared mutable singleton (fixes a wrong-grammar race under concurrent indexing).
- **Docs**: corrected the license (MIT), config defaults, MCP tool list, and the JSON config schema.

## [0.8.0] - 2026-07-20

Zero-dependency local SQLite architecture and non-blocking background daemon indexing.

### Added

- **Background Daemon Indexing**: ContextOS now spawns a non-blocking daemon on `contextos init`. Massive repositories (50,000+ files) are now indexed seamlessly in the background without blocking your CLI or editor.
- **Local SQLite Architecture**: Migrated fully away from Redis & Qdrant to a zero-dependency local SQLite architecture using FTS5 (BM25 ranking) and recursive Graph BFS (relationship expansion).
- **Retrieval Benchmarks**: Added 6 new framework-specific retrieval benchmarks (`nextjs-rsc-boundaries`, `express-auth-routing`, etc.) which achieved 100% recall.
- **Hybrid Embedding Fusion**: Optionally injects embeddings when keyword confidence is low (enabled via `embeddingsRetrieval: true`).
- **Update Notifier**: The CLI now notifies you in the background when a new release is available on npm.

### Changed

- `contextos init` now returns instantly while indexing continues in the background. Check progress via `contextos status`.
- MCP tools no longer require a running daemon/server to execute local retrieval requests.

### Removed

- Removed Redis caching and Qdrant vector database requirements. ContextOS is now 100% zero-dependency.

## [0.7.1] - 2026-07-19

Documentation updates and stability improvements for graph expansion.

### Added

- Comprehensive Next.js Documentation site at `/docs`.
- New `contextos status --json` output for IDE plugins and CI tracking.
- Interactive terminal metrics and visualization for Graph Expansion limits.

### Fixed

- Fixed cyclical import detection during AST chunking which caused infinite loops in specific Monorepo setups.

## [0.7.0] - 2026-07-16

The largest architectural rewrite since ContextOS was created.

### Changed

- **Breaking Change**: Consolidated MCP tools. `ctx_search`, `ctx_graph`, and `ctx_ast` were merged into a single unified `ctx_retrieve` tool for simplicity.
- Revamped token budget enforcing. ContextOS now physically counts tokens using `gpt-tokenizer` to ensure strictly bound Context Windows.

## [0.6.0] - 2026-07-10

Retrieval overhaul featuring Schema v5, RRF fusion, and local embeddings.

### Changed

- **RRF Fusion Retrieval**: Combined ranking signals using Reciprocal Rank Fusion.
- **Query-Aware Compile**: Compilation now adapts to the query intent.
- **Hardened MCP Tools**: Improved robustness of MCP tool execution.

## [0.5.0] - 2026-07-10

Major token optimization cutting E2E tokens under baseline.

### Changed

- **Tiered Compile**: Introduced a tiered compilation strategy to reduce token usage.
- **Retrieval Precision**: Improved precision of retrieved context.

## [0.4.0] - 2026-07-07

General robustness and security update.

### Changed

- **Security Patches**: Addressed known security issues.
- **Stability Improvements**: General reliability fixes across the CLI.

## [0.3.0] - 2026-07-06

Introduced cross-session memory and smart context assembly.

### Added

- **Cross-Session Memory**: Context now persists across sessions.
- **Smart Context Assembly**: Automatically assembles relevant context for a query.
- **Graph Visualization**: Visualize the relationship graph between files.

## [0.2.0] - 2026-06-09

First public beta of ContextOS.

### Added

- **Basic File Retrieval**: Initial retrieval implementation.
- **CLI Interface**: First version of the command-line interface.
