# RFC 0003: Principals and token scopes

- **Status:** Draft
- **Created:** 2026-12-04
- **Targets:** v1.5–v1.6 (experimental)
- **Depends on:** none for local stdio; required by RFC 0002 for non-loopback HTTP
- **Depended on by:** 0002 (remote binding)

## Summary

Introduce **principals** (named users, agents or services) authenticated by bearer tokens that the user issues and revokes from the CLI. Each token carries **scopes** (`read`, `propose`, `write`, `review`, `admin`) and may be bound to a group or project. Scopes are enforced at the single point where every MCP tool handler is wrapped, using a policy table derived from the existing tool annotations and maintenance action kinds. When a session is authenticated, the principal replaces the self-declared `author` in knowledge writes and in the audit log. A local stdio session without a token behaves exactly as today.

## Motivation

### Current behaviour (verified)

- **Self-declared attribution.** `resolveKnowledgeWriteContext` (`src/core/knowledge/write-context.ts`) takes `author`, `taskId` and `model` from tool parameters, then from `CONTEXTOS_AUTHOR`, `CONTEXTOS_TASK_ID` and `CONTEXTOS_MODEL`. `resolveMcpKnowledgeWriteContext` defaults `author` to the MCP client's self-reported name (`server.server?.getClientVersion()?.name`, `src/mcp/tools/knowledge.ts`) or `'mcp-client'`. SECURITY.md states: "`author`, `model` and `task_id` are caller-supplied labels, not verified identities."
- **Review authority is daemon-wide.** `ctx_review` refuses `accept`, `reject` and `promote` unless `process.env.CONTEXTOS_ALLOW_AGENT_REVIEW === '1'` (`src/mcp/registered/ctx-review.ts`). Clients cannot set it: `captureSessionEnvironment` excludes it (`src/core/knowledge/session-context.ts`) and `spawnDaemon` clears it (`src/core/daemon/client.ts`). The flag is all-or-nothing for every connected agent.
- **Review mode is per session or config.** `CONTEXTOS_REVIEW_MODE` is in the session allowlist, and `knowledge.review` is a config key. Either one turns agent `verified` writes into `proposed` (`resolveMcpKnowledgeWriteContext`).
- **Maintenance policy is daemon-wide.** `maintenanceMutationPolicy` (`src/core/maintenance/policy.ts`) allows or denies all agent maintenance mutations from `CONTEXTOS_MAINTENANCE_READONLY` or `maintenance.allowAgentMutations`. Maintenance actions declare `kind: 'read' | 'write' | 'destructive'` (`src/core/maintenance/types.ts`). Confirmation tokens (`ConfirmationTokenService`, `src/core/maintenance/token.ts`) prove a preview is current, not who approved it (SECURITY.md).
- **Audit.** `recordKnowledgeOperation` and `recordMaintenanceOperation` (`src/core/knowledge/audit.ts`) append JSON lines to `~/.contextos/knowledge-audit.jsonl` (mode `0600`) with the resolved author as `reviewer` for review operations.
- **One choke point already exists.** `workspaceToolRegistry` (`src/mcp/tool-registry.ts`) is the single list used for serving and catalog generation. `createWorkspaceToolContext` (`src/mcp/workspace-tools.ts`) wraps every handler in `withWorkspaceContext(name, handler)`. `TOOL_ANNOTATIONS` (`src/mcp/tool-annotations.ts`) classifies every tool as read-only, additive or destructive, and the file notes that annotations "are hints, not enforcement; the handlers remain the security boundary."

### Why

- Once RFC 0002 allows more than one client, or a client on another host, "whoever can reach the daemon" is no longer the same as "the local user". Non-loopback HTTP needs authentication and least privilege.
- Locally, users want to run a less trusted agent with read-only or propose-only rights while their main agent keeps full rights. Today the only controls are daemon-wide.
- Evidence-verified knowledge (guardrail 3) is only as trustworthy as its attribution. Knowing _which principal_ proposed or accepted a fact makes review meaningful.

Guardrails: tokens are opt-in and stdio without a token is unchanged (9). There are no external identity providers (2). Principals and scopes are generic concepts (8). Enforcement does not call models (6).

## Detailed design

### Principals and tokens

```
Principal { id, name (unique), kind: 'user' | 'agent' | 'service', createdAt, disabledAt? }
Token     { id, principalId, scopes[], binding?: { groupId?, projectIds?, linkGroups? }, createdAt, expiresAt?, revokedAt?, lastUsedAt? }
```

