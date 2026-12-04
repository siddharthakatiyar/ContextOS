# RFC 0002: Streamable HTTP MCP transport

- **Status:** Draft
- **Created:** 2026-12-04
- **Targets:** v1.5 (experimental, loopback only); non-loopback binding or proxied exposure only together with RFC 0003
- **Depends on:** none for loopback; RFC 0003 for any non-loopback address or proxied (remote) exposure
- **Depended on by:** 0003 (remote principals), 0004 (remote context packs)

## Summary

Add an opt-in MCP [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http) listener to the existing per-user workspace daemon. It is disabled by default and binds to `127.0.0.1` when enabled. Each HTTP MCP session gets its own `McpServer`, registered through the same `registerWorkspaceTools` path and session-environment rules as a stdio connection, so both transports serve the same tools with the same behaviour. TLS is terminated by a reverse proxy, not by ContextOS. The stdio path is unchanged.

## Motivation

### Current behaviour (verified)

- `contextos serve` runs `runHandshakeProxy` (`src/mcp/handshake-proxy.ts`). It answers `initialize` and `tools/list` from the bundled `tool-catalog.json` without opening the registry or starting a daemon. On the first `tools/call` it spawns a backend `contextos serve …` child with `CONTEXTOS_DAEMON_PROXY_BACKEND=1` and forwards calls over stdio.
- The backend runs `runDaemonClient` (`src/core/daemon/client.ts`). It connects to the per-user workspace daemon at `workspaceSocketPath()` (`~/.contextos/runtime/daemon.sock`, or a short private `/tmp/contextos-<uid>-…` path when too long; `src/core/workspace/daemon.ts`, `unixSocketPath` in `src/utils/secure-state.ts`), sends one JSON setup line `{ workspaceId, activeRepoId, cwd, sessionEnvironment }`, then pipes raw MCP bytes.
- The socket is restricted with `secureBoundSocket`, which `chmod`s it to `0600` (`PRIVATE_FILE_MODE`). The operating system therefore guarantees that only the owning user can connect. This is the only authentication today.
- `WorkspaceDaemon.connect` (`src/core/workspace/daemon.ts`) reads a setup header of at most 8192 bytes. It handles control actions (`status`, `get-version`, `prepare-upgrade`, `quiesce`, `resume`, `refresh`) on the same socket (`setup.action === 'doctor'` only changes how the workspace is resolved, then falls through to a normal MCP session); for an MCP session it creates `new McpServer(…)`, calls `registerWorkspaceTools(server, this.runtime, { cwd, workspace, sessionEnvironment })` and connects a `StdioServerTransport(socket, socket)`.
- `createWorkspaceToolContext` (`src/mcp/workspace-tools.ts`) states "All mutable conversation state belongs to this MCP connection" and wraps every handler in `runtime.withSnapshot(…)` and, when present, `withSessionEnvironment(sessionEnvironment, …)`.
- `captureSessionEnvironment` (`src/core/knowledge/session-context.ts`) copies only `CONTEXTOS_TASK_ID`, `CONTEXTOS_AUTHOR`, `CONTEXTOS_MODEL` and `CONTEXTOS_REVIEW_MODE`, and deliberately excludes `CONTEXTOS_ALLOW_AGENT_REVIEW`. `spawnDaemon` also clears `CONTEXTOS_ALLOW_AGENT_REVIEW` (`client.ts`).
- The installed `@modelcontextprotocol/sdk` (1.32.1 in `node_modules`) ships `server/streamableHttp.js`, `server/webStandardStreamableHttp.js` and `server/middleware/hostHeaderValidation.js`.
- A separate per-project `ContextOSDaemon` (`src/core/daemon/daemon.ts`) also creates an `McpServer` per connection. This RFC does not change it.

### Why

- Many MCP clients, and agents running in containers, sandboxes or on another host, can connect only over HTTP, not by spawning a local process. Today they cannot use ContextOS at all, or need an ad-hoc stdio bridge.
- One long-lived daemon serving several clients over HTTP avoids a proxy process per client and shares warm indexes, which reduces latency.
- Streamable HTTP is the MCP specification's standard remote transport, so supporting it serves any agent (guardrail 4) without inventing a protocol.

