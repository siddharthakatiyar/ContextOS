# RFC 0001: Remote-stable project identity

- **Status:** Accepted (2026-12-04)
- **Created:** 2026-12-04
- **Targets:** v1.4 (identity recording, explicit linking)
- **Depends on:** none
- **Depended on by:** 0003 (link-group token bindings), 0004 (portable context packs)

## Summary

Give each project a stable, portable identity derived from its normalized Git remote URL, with an explicit user override and the current path-based identity as a fallback. Several local clones with the same canonical identity can be **linked** so that verified project-scope `user` facts saved in one clone are visible in the others, with any source evidence re-checked against the reading clone's active checkout at read time. Cross-clone links and code-provenance facts wait for a follow-up portable-evidence RFC. Nothing changes for a project unless the user links it (`contextos project link` or `--link`) or opts in globally via `~/.contextos/config.json`.

## Motivation

### Current behaviour (verified)

- `WorkspaceRegistry.upsertDiscovery` (`src/core/workspace/registry.ts:531-565`) computes the project key as `sha256(discovery.commonDir ?? discovery.rootPath)` and looks up `projects.identity_key`, which is `UNIQUE` (`src/core/workspace/registry.ts:271`). On a miss it inserts a new project with `id = crypto.randomUUID()`.
- `discoverProject` / `discoverProjectAsync` (`src/core/workspace/discovery.ts:65-94, 163-192`) obtain `commonDir` from `git rev-parse --path-format=absolute --git-common-dir`, canonicalized with `realpath`. Non-Git directories and bare repositories (where `git rev-parse --show-toplevel` fails at `src/core/workspace/discovery.ts:73-77`) fall back to `commonDir: null`, keying on the root path.
- All linked worktrees of one clone share a common directory, so they become worktrees of one project. A second clone has a different common directory and becomes a different project.
- Per-view indexes live at `~/.contextos/projects/<projectId>/views/<viewId>/index.db` (`viewDatabasePath`, `src/core/workspace/storage-paths.ts:13-20`). Verified links and facts live in `~/.contextos/graph.db` (`verified_links`, `verified_facts`, `src/core/knowledge/graph-database.ts:42-43`). Fact scope is `view | project | group` with a `scopeId` (`VerifiedFact`, `src/core/knowledge/graph-store.ts:56-68`).
- Evidence records `{ ref, viewId, projectId, file, fileHash, chunkHash, generation }` (`Evidence`, `src/core/knowledge/graph-store.ts:34-42`). `ref` is `contextos:<viewId>:<kind>:<localId>` (`entityRef`, `src/core/workspace/identity.ts:14-16`). `generation` is the per-view index counter from the `repositories` table (`src/core/workspace/registry.ts:282`).
- Project names are `UNIQUE` and default to the directory basename (`upsertDiscovery`, `src/core/workspace/registry.ts:546-553`), so registering a second clone with the same directory basename fails with `"Repository name already exists or is empty: <name>. Use --name <unique-name>."` unless `--name` is given.

### Consequences

- A fresh clone, a CI checkout, a second machine or a clone re-created after deletion starts as a new, empty project. Verified decisions from the first clone are not reused, costing tokens and losing reviewed decisions.
- Moving a repository directory changes its common-directory path and therefore its key, so the moved checkout becomes a new project and the old one is orphaned (worktrees moved _within_ one clone are handled by `upsertWorktree`).
- Exported knowledge has no project identity that another installation can match, blocking link-group token scopes (RFC 0003) and portable context packs (RFC 0004).

### Guardrails served

Reusing verified knowledge across clones reduces tokens and keeps evidence-verified decisions (guardrails 1, 3). Identity is computed locally from Git metadata with no external service (2). The concept, "the same repository in several places", is generic (8), and linking is opt-in (9).

## Detailed design

### Identity keys

An identity key is a versioned string:

| Kind       | Format                    | Source                                       |
| ---------- | ------------------------- | -------------------------------------------- |
| `override` | `override:v1:<value>`     | Set explicitly by the user                   |
| `remote`   | `remote:v1:<host>/<path>` | Normalized URL of the identity remote        |
| `local`    | `local:v1:<sha256>`       | Today's key: `sha256(commonDir ?? rootPath)` |

A project's **canonical identity** is the first one present in that order. Every project keeps its `local` key, so existing path-based lookups behave as today.