- A token string is `ctx_<tokenId>_<secret>`, where `secret` is 32 random bytes in base64url. Only `sha256(secret)` is stored. Lookup uses `tokenId`, and comparison is constant-time.
- The secret is shown once, at issue time.

### CLI (the only way to manage principals and tokens)

```
contextos auth principal add <name> [--kind agent|user|service]
contextos auth principal list | disable <name> | remove <name>
contextos auth token issue <principal> --scope read,propose [--group <g>] [--project <p>...] [--link-group <identity>...] [--expires 30d]
contextos auth token list [--principal <name>]
contextos auth token revoke <tokenId>
```

There is no MCP tool for token or principal management, so an agent cannot raise its own privileges, even with `admin` scope.

### Scopes

| Scope     | Grants                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`    | Read-only tools; `get_context`; `ctx_review list/show`; `ctx_maintain` actions of kind `read`; `contextos_update_status`                     |
| `propose` | `read` + additive knowledge and session writes, always stored as `proposed` (except session notes); `rate_chunk`, `save_context`             |
| `write`   | `propose` + writes stored as requested (`verified` unless review mode applies); `ctx_forget`, `ctx_unlink`, `forget_fact`; `reindex_context` |
| `review`  | `read` + `ctx_review accept/reject/promote`                                                                                                  |
| `admin`   | `read` + `ctx_maintain` actions of kind `write` and `destructive`; `ctx_execute`                                                             |

`read ⊂ propose ⊂ write`. `review` and `admin` each imply only `read`, so reviewing does not imply writing and the reverse. Typical grants: an untrusted agent `read`; a coding agent `propose` or `write`; a human reviewer `read,review`.

### Enforcement at the tool-registry choke point

1. Add `TOOL_POLICY` beside `TOOL_ANNOTATIONS`: a map from tool name to a required scope, or to a function `(args) => scope` for tools whose actions differ (`ctx_review` by `action`; `ctx_maintain` by the registered action's `kind`). The default policy is derived from annotations (read-only → `read`, additive → `propose`, destructive → `write`), with explicit entries for `ctx_execute`, `ctx_maintain`, `ctx_review`, `reindex_context` and `get_context`.
2. `withWorkspaceContext(name, handler)` checks the policy for the session's principal before it runs `handler`. A tool without a policy entry is **denied** for token sessions (fail closed). The existing registry test that requires an annotation for every tool is extended to require a policy entry.
3. The check runs before `runtime.withSnapshot`, so a denied call does not touch indexes or the graph.
4. A denied call returns `isError: true` with `forbidden: <tool> requires scope <scope>` and is audited.
5. `tools/list` is **not filtered**: every session, with or without a token, lists the same tools, and scopes are enforced only on `tools/call`. The handshake proxy answers `tools/list` from the bundled `tool-catalog.json` before the daemon has seen `CONTEXTOS_TOKEN` or any connection (`handshake-proxy.ts` registers a `ListToolsRequestSchema` handler that returns `catalog.standard` or `catalog.legacy`, and connects to the daemon only on the first `tools/call`), so hiding tools would require forwarding `tools/list` to the daemon whenever a token is set and would make the stdio proxy start a daemon connection for a listing. The cost is that a restricted agent sees tools it cannot call and may waste a call on a `forbidden` error. Filtering can be added later as a separate, optional optimization.

Handlers stay the security boundary for argument-level rules (path confinement, `ctx_execute` allowlists, evidence checks). Scopes add a coarse gate in front of them; they do not replace those checks.

### Bindings

A token bound to a group or projects restricts scope resolution. The selected scope (`group`, `project`, `worktree`, `all_repos`, `all_worktrees` parameters, and RFC 0002 headers) is intersected with the binding, and a selection outside it is an error, not a silently narrowed result. Fact visibility uses the existing `FactAccess { projectIds, groupId }` (`src/core/knowledge/graph-store.ts`), filled from the binding. `ctx_read_file`, `ctx_expand` and `ctx_execute` resolve roots only within bound projects. Under RFC 0001, a binding covers linked clones only if it names their link group in `linkGroups` (`--link-group <canonical identity key>`); `linkGroups` adds the group's member projects to the `projectIds` used for `FactAccess`.

### Write context and review

- For an authenticated session, `author` is the principal name. A caller-supplied `author` is kept as `claimedAuthor` for display and never used for authorization. `model` and `task_id` remain caller-supplied descriptive labels.
- A `principal` field (`{ id, name, kind }`) is added to knowledge metadata.
- `review` scope replaces `CONTEXTOS_ALLOW_AGENT_REVIEW` for token sessions. For sessions without a token, the environment flag behaves as today.
- `knowledge.requireDistinctReviewer` (boolean, default `false`): when `true`, a principal cannot accept its own proposals. It is a sibling of the existing boolean `knowledge.review` in `config.schema.json`, whose `knowledge` object has `additionalProperties: false`; nesting a key under `knowledge.review` would collide with that boolean. `config.schema.json` gains the new key.
- **`propose`-only principals cannot escalate.** `resolveMcpKnowledgeWriteContext` (`write-context.ts`) lets `provenance: "user"` write `verified` and keeps a requested `status: "stale"` even in review mode, and `saveFact` applies the same rule. For a session whose scopes include `propose` but not `write`, the resolved status is forced to `proposed` **unconditionally**, whatever `status` and `provenance` the caller passes, and a requested `stale` is also coerced to `proposed`. Separately, `provenance: "user"` (a recorded user decision) requires `write` scope; a token without it is rejected with `forbidden`, not downgraded. The check sits in the write-context resolution for token sessions, after the scope gate, so that no handler path can reach the `user` branch with a propose-only principal.

### Maintenance policy

- `maintenanceMutationPolicy` stays the daemon-level ceiling. A token session needs `admin` scope **and** an allowed policy.
- Confirmation tokens issued by `ConfirmationTokenService` are bound to the principal and session that requested the preview. A different principal cannot redeem them.
- `contextos auth` changes are recorded with `recordMaintenanceOperation`.

### Local stdio

- **No token:** identical to today. The session has an implicit `local` principal with all scopes, the current `CONTEXTOS_ALLOW_AGENT_REVIEW` gate and self-declared attribution. No policy check runs, and `tools/list` is unchanged.
- **Optional token:** if `CONTEXTOS_TOKEN` is set for `contextos serve`, the proxy forwards it in the setup header, and the daemon authenticates it and applies its scopes. This lets a user run an agent locally with reduced rights. The token is not in the `captureSessionEnvironment` allowlist; it travels as a separate setup field and is never stored as session environment.
- **HTTP (RFC 0002):** the loopback `http-token` maps to the `local` principal **only when the listener is not remotely exposed**. A listener with a non-loopback bind, or a loopback bind behind a proxy (`trustProxy: true`, non-empty `allowedHosts`, or a non-loopback `allowedOrigins`), is remotely exposed: it requires `allowRemote: true`, accepts principal tokens only, and has no implicit full-privilege token.

### Audit

Every audit line gains `principal`, `tokenId`, `transport` (`stdio` or `http`) and `claimedAuthor` where applicable. Denied calls are recorded as `operation: "denied"` with tool and required scope, but no arguments. Token issue, revoke and use are recorded, with `lastUsedAt` updated at most once per minute.

## Data model / migration

- New database `~/.contextos/auth.db` (`preparePrivateStateFile`, mode `0600`, WAL), so principal data stays separate from the rebuildable registry:

  ```sql
  CREATE TABLE principals (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
    created_at INTEGER NOT NULL, disabled_at INTEGER);
  CREATE TABLE tokens (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id),
    secret_sha256 TEXT NOT NULL, scopes TEXT NOT NULL, binding TEXT, created_at INTEGER NOT NULL,
    expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER);
  CREATE TABLE auth_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  ```

- `principal` and `claimedAuthor` are additive fields in the JSON `payload` of `verified_links` and `verified_facts`. **1.3.x does not preserve them across a rewrite (verified in the code).** Reads keep unknown fields (`decode` spreads the parsed payload), but `saveLink` and `saveFact` in `graph-store.ts` build the stored object from known fields only (`...this.metadata(input)`, `id`, `source`, `target`, … `evidence`, `createdAt`, `updatedAt`) and upsert it over the existing payload (`ON CONFLICT(identity) DO UPDATE SET payload=excluded.payload`). A 1.3.x install that re-saves a record, for example a repeated `ctx_link` or `ctx_remember` with the same identity, drops `principal` and `claimedAuthor` from that record. Status-only changes go through `saveMetadata` (columns) and keep the payload. Downgrade plan: attribution is also recorded in the audit log and, for the column-backed `author` field, in the existing `author` column (set to the principal name), so a downgrade loses at most the structured `principal`/`claimedAuthor` fields on re-saved records and never evidence or content. A test writes a record with 1.4+, rewrites it with the 1.3.x code path, and asserts that evidence, content, status and `author` survive.
- Per-view `knowledge_facts` gains a nullable `principal_id` column through the existing additive `migrateKnowledgeColumns` pattern (`write-context.ts`).
- When `auth.db` does not exist, behaviour is today's. It is created by the first `contextos auth` command.

## Compatibility & stability

- With no `auth.db` and no token, there is no behaviour change, no new prompt and no `tools/list` change.
- `contextos auth …`, `CONTEXTOS_TOKEN`, `knowledge.requireDistinctReviewer` and the scope names are experimental until stabilized.
- `CONTEXTOS_ALLOW_AGENT_REVIEW` keeps working for tokenless sessions. Deprecating it would need a major version and is not proposed.
- UPGRADING.md documents how to move from the daemon-wide review flag to a `review`-scoped token.

## Security

- **Root of trust:** the local OS user, who owns `auth.db` and the CLI. This RFC does not protect against malware running as that user, which can already read the user's repositories.
- **Protects against:** other users on a network or host (with RFC 0002), over-privileged agents, self-review, and forged attribution in authenticated sessions.
- **Token handling:** hashed at rest; shown once; never logged; redacted from errors and audit lines; constant-time comparison; optional expiry; immediate revocation, checked on every call and not cached per session. For HTTP, each `Mcp-Session-Id` is bound to the `principalId` and `tokenId` that created it (RFC 0002); a request on that session with a different token gets 401 or 403, and a revoked, expired or disabled token ends the session.
- **Fail closed:** unknown tools, unknown `ctx_maintain` actions and malformed bindings are denied for token sessions.
- **Scope of `admin`:** `ctx_execute` runs commands on the daemon host, so it requires `admin`. Remote `admin` tokens should be rare, and documentation will say so.

## Testing & acceptance

- **Policy completeness:** every entry in `workspaceToolRegistry` has a `TOOL_POLICY` entry, and every registered maintenance action maps through its `kind`.
- **Matrix tests:** for each scope, call each tool with representative arguments and assert allow or deny, including `ctx_review` and `ctx_maintain` per action.
- **Bindings:** a project-bound token cannot select another project, read files outside it, or see facts outside its `FactAccess`.
- **Attribution:** an authenticated write with `author: "someone-else"` stores the principal and `claimedAuthor`. Self-review is refused when `requireDistinctReviewer` is set.
- **Confirmation tokens:** a preview by principal A cannot be confirmed by principal B.
- **Revocation:** a revoked token fails on the next call of an open session, over stdio and over HTTP.
- **Session binding:** an HTTP session ID presented with another principal's valid token is rejected (401/403) and leaves the session usable by its owner.
- **Escalation:** a `propose`-only token writing with `status: "verified"`, `status: "stale"` or `provenance: "user"` produces a `proposed` record or is rejected, never a `verified` record.
- **Proxied exposure:** with `trustProxy` or `allowedHosts` set, the implicit local token is refused and only principal tokens work.
- **`tools/list`:** identical for every session; a denied `tools/call` returns `forbidden`.
- **No-token parity:** the full existing MCP test suite passes unchanged without `auth.db`, and `tools/list` output is identical.
- **Audit:** denied calls and token lifecycle events are recorded without secrets.

## Alternatives

1. **OAuth 2.1 as described by the MCP authorization specification.** Appropriate for hosted multi-tenant servers, but it needs an authorization server, which contradicts zero external services. Static bearer tokens can coexist with a future OAuth front end at a reverse proxy.
2. **Per-tool allowlists instead of scopes.** More precise, but harder to reason about and to keep current as tools are added. Scopes derived from annotations scale with the registry.
3. **Trust the MCP `clientInfo.name`.** It is self-reported by the client. Rejected for authorization; kept as a display label.
4. **Enforce in each handler.** Error-prone. One choke point with a completeness test is safer.

## Open questions

1. Under `read` scope, should `get_context` still record deterministic learned links and implicit feedback (its annotation is additive), or run with those writes suppressed?
2. Should `ctx_execute` get its own `execute` scope rather than sitting under `admin`?
3. Should `auth.db` be per user (proposed) or allow a system-wide service installation for shared hosts?
4. Should `requireDistinctReviewer` default to `true` when at least one principal exists?