Guardrails: the listener is off by default and local stdio is unchanged (9). There is no external service (2), no model calls (6) and no orchestration (7): the daemon still only answers tool calls.

## Detailed design

### Listener

- The listener runs inside `WorkspaceDaemon`, so it shares the existing `WorkspaceRuntime`, watchers and schedulers. It does not run in the per-project daemon or the handshake proxy.
- It starts only when `server.http.enabled` is `true` in the **global** config (`~/.contextos/config.json`). The key is ignored, with a warning, in per-project config, because the listener is per user, not per project.
- It serves one path, `/mcp` (POST, GET for the SSE stream, DELETE to end a session), through the SDK's `StreamableHTTPServerTransport`. Every other path returns 404. Control actions are **never** reachable over HTTP; they stay on the Unix socket.
- Default bind address is `127.0.0.1`. `::1` is allowed. Any other address is refused at startup unless `server.http.allowRemote` is `true` **and** RFC 0003 authentication is enabled.
- **Remote exposure is not only the bind address.** A loopback listener behind a TLS reverse proxy is reachable from the network. The listener is therefore treated as remotely exposed, with the same requirements as a non-loopback bind, when any of these hold: `server.http.trustProxy` is `true`, `server.http.allowedHosts` is non-empty, or `server.http.allowedOrigins` contains a non-loopback origin. A remotely exposed listener refuses to start unless `allowRemote` is `true` and RFC 0003 principal tokens are enabled, and it **disables the implicit local `http-token`** (below), so no full-privilege token exists on an internet-reachable endpoint. `daemon http-config` prints a warning when it detects such a configuration.
- Because nothing spawns the daemon for HTTP clients, `contextos daemon start` starts it. While the listener is enabled, the idle stop (`scheduleIdleStop`) counts HTTP sessions as clients and does not stop a daemon that has a listener (see Open questions).

### Sessions

On an `initialize` request without `Mcp-Session-Id`:

1. Authenticate the request (below).
2. Resolve the project selection from headers, not from a filesystem path: `X-ContextOS-Group`, `X-ContextOS-Project` and `X-ContextOS-Worktree`, falling back to `server.http.defaultGroup` / `server.http.defaultProject`. Each value is resolved through the registry exactly as the `--group`, `--project` and `--worktree` options of `contextos serve` are. An HTTP client cannot pass an arbitrary `cwd`. Requests that resolve no active view are rejected with an MCP error, as the stdio setup rejects them ("An active repository within the workspace is required").
3. Build `sessionEnvironment` from `X-ContextOS-Task-Id`, `X-ContextOS-Author`, `X-ContextOS-Model` and `X-ContextOS-Review-Mode`, passed through `captureSessionEnvironment` so the same allowlist applies. Review authority cannot be granted by a header.
4. Create `new McpServer({ name: 'contextos', version }, { instructions: MCP_SERVER_INSTRUCTIONS })`, call `registerWorkspaceTools(server, runtime, { cwd: source.rootPath, workspace, sessionEnvironment })`, create a transport with `sessionIdGenerator: () => crypto.randomUUID()` and connect them.
5. Store `{ server, transport, workspace, viewId, lastSeen }` in a session map keyed by session ID. It also updates `clients`, `clientWorkspaces` and `clientViews` so that watcher refresh, `status.clientCount` and upgrade drain treat HTTP sessions like socket clients.

Each session is bound at creation to the `principalId` and `tokenId` that authenticated its `initialize` request (the implicit `local` principal for the loopback token). Later requests are routed by `Mcp-Session-Id`, and **every** request re-authenticates: a request whose token resolves to a different principal or token than the session's gets 401 (credential not valid) or 403 (valid credential, wrong session), a revoked, expired or disabled token ends the session with 401, and revocation is checked on every request rather than cached. A session ID alone never grants access. Unknown IDs get 404, as the specification requires. Sessions end on DELETE, after `server.http.sessionIdleMinutes` without requests, or when the daemon stops. Ending a session closes its `McpServer`, as the socket `close` handler does.

