# ContextOS Roadmap

This document outlines the high-level roadmap and future ambitions for ContextOS following the v1.0 stable release.

## v1.0 (The "Stable" Release) ✅ Released
*Released: August 4, 2026*

ContextOS v1.0.0 is stable and production-ready. Its documented CLI, default MCP tools, and configuration keys are covered by the stability policy in `STABILITY.md`.

- [x] **Zero-dependency architecture** (Moved away from Redis/Qdrant to SQLite)
- [x] **Non-blocking Indexing** (Background Daemon handles massive repos seamlessly)
- [x] **Semantic Chunking** (Tree-sitter AST integration)
- [x] **CI/CD & Observability** (Automated linting, formatting, tests, and CLI tracing)
- [x] **Cross-Language AST Completeness** (TSX parser supports JS/JSX/Flow; all major languages parse reliably)
- [x] **Comprehensive Documentation** (Full CLI reference, architecture overview, algorithm docs)

## v1.x (Post-Launch Hardening)

- **Vector Search Optimization**: Refining our local embeddings fallback and evaluating alternative, faster on-device models.
- **Enhanced MCP Tools**: Exposing more granular graph-traversal capabilities to connected LLMs via the Model Context Protocol.
- **Windows Support**: Ensuring native Windows path handling and daemon stability.

## Next (v1.3.2)

- **Agent-managed groups**: a `group_assign` action in `ctx_maintain` so an agent can create a group and add or remove projects through MCP, using the same dry run and single-use confirmation token as other changes. Today `contextos group create/add` is the user's step.

## Proposed (v1.4–v2.0, pending maintainer review)

Draft design RFCs; candidates only, not committed or scheduled. See [`rfcs/README.md`](rfcs/README.md) for the process. Any new surface starts as experimental.

- **[RFC 0001: Remote-stable project identity](rfcs/0001-remote-stable-project-identity.md)**: identify projects by normalized Git remote (with override and path fallback) and let clones of the same repository share verified knowledge, with evidence re-checked per clone.
- **[RFC 0002: Streamable HTTP MCP transport](rfcs/0002-streamable-http-transport.md)**: an opt-in, loopback-by-default HTTP listener in the workspace daemon with stdio/HTTP parity.
- **[RFC 0003: Principals and token scopes](rfcs/0003-principals-and-token-scopes.md)**: CLI-issued tokens with `read`/`propose`/`write`/`review`/`admin` scopes, enforced at the tool-registry choke point; tokenless local stdio unchanged.
- **[RFC 0004: Deterministic context packs](rfcs/0004-deterministic-context-packs.md)**: byte-identical, offline-verifiable JSON context packets for `{project, commit, query, role, budget}`.

## Long-term Vision (v2.0+)

- **Distributed Project Knowledge**: Securely sharing project metadata across developer teams.
- **Predictive Prefetching**: Watching developer cursor movements to preemptively assemble context before an LLM query is even fired.
- **Language Server Protocol (LSP) Integration**: Bringing ContextOS directly into IDE hover states.

*Note: This roadmap is a living document and may change based on community feedback and emerging use cases.*