`WorkspaceRegistry.project(selector)` (`src/core/workspace/registry.ts:383-426`) keeps its local-only resolution (`id`, `name`, path, view/worktree) in v1 and does not accept `override:v1:…`, `remote:v1:…`, or `local:v1:…` strings, because linked clones share a canonical identity by construction and single-project commands (`project unlink`, `project identity`, `project remove`) must address one clone unambiguously. Resolving a canonical identity across candidate clones (and disambiguating multiple clones by target commit) is deferred to RFC 0004.

**Identity remote and config trust boundary.** `identity.remote` (default `"origin"`) is read only from global `~/.contextos/config.json` (`src/config/index.ts:37-48`) or per-project `~/.contextos/projects/<id>/config.json` (`src/config/index.ts:63-76`). Because `loadConfig` also merges in-repo `<cwd>/.contextos/config.json` (`src/config/index.ts:50-61`), any `identity.*` key in `<cwd>/.contextos/config.json` is ignored with a warning. If the configured remote does not exist and the repository has exactly one remote, that remote is used; otherwise there is no `remote` key.

**URL normalization** (pure parser after step 1, executed in this exact order):

1. Read the raw URL via `git -c core.fsmonitor=false remote get-url <name>` (preventing repository `fsmonitor` execution while applying Git's `url.<base>.insteadOf` rewriting).
2. Reject local filesystem paths and `file://` URLs; they produce no `remote` key.
3. Convert SCP-like `[user@]host:path` syntax — including bracketed IPv6 (`git@[2001:db8::1]:org/repo.git`), excluding Windows drive letters and inputs containing `://`, and normalizing `git@host:/org/repo` to `ssh://git@host/org/repo` — to `ssh://`.
4. Parse as a URL; drop scheme, userinfo, query string, fragment, and scheme-default ports (`22`, `80`, `443`, `9418`). Credentials and query strings are never stored, hashed, logged, or displayed.
5. Lowercase the host only; always preserve path case. `contextos project identity` prints a hint when another registered project's `remote` key differs only by ASCII path case; `contextos project identity set` overrides when needed.
6. Collapse duplicate `/` in the path, strip leading and trailing `/`, then strip a single trailing `.git` (so `repo.git/` also normalizes to `repo`); reject an empty path or `.` / `..` segments.

Non-default ports, hosting path prefixes such as Bitbucket `/scm/`, and custom SSH host aliases remaining after `insteadOf` are preserved verbatim; users unify divergent aliases with `contextos project identity set`.

Examples: `git@github.com:Acme/Api.git`, `https://user:tok@github.com/Acme/Api/?token=x`, and `ssh://git@github.com:22/Acme/Api.git/` all normalize to `remote:v1:github.com/Acme/Api`.

**Override.** `contextos project identity set <project> <value>` stores `override:v1:<value>` in `registry.db` (`project identity unset <project>` removes it). Overrides are never read from repository contents.

**No root-commit identity.** Root commits are shared by forks and template copies, so they are not an identity. `contextos project identity <project>` may display a shared root commit as a diagnostic hint.

### Linking clones

A **link group** is a set of local projects that share a `remote` or `override` canonical identity and that the user has linked. Each clone remains its own project with its own worktrees, views, and indexes; linking changes only knowledge visibility and lifecycle.

- `contextos project link <project> <other>` requires both projects to currently share the same `remote` or `override` canonical identity (`local` keys never match across clones). If either project already belongs to a different `link_group` (for instance preserved across an earlier URL or override change), `project link` fails and instructs the user to run `contextos project unlink` first — unless **all** members of both groups currently share the new canonical identity, in which case the groups merge under that canonical identity. `contextos project unlink <project>` removes that project from `project_links`.
- `identity.autoLink` defaults to `false` permanently and is honored **only** from global `~/.contextos/config.json`. Explicit one-shot linking during registration is provided by `--link` on `contextos init` (`src/cli/commands/init.ts`) and `contextos project add` (`src/cli/commands/repo.ts:15-38`). When `autoLink` is `false` and `--link` is not passed, `init`, `project add`, and `contextos status` print a `contextos project link` hint whenever a project's canonical identity matches another registered project.
- **Name collisions.** With `autoLink: false`, a second clone with the same directory basename would hit today's `"Repository name already exists"` error (`src/core/workspace/registry.ts:546-553`) before any link hint could be shown. Whenever a newly registered clone's canonical identity matches an existing project and `--name` was not explicitly supplied, a colliding basename is automatically suffixed `<name>-<n>` (`<name>-2`, `<name>-3`, …) and the `project link` hint is printed (unless linked immediately via `--link` or `autoLink`). Colliding basenames with unrelated canonical identities, or explicit `--name` collisions, keep today's hard error.

**Why not attach the clone as a worktree of the existing project?** `reconcileProjects` marks every unlocked worktree not reported by the project's own `git worktree list` as `removed=1` when `project.commonDir` is non-null (`src/core/workspace/registry.ts:1126-1133`), and `cleanupProjects` (`src/core/workspace/registry.ts:1211-1257`) deletes removed worktrees and their views. Storing a separate clone as a worktree would cause any older version on downgrade to delete its views. Linking separate projects avoids that hazard.

### Knowledge visibility and lifecycle across a link group

- Link-group expansion is implicit in project-scope visibility in v1, with no new selector parameter on `ctx_scope` or `get_context`. Project-scope `user` facts whose `scopeId` belongs to any member of a selected project's link group are candidate facts for every member. View-scope and group-scope facts are unchanged.
- **Portable evidence check.** Each piece of evidence on a candidate fact is verified against the **reading** clone, never against a sibling writer clone that happens to exist on the same machine:
  1. If `evidence.viewId` is in the reader's selected `viewIds`, verify against that view as today (`evidenceStatus`, `src/core/knowledge/graph-store.ts:233-282`).
  2. Otherwise, compute the evidence path relative to the origin view's `root_path` (`path.relative`, as in `src/core/verify/index.ts:155` against `captureEvidence`'s workspace-confined path at `src/core/knowledge/graph-store.ts:216`), resolve it in the **reading clone's active view** (`resolveWithinWorkspace`), and check there that the view is available/ready, the file hash equals `evidence.fileHash`, and the reading view's `chunks` table for that file contains a chunk with `hash = evidence.chunkHash` (no matching branch or `HEAD` commit is required). Generations remain per-view counters and are never compared across views.
  3. Otherwise, treat the evidence as unverifiable for this reader without mutating stored `status` or `staleReason` in `graph.db`.