The first version does not support resumable SSE streams (no event store). A dropped stream loses in-flight notifications; requests are retried by the client.

### Authentication on loopback

A loopback TCP port is reachable by every local user and by web pages in a browser, unlike a `0600` Unix socket. To keep the same "only this user" guarantee:

- On first start, **only when the listener is not remotely exposed** (see Listener), the daemon writes a random 256-bit token to `~/.contextos/runtime/http-token` with `writePrivateStateFile` (mode `0600`). Every request must send `Authorization: Bearer <token>`. Tokens are compared in constant time.
- `contextos daemon http-config` prints a client configuration snippet (URL plus header) for the user to paste into their MCP client. ContextOS does not edit client configuration automatically for HTTP.
- With RFC 0003, principal tokens are also accepted, and the local token is a principal with all scopes, equivalent to stdio. On a remotely exposed listener the local token is not created or accepted, and only principal tokens work.

### Browser and DNS-rebinding protection

- Validate `Host` against `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` and `server.http.allowedHosts`. The SDK's `hostHeaderValidation` (`server/middleware/hostHeaderValidation.js`, 1.32.1) is Express middleware (`req`, `res.status().json()`, `next`) and compares the hostname only, ignoring the port. The daemon listens with a plain `http.Server`, so it needs a small helper with the same logic on `IncomingMessage`/`ServerResponse` that also checks the port; the SDK function is a reference, not a dependency.
- Reject requests that carry an `Origin` header unless it is listed in `server.http.allowedOrigins` (default empty). Native MCP clients do not send `Origin`.
- Send no CORS headers by default.

### Limits

`server.http.maxSessions` (default 16), request body limit (default 4 MiB), per-session concurrent request limit (default 8), and a **server-side tool-call timeout** (`server.http.callTimeoutSeconds`, default 120). The existing 120-second timeout is client-side only: `handshake-proxy.ts` passes `timeout: 120_000` to `client.callTool`, and the daemon itself applies none. Without a server-side bound, an HTTP call whose client has gone away or never set a timeout would hold a session slot and a `runtime.withSnapshot` indefinitely. The listener must abort the handler through the request's `AbortSignal` when the timeout elapses, or when the client disconnects, and return a JSON-RPC error. Limits produce HTTP 429 or 413 without allocating an `McpServer`.

### TLS and remote access

ContextOS does not terminate TLS. Remote deployments put a reverse proxy (Caddy, nginx, a service mesh) in front of a loopback listener. Such a deployment is remote exposure (see Listener): it needs `allowRemote: true` and RFC 0003 principal tokens, and the implicit local token is disabled. `X-Forwarded-*` headers are ignored unless `server.http.trustProxy` is `true`, and then are used only for audit logging, never for authorization.

### Configuration keys (global config only, experimental)

| Key                                           | Type     | Default                     |
| --------------------------------------------- | -------- | --------------------------- |
| `server.http.enabled`                         | boolean  | `false`                     |
| `server.http.host`                            | string   | `"127.0.0.1"`               |
| `server.http.port`                            | integer  | none; required when enabled |
| `server.http.allowRemote`                     | boolean  | `false`                     |
| `server.http.allowedHosts`                    | string[] | `[]`                        |
| `server.http.allowedOrigins`                  | string[] | `[]`                        |
| `server.http.maxSessions`                     | integer  | `16`                        |
| `server.http.callTimeoutSeconds`              | number   | `120`                       |
| `server.http.sessionIdleMinutes`              | number   | `30`                        |
| `server.http.defaultGroup` / `defaultProject` | string   | none                        |
| `server.http.trustProxy`                      | boolean  | `false`                     |

`CONTEXTOS_HTTP=0` disables the listener regardless of configuration, as `CONTEXTOS_MAINTENANCE_READONLY` overrides maintenance configuration.

## Data model / migration

No registry, graph or view schema changes. New state files: `~/.contextos/runtime/http-token` (`0600`). `config.schema.json` gains the `server.http` object. Existing configuration files stay valid.

## Compatibility & stability

