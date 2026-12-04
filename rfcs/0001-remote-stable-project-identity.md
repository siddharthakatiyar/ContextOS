# RFC 0001: Remote-stable project identity

- **Status:** Draft
- **Created:** 2026-12-04
- **Targets:** v1.4 (identity recording, explicit linking); later minor for portable evidence
- **Depends on:** none
- **Depended on by:** 0002 (multi-client servers), 0004 (portable context packs)

## Summary

Give each project a stable, portable identity derived from its normalized Git remote URL, with an explicit user override and the current path-based identity as a fallback. Several local clones with the same identity can be **linked** so that verified project-scope facts saved in one clone are visible in the others, with their evidence re-checked against each clone's own content. Cross-clone links and code-provenance facts wait for the portable-evidence phase. Nothing changes for a project until the user links it or turns on automatic linking.

## Motivation

### Current behaviour (verified)

- `WorkspaceRegistry.upsertDiscovery` (`src/core/workspace/registry.ts`) computes the project key as `sha256(discovery.commonDir ?? discovery.rootPath)` and looks up `projects.identity_key`, which is `UNIQUE`. On a miss it inserts a new project with `id = crypto.randomUUID()`.
- `discoverProject` / `discoverProjectAsync` (`src/core/workspace/discovery.ts`) obtain `commonDir` from `git rev-parse --path-format=absolute --git-common-dir`, canonicalized with `realpath`. A directory that is not a Git repository gets `commonDir: null`, so its key is the hash of its root path.
- All linked worktrees of one clone share a common directory, so they become worktrees of one project. A second clone has a different common directory and becomes a different project.
- Per-view indexes live at `~/.contextos/projects/<projectId>/views/<viewId>/index.db` (`viewDatabasePath`, `src/core/workspace/storage-paths.ts`). Verified links and facts live in the home-level `~/.contextos/graph.db` (`verified_links`, `verified_facts`, `src/core/knowledge/graph-database.ts`). Fact scope is `view | project | group` with a `scopeId` (`VerifiedFact`, `src/core/knowledge/graph-store.ts`).
- Evidence records `{ ref, viewId, projectId, file, fileHash, chunkHash, generation }` (`Evidence`, `graph-store.ts`). `ref` is `contextos:<viewId>:<kind>:<localId>` (`entityRef`, `src/core/workspace/identity.ts`). `generation` is the per-view index counter from the `repositories` table.
- Project names are `UNIQUE` and default to the directory basename (`upsertDiscovery`), so registering a second clone with the same directory name fails with "Repository name already exists" unless `--name` is given. (From reading the code; not reproduced in a test run.)

### Consequences

- A fresh clone, a CI checkout, a second machine or a clone re-created after deletion starts as a new, empty project. Verified knowledge from the first clone is not reused, so agents re-discover the same facts and links, which costs tokens and loses reviewed decisions.
- Moving a repository directory changes its common-directory path and therefore its key, so the moved checkout becomes a new project and the old one is orphaned (worktrees moved _within_ one clone are handled by `upsertWorktree`).
- Exported knowledge has no project identity that another installation can match, which blocks the remote and team designs in RFC 0002–0004.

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

A project's **canonical identity** is the first one present in that order. Every project keeps its `local` key, so existing lookups by path behave exactly as today.

**Identity remote.** `identity.remote` (default `"origin"`). If that remote does not exist and the repository has exactly one remote, that remote is used. Otherwise there is no remote key.

**URL normalization** (pure function, unit-tested with a table of inputs):

1. Read the URL with `git remote get-url <name>`, which applies `url.<base>.insteadOf` rewriting (git documentation; the ContextOS behaviour is unverified until implemented).
2. Convert SCP-like syntax (`git@host:org/repo.git`) to `ssh://git@host/org/repo.git`.
3. Drop the scheme, user info (credentials are never stored or logged), default ports (22, 80, 443), a trailing `/` and a trailing `.git`.
4. Lower-case the host. Keep path case (some hosts are case-sensitive).
5. Reject local paths and `file://` URLs. They are not portable, so the project has no remote key.

Examples: `git@github.com:Acme/Api.git`, `https://user:tok@github.com/Acme/Api/` and `ssh://git@github.com:22/Acme/Api` all become `remote:v1:github.com/Acme/Api`.

**Override.** `contextos project identity set <project> <value>` stores `override:v1:<value>` in the registry. The override is never read from files inside the repository, because a repository's author must not be able to choose which knowledge it joins (see Security).

**No root-commit identity.** Root commits are shared by forks and template copies, so they are not an identity. ContextOS may show a shared root commit as a hint in `contextos project identity <project>`.

### Linking clones

A **link group** is the set of local projects that share a canonical identity and that the user has linked. Each clone remains its own project with its own worktrees, views and indexes. Linking changes only which knowledge is visible.