- **Cross-clone `user` fact visibility.** `GraphStore.visible` (`src/core/knowledge/graph-store.ts:309-324`) never hides local `provenance: 'user'` facts on evidence failure (`markStale` at `src/core/knowledge/graph-store.ts:291-294` keeps `status = 'verified'` with `staleReason = 'needs review: …'`, and `visible` returns `true` at `:322`). For **cross-clone** `user` facts **with evidence** (`evidence.length > 0` and `evidence.viewId` outside the reader's selected `viewIds`), failing portable verification against the reading clone **hides** the fact for that reader unless `include_stale` is true, overriding the same-clone pass-through at `src/core/knowledge/graph-store.ts:322`. **Evidence-free** project-scope `user` facts (`evidence.length === 0`) stay visible across all linked clones. Same-clone user-fact behaviour is unchanged.
- **`contextos verify` across clones.** `contextos verify` (`src/core/verify/index.ts`) checks and reports only against local views that own `evidence.viewId`; it never mutates stored status from another clone's working tree. Cross-clone divergence is strictly a read-time filter.
- **Retrieval, ranking, and review plumbing.** Widening `FactAccess.projectIds` (`src/core/knowledge/graph-store.ts:88-91`) is not enough on its own:
  - `retrieveWorkspace` (`src/core/workspace/retrieval.ts:223-230`), `rankSavedKnowledge` (`src/core/retrieval/knowledge-ranking.ts:134-151`), and `listKnowledge` (`src/core/knowledge/review.ts:106-108`) all match `fact.scopeId` only against `scope.sources` (`view.projectId === fact.scopeId`), dropping facts owned by a linked clone whose views are not in `scope.sources`. All three must expand permitted `projectIds` with the link group of every selected project, and anchor cross-clone project-scope facts to the reading clone's active view in that link group (falling back to the first selected view in that link group, analogous to group-scope user facts falling back to `activeRepoId ?? sources[0]` at `src/core/workspace/retrieval.ts:227-228` and `src/core/retrieval/knowledge-ranking.ts:149`).
  - `searchFacts` (`src/core/knowledge/graph-store.ts:735-745`) requires every `fact.viewIds` entry to be in `options.viewIds` when `provenance === 'code'` or `scope === 'view'`, and `listLinks` / `getLink` (`src/core/knowledge/graph-store.ts:495, 524`) require every `evidence.viewId` and endpoint ref (`contextos:<viewId>:<kind>:<localId>`) to be in `permittedViewIds`. Cross-clone links and `code`-provenance facts are therefore out of scope for v1 and remain visible only in their origin clone's views.
- **Writes, deduplication, `ctx_forget`, and purge lifecycle.**
  - Writes remain per-clone: saving a fact in clone B records B's `projectId`, `viewIds`, and `generation`, and `verified_facts.identity` (`src/core/knowledge/graph-store.ts:681-688`) stays keyed by the writing clone's `scopeId`. When linked clones independently hold project-scope `user` facts with identical normalized `(content, scope, namespace)` (or `(author, identityKey, namespace)`), retrieval and `listKnowledge` deduplicate them at read time, preferring the reading clone's own record and otherwise the latest `updatedAt`. Cross-clone `identityKey` merging on write is deferred to the portable-evidence RFC.
  - `ctx_forget` (`src/mcp/registered/ctx-forget.ts:29`, `src/core/knowledge/graph-store.ts:773-778`) expands `FactAccess.projectIds` with the link group so deleting a project-scope `user` fact operates across the link group (same logical project).
  - `purgeProject` → `deleteGraphViews` (`src/core/workspace/registry.ts:1258-1270, 1388-1393`) deletes `scope = 'project'` facts whose `scopeId` equals the purged `projectId`. When the purged project has surviving members in its `link_group`, `purgeProject` re-homes evidence-free project-scope `user` facts to a surviving member (updating `scopeId`, `viewIds`, and `verified_facts.identity`, deduplicating conflicts). If the project owns evidence-bearing project-scope `user` facts, `project remove --purge` warns and refuses unless `--force` is passed.

### Surfaces

| Surface | Change                                                                                                                                                                                                | Stability    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| CLI     | `contextos project identity [project]`, `project identity set/unset`, `project link`, `project unlink`; `init --link`, `project add --link`; `project remove --purge --force`; `import --by-identity` | experimental |
| Config  | `identity.autoLink` (boolean, permanently `false` default, global `~/.contextos/config.json` only); `identity.remote` (string, global or `~/.contextos/projects/<id>/config.json` only)               | experimental |
| MCP     | `ctx_scope` reports `identity: { canonical, kind, linkGroup, linkedProjects }` per project (no new selector)                                                                                          | additive     |
| Export  | `contextos export` and `ctx_maintain export_knowledge` add `projectIdentity`; `contextos import --by-identity` remaps evidence-free project-scope `user` facts                                        | additive     |

**Export and import details.** ContextOS has two export paths: `contextos export` (`src/cli/commands/export.ts:35-53`) paired with `contextos import` (`src/cli/commands/import.ts:73, 88`, which enforces matching `repo_id` and `canonicalRoot`), and `ctx_maintain export_knowledge` (`src/core/maintenance/actions/export-knowledge.ts:59-69`). `GraphStore.importKnowledge` (`src/core/knowledge/graph-store.ts:888-898`) likewise rejects mismatched `viewId` or absolute `evidence.file`. In v1, both export formats add `projectIdentity` additively; default `contextos import` is unchanged, and passing `--by-identity` remaps **only** evidence-free project-scope `user` facts when `projectIdentity` matches the destination project's canonical identity. Remapping evidence-bearing records is deferred.

## Data model / migration

Registry (`~/.contextos/registry.db`), additive only:

```sql
CREATE TABLE IF NOT EXISTS project_identities (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('local','remote','override')),
  key         TEXT NOT NULL,
  source      TEXT,              -- remote name, or 'user'
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, kind)
);
CREATE INDEX IF NOT EXISTS project_identities_key ON project_identities(key);
CREATE TABLE IF NOT EXISTS project_links (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  link_group TEXT NOT NULL,      -- canonical identity key at link time
  linked_at  INTEGER NOT NULL
);
```

- **Foreign-key cascade on downgrade.** `WorkspaceRegistry` enables `PRAGMA foreign_keys = ON` (`src/core/workspace/registry.ts:290`), and 1.3.x `finishDeletion` (`src/core/workspace/registry.ts:1366-1370`) deletes only from `memberships`, `worktrees`, and `projects`. Both new tables therefore require `REFERENCES projects(id) ON DELETE CASCADE` so `project remove --purge` continues to succeed after downgrading to 1.3.x.
- **No new columns on `projects`.** 1.3.x inserts projects positionally with `INSERT INTO projects VALUES (?,?,?,?,?,?)` (`src/core/workspace/registry.ts:556`). `projects.identity_key` stays the `local` hash and keeps its `UNIQUE` constraint.
- **One-time constructor migration and readonly compatibility.**
  - `new WorkspaceRegistry(home, { readonly: true })` (`src/core/workspace/registry.ts:217-224`, used by `VerificationSession` at `src/core/verify/index.ts:93`) skips DDL and migrations; if `project_identities` or `project_links` are missing in a pre-migration `registry.db`, readonly lookups synthesize `local:v1:<identity_key>` in memory and treat all projects as unlinked.
  - Writable initialization gates the backfill on `registry_metadata` marker `identities_migrated = '1'` (matching `groups_migrated` at `src/core/workspace/registry.ts:264, 1528, 1605`): when absent, it calls `backupBeforeMigration` once (if `projects` is non-empty) and, in a single transaction, backfills one `local` row per project from `projects.identity_key` and writes `identities_migrated = '1'`. Opening the registry runs no Git subprocesses.
- **Discovery fingerprint and remote reconciliation.** `reconcileProjects` skips discovery when `savedDiscovery(project.id) === discoveryFingerprint(...)` (`src/core/workspace/registry.ts:1019-1030`), and `discoveryFingerprint` (`src/core/workspace/registry.ts:1148-1202`) currently ignores `<commonDir>/config`. Adding `<commonDir>/config` (stat and content) to `discoveryFingerprint` invalidates 1.3.x cached fingerprints once on upgrade — so existing projects backfill their `remote` row on first reconcile — and detects `git remote add`, `git remote set-url`, and `git remote remove`. When the remote URL changes, reconcile updates the `remote` row and `observed_at`; when the remote disappears or becomes local/invalid, reconcile deletes the stale `remote` row from `project_identities`. Neither change deletes `project_links`; `contextos project identity` reports the mismatch.
- **Downgrade.** Older versions ignore both tables (and cascade deletes cleanly on purge), so linked projects behave as independent projects again without losing views or saved knowledge.
- The per-view `repository_metadata` written by `bindRepository` (`src/core/workspace/identity.ts:23-94`) is unchanged.

## Compatibility & stability

- Default behaviour is unchanged: `identity.autoLink` stays `false`, visibility is unchanged until clones are linked, and path-based projects stay keyed as today.
- New CLI commands, flags, and config keys start experimental (`rfcs/README.md`) and enter `STABILITY.md` after shipping in a release.
- `ctx_scope` and export format additions are additive.
- `UPGRADING.md` gains a section on linking existing clones and downgrade behaviour.

## Security

- **Identity spoofing and config boundary.** A repository with an attacker-controlled `.git/config` or `<cwd>/.contextos/config.json` must not join another project's link group automatically. `loadConfig` (`src/config/index.ts:50-61`) ignores all `identity.*` keys in `<cwd>/.contextos/config.json` with a warning; `identity.autoLink` (permanently `false` by default) is read only from global `~/.contextos/config.json`, `identity.remote` only from global or `~/.contextos/projects/<id>/config.json`, and overrides only from `registry.db`. Git remote lookup runs with `-c core.fsmonitor=false`.
- **Knowledge disclosure.** Linking exposes project-scope `user` facts across linked local clones belonging to the same local user. Under RFC 0003, a project-bound token covers a link group only when issued with a link-group binding.
- **URL secret stripping.** Userinfo credentials and query strings in remote URLs are stripped before hashing, storing, logging, or display.
- **No network access.** Identity is computed strictly from local Git metadata.

## Testing & acceptance

- **Unit — URL normalization:** table covering `-c core.fsmonitor=false`, rejection of local paths and `file://`, SCP-like URLs (including bracketed IPv6, `git@host:/org/repo`, and Windows drive-letter exclusion), stripping scheme/userinfo/query/fragment/default ports (`22`, `80`, `443`, `9418`), lowercasing host while preserving path case, collapsing/trimming `/` before stripping one trailing `.git` (including `repo.git/`), rejecting empty or `..` paths, and preserving non-default ports, Bitbucket `/scm/`, and SSH host aliases.
- **Security — repo config boundary:** `<cwd>/.contextos/config.json` setting `identity.autoLink: true` or `identity.remote` is ignored with a warning; global and per-project config files are respected (`src/config/index.ts:37-76`).
- **Registry migration & remote reconcile:** migrate a 1.3.1 `registry.db` fixture with multiple projects and cached `savedDiscovery` fingerprints; verify `backupBeforeMigration` runs once (`identities_migrated` marker), a second `new WorkspaceRegistry()` is a no-op, and `{ readonly: true }` works both before and after migration; verify `reconcile` invalidates the 1.3.1 fingerprint via `<commonDir>/config` and backfills `remote` rows, `git remote set-url` updates the `remote` row, and `git remote remove` deletes the stale `remote` row while keeping `project_links`.
- **Two-clone portable evidence & divergence:** register and link clones A and B of a fixture repo. Save a project-scope `user` fact with evidence in A; verify it is visible in B while B's file matches, then edit the file in B only while A stays intact — verify B hides the fact (unless `include_stale`), A still sees it as `verified`, `graph.db` stored `status`/`staleReason` is unchanged, and `contextos verify` reports local-only status without cross-clone mutation. Verify an evidence-free `user` fact stays visible in both clones, while a `code`-provenance fact and a `VerifiedLink` saved in A stay invisible in B.
- **End-to-end retrieval, review & lifecycle:** across linked clones, verify `retrieveWorkspace` (`get_context`), `rankSavedKnowledge`, `ctx_scope` (`identity: { canonical, kind, linkGroup, linkedProjects }` and `knowledgeSummary`), `ctx_review` (`listKnowledge`), read-time deduplication of identical `user` facts, `ctx_forget` across the link group, and `purgeProject` re-homing evidence-free `user` facts (and refusing without `--force` when evidence-bearing project `user` facts exist).
- **Name collisions, `--link`, and link-group transitions:** with `autoLink: false`, registering a second clone of a matching identity auto-suffixes `<name>-2` and prints the `project link` hint; `init --link` / `project add --link` links on registration; unrelated basename collisions still fail; `project link` rejects conflicting `link_group` memberships unless unlinked or all members share the canonical identity.
- **Export / import:** `contextos export` and `ctx_maintain export_knowledge` include `projectIdentity`; default `contextos import` into another clone still rejects mismatched `repo_id`; `contextos import --by-identity` imports evidence-free project-scope `user` facts on matching canonical identity and skips evidence-bearing records.
- **Downgrade & purge:** after linking on 1.4, run 1.3.x `reconcile` (neither project's worktrees marked removed) and 1.3.x `project remove --purge` with `PRAGMA foreign_keys = ON` (`ON DELETE CASCADE` deletes `project_identities` and `project_links` cleanly; `scripts/legacy-upgrade-test.mjs` pattern).
- **Acceptance:** with default configuration and unlinked projects, retrieval output and `ctx_scope` output for existing fixtures are unchanged except for the additive `identity` field.

## Alternatives

1. **Replace `projects.identity_key` with the remote URL.** Merges clones irreversibly, breaks the `UNIQUE` path key that 1.3.x relies on, and makes local forks of the same URL collide. Rejected.
2. **Attach clones as worktrees of one project.** Closest to the Git mental model, but 1.3.x `reconcileProjects` and `cleanupProjects` would delete the attached checkouts' views on downgrade. Could be revisited in a major version with a registry format gate.
3. **Root-commit identity.** Works without remotes, but forks and templates share root commits. Kept only as a diagnostic hint.
4. **Repository-committed identity file (e.g. `.contextos/identity`).** Lets repository contents choose which knowledge pool a checkout joins. Rejected; users set overrides locally with `project identity set`.
5. **Fold URL path case for known hosts.** Requires a host-specific ruleset in core and risks false merges on case-sensitive servers. Rejected in favor of preserving path case with a case-mismatch hint in `project identity`.

## Open questions

None. All draft open questions were resolved on acceptance (2026-12-04) and incorporated into the design above.

## Future RFCs

- **Portable evidence and cross-clone graph records:** view-independent evidence and endpoint refs enabling cross-clone `VerifiedLink`s, cross-clone `code`-provenance facts, cross-clone `identityKey` upsert merging, and evidence-bearing `export`/`import` remapping.
- **Cross-machine sync and team-hosted knowledge graph:** sharing and synchronizing verified project knowledge across installations and principals.
- **Commit-pinned views and shared index databases:** content-addressed indexes keyed by commit rather than working-tree path, allowing clones at the same commit to share index storage and deterministic packs (RFC 0004).