- With the default configuration, no port is bound and stdio behaviour, the handshake proxy and `tool-catalog.json` are unchanged.
- Both transports register tools through `workspaceToolRegistry`, so the tool set, input schemas and annotations are identical. `legacyTools` follows the selected project's config on both.
- The `server.http.*` keys, `X-ContextOS-*` headers and `daemon http-config` command are experimental and enter STABILITY.md only after a release.
- `contextos upgrade` and `prepare-upgrade` already refuse while clients are connected ("Close active MCP clients before upgrading"). HTTP sessions count as clients.

## Security

- **Threats addressed:** other local users (bearer token), malicious web pages (Host and Origin validation, no CORS), network attackers (loopback default; non-loopback binding and proxied loopback both require RFC 0003 and a TLS proxy), resource exhaustion (limits).
- **Tool risk is unchanged on loopback:** a holder of the local token can do what a stdio client can, including `ctx_execute` and `ctx_maintain` within existing policy. On a non-loopback address, RFC 0003 scopes are required, and `ctx_execute` and maintenance mutations need explicit scopes.
- **Data exposure:** tool results include source code and knowledge. Remote use without TLS is unsupported and refused, because non-loopback binding requires `allowRemote`, and the documentation requires a TLS proxy.
- **Session IDs** are random UUIDs and are not credentials. Every request is still authenticated, and the session is bound to the principal and token that created it, so a leaked session ID cannot be used with another token.
- **Audit:** session start and end are appended to `knowledge-audit.jsonl` with `transport: "http"` and, with RFC 0003, the principal.

## Testing & acceptance

- **Parity suite:** run one scripted MCP conversation against stdio (`contextos serve`) and against HTTP on an ephemeral port, using the same fixture project. Compare `tools/list` (names, input schemas, annotations) for equality, and compare tool results after removing session-specific fields.
- **Session isolation:** two HTTP sessions with different `X-ContextOS-Task-Id` values. Task-private knowledge written in one is not visible in the other, mirroring the existing stdio session tests.
- **Security:** missing or wrong token gives 401. A bad `Host` gives 403. A foreign `Origin` gives 403. A non-loopback `host` without `allowRemote` refuses to start. `trustProxy: true`, non-empty `allowedHosts` or a non-loopback `allowedOrigins` entry without `allowRemote` and RFC 0003 refuses to start, and the implicit `http-token` is rejected when it is on. A session ID presented with another principal's token gets 401/403, and a token revoked mid-session fails the next request. A call exceeding `callTimeoutSeconds` is aborted server-side. `CONTEXTOS_HTTP=0` disables the listener. Control actions over HTTP give 404. `X-ContextOS-Review-Mode` cannot enable review authority.
- **Default-off:** with default config, the daemon binds no TCP port (checked in the release package test).
- **Lifecycle:** DELETE closes the `McpServer`. The idle timeout reaps sessions. Daemon stop closes all sessions. `prepare-upgrade` refuses while an HTTP session is open.
- **Acceptance:** existing stdio test suite unchanged and passing; parity suite passing on Linux and macOS in CI.

## Alternatives

1. **A separate `contextos serve --http` process per client** (stdio proxy with an HTTP front end). Simpler, but it duplicates the proxy and does not share sessions. Rejected in favour of the daemon listener.
2. **Legacy HTTP+SSE transport.** Deprecated by the MCP specification. Rejected.
3. **WebSocket transport.** Not a standard MCP transport. Rejected.
4. **In-process TLS.** Adds certificate management to core. A reverse proxy does this better. Rejected for now.
5. **Exposing the Unix socket over SSH forwarding only.** Works today for some users, but not for clients that speak only HTTP. Documented as an option, not a substitute.

## Open questions

1. Should the daemon disable idle stop entirely while the HTTP listener is enabled, or keep running only while sessions exist?
2. Should there be a default port, or should `server.http.port` always be explicit?
3. Should resumable streams (an SDK event store) be supported in the first version?
4. Should `X-ContextOS-*` selection headers also be accepted as URL query parameters, for clients that cannot set custom headers?
5. Should the per-project `ContextOSDaemon` path eventually be retired in favour of the workspace daemon, so that only one daemon needs an HTTP listener?