- `contextos project link <project> <other>` links two projects with equal canonical identities and refuses otherwise. `contextos project unlink <project>` removes a project from its link group.
- `identity.autoLink` (default `false`). When `true`, registering a project whose canonical identity matches an existing project links them automatically. When `false`, `contextos init`, `project add` and `contextos status` print a hint with the `project link` command.
- A new clone whose basename collides with a linked project's name is named `<name>-<n>` instead of failing. Unlinked collisions keep today's error.

**Why not attach the clone as a worktree of the existing project?** `reconcile` marks every worktree that the project's own `git worktree list` does not report as `removed=1` when the project has a common directory (`registry.ts`, the loop after `upsertDiscovery` in reconciliation), and `cleanupProjects` later deletes removed worktrees and their views. A checkout with a different common directory, stored as a worktree, would be deleted by any version that does not know about attachment, including a downgrade to 1.3.x. Linking separate projects avoids that hazard. See Alternatives.

### Knowledge visibility across a link group

- Project-scope facts whose `scopeId` belongs to any project in the link group are visible from every member (see the limits below for links and code-provenance facts). The existing `FactAccess { projectIds?: string[]; groupId?: string }` (`graph-store.ts`) already accepts several project IDs; the link group is added to that set when the scope is resolved.
- View-scope facts stay with their view. Group-scope facts are unchanged.
- Each piece of evidence is checked against the **reading** clone, not the clone that saved it:
  1. If the evidence view exists locally and is available, verify as today.
  2. Otherwise, look for an available view of a linked project at the same branch or HEAD whose file at the evidence path (relative to that view's root) has the same `fileHash` and contains a chunk with the same `chunkHash`. If found, the evidence holds for the reader.
  3. Otherwise, treat the evidence as unverifiable in this clone. The record is hidden as stale _for this reader_ without changing its stored status.
- `Evidence.file` is always an absolute path: `captureEvidence` stores the result of `resolveWithinWorkspace(source.rootPath, chunk.source_file)` (`graph-store.ts`), and the verifier derives a relative path with `path.relative(source.rootPath, e.file)` (`src/core/verify/index.ts`). Portable checks compute the relative path from the evidence view's `root_path`. Generations are per-view counters and are never compared across views.
- Writes are unchanged. A fact saved in clone B records clone B's view and generation.

**What `FactAccess` alone does not cover (verified).** Adding the link group's project IDs to `FactAccess.projectIds` is not enough, because the current filters check views before projects:

- `searchFacts` (`graph-store.ts`) hides every fact with `provenance: "code"` or `scope: "view"` unless **all** of its `viewIds` are in the reader's `viewIds`, and only then compares `scopeId` with `projectIds`. Fact provenance is `code | user`. A code-provenance fact saved in clone A is therefore hidden from clone B even when the project IDs match, because its evidence views are A's. A project-scope `user` fact (a recorded decision) passes the view check and is visible once the link group's IDs are in `projectIds`.
- `VerifiedLink` has no scope. `listLinks` keeps a link only if every `evidence.viewId` is in the caller's `viewIds`, `getLink` asserts the same, and link endpoints (`source`, `target`) are view-qualified refs (`contextos:<viewId>:<kind>:<localId>`) that another clone's index does not contain.

The first implementation therefore covers **project-scope `user` facts**, which `FactAccess` with the link group's project IDs already makes visible; their evidence, where present, is re-checked in the reading clone by the portable evidence check above. **Cross-clone links and code-provenance facts are deferred to the portable-evidence phase**, where link endpoints and code evidence are re-expressed in a view-independent form (path, file hash, chunk hash) and re-resolved in the reading clone, replacing the `viewIds ⊆ readerViewIds` test for linked projects. Until then, links and code facts stay visible only in the views that hold their evidence. The Testing section's two-clone test is accordingly written for a `user` fact.

### Surfaces

| Surface | Change                                                                                                 | Stability    |
| ------- | ------------------------------------------------------------------------------------------------------ | ------------ |
| CLI     | `contextos project identity [project]`, `project identity set/unset`, `project link`, `project unlink` | experimental |
| Config  | `identity.remote` (string), `identity.autoLink` (boolean), global and per-project config               | experimental |
| MCP     | `ctx_scope` gains an optional `identity` object (canonical key, kind, link group)                      | additive     |
| Export  | knowledge exports carry `projectIdentity`; import matches it before the current project                | additive     |

## Data model / migration

Registry (`~/.contextos/registry.db`), additive only:

```sql
CREATE TABLE IF NOT EXISTS project_identities (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  kind        TEXT NOT NULL CHECK (kind IN ('local','remote','override')),
  key         TEXT NOT NULL,
  source      TEXT,              -- remote name, or 'user'
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, kind)
);
CREATE INDEX IF NOT EXISTS project_identities_key ON project_identities(key);
CREATE TABLE IF NOT EXISTS project_links (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  link_group TEXT NOT NULL,      -- canonical identity key at link time
  linked_at  INTEGER NOT NULL
);
```

- **No new columns on `projects`.** 1.3.x inserts projects positionally with `INSERT INTO projects VALUES (?,?,?,?,?,?)` (`upsertDiscovery`). An extra column would make an older version fail to register any project after a downgrade.
- `projects.identity_key` stays the `local` hash and keeps its `UNIQUE` constraint.
- Backfill: the constructor migration inserts a `local` row per project from `identity_key`, inside a transaction, after `backupBeforeMigration` as the existing registry migrations do. Remote keys are filled in lazily during `reconcile`/`reconcileAsync`, which already run Git, so opening the registry stays free of Git calls.
- Remote URLs can change (`git remote set-url`). Reconcile updates the `remote` row and its `observed_at`. A changed canonical identity does not unlink projects automatically. `project identity` reports the mismatch.
- **Downgrade:** older versions ignore both tables, so linked projects behave as independent projects again and no data is lost. Knowledge saved while linked keeps valid evidence in the clone that saved it.
- The per-view `repository_metadata` written by `bindRepository` (`identity.ts`) is unchanged.

## Compatibility & stability

- Default behaviour is unchanged: no automatic linking, no visibility change, no new required configuration. Path-based projects stay keyed exactly as today.
- New CLI commands and config keys are experimental (see `rfcs/README.md`) and enter STABILITY.md after a release.
- `ctx_scope` and export changes are additive.
- UPGRADING.md gains a section on linking existing clones. Upgrade tests: register two clones with 1.3.x, upgrade, link, downgrade, and confirm neither project loses views or knowledge (`scripts/legacy-upgrade-test.mjs` pattern).

## Security

- **Identity spoofing.** A repository delivered as a directory with an attacker-controlled `.git/config` (the case SECURITY.md already describes) could set `origin` to another project's URL. With `autoLink: false` nothing happens without the user running `project link`. With `autoLink: true` the user has chosen to trust remote URLs. Overrides are never read from repository contents.
- **Knowledge disclosure.** Linking exposes one clone's project-scope knowledge to agents working in another clone. Both clones belong to the same local user, so this is within today's trust boundary. Under RFC 0003, token bindings to a project also cover its link group only if the token was issued for the link group.
- **Credentials in URLs** are removed before hashing, storing, logging or display.
- No new network access. Identity is computed from local Git metadata.

## Testing & acceptance

- Unit: URL normalization table (SCP-like, `ssh://`, `https://` with credentials, ports, `.git`, trailing slash, `insteadOf`, IPv6 hosts, local paths rejected).
- Registry: migration from a 1.3.1 `registry.db` fixture. Backfilled `local` keys equal `identity_key`. A second `new WorkspaceRegistry()` is a no-op. The migration is interruption-safe.
- Linking: two clones of a fixture repository. A project-scope `user` fact saved in A with evidence is visible from B when B has the same file content, and hidden when B's file differs. A code-provenance fact and a link saved in A stay invisible from B in this phase (asserted, so a later phase changes the test knowingly). Unlinking hides it again. Group and view scopes are unaffected.
- Name collision: a linked second clone is registered as `<name>-2`. An unlinked collision keeps the existing error.
- Downgrade: after linking, the 1.3.x `reconcile` does not mark either project's worktrees removed.
- Acceptance: with default configuration, retrieval output and `ctx_scope` output for existing fixtures are unchanged except for the additive `identity` field.

## Alternatives

1. **Replace the identity key with the remote URL.** This would merge clones irreversibly, break the `UNIQUE` path key that older versions rely on, and make forks of the same URL collide. Rejected.
2. **Attach clones as worktrees of one project.** Closest to the Git mental model, but older versions' reconcile and cleanup would delete the attached checkouts' views (see Detailed design). Could be revisited in a major version, with a registry format version that older versions refuse to open.
3. **Root-commit identity.** Works without remotes, but forks and templates share root commits. Kept only as a hint.
4. **Repository-committed identity file (e.g. `.contextos/identity`).** Portable and explicit, but it lets repository contents decide which knowledge a checkout joins. Rejected for core; a user may copy its value into `project identity set`.
5. **Share index databases between clones at the same commit.** A useful optimization, but out of scope here. It belongs with commit-pinned views.

## Open questions

1. Should `identity.autoLink` default to `true` in a later minor after feedback, given the spoofing caveat?
2. Should path case be folded for hosts known to be case-insensitive, or always preserved (generic but stricter)?
3. Should the link group be exposed as a first-class "project family" in `ctx_scope` selectors, or stay implicit in project-scope visibility?
4. When evidence holds in some linked clones but not others, should `contextos verify` report per-clone status or only the local result?
5. Should the existing `contextos export`/`import` path remap facts by identity automatically, or only when `--by-identity` is passed?
