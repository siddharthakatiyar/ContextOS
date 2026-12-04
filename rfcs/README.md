# ContextOS RFCs

An RFC ("request for comments") is a design document for a change that affects a public surface or a core invariant of ContextOS. RFCs live in this directory, beside the code they describe, so a design and its implementation can be reviewed in the same pull requests. The `docs/` directory is the documentation-site workspace and publishes user documentation, not proposals.

## When an RFC is needed

Write an RFC before implementing a change that:

- adds, removes or changes a stable surface listed in [STABILITY.md](../STABILITY.md): CLI commands and flags, MCP tool names and input schemas, or configuration keys;
- changes how projects, views or knowledge are identified, stored or migrated, or needs an [UPGRADING.md](../UPGRADING.md) entry;
- adds a transport, a network listener, authentication or anything else with a security boundary;
- changes a guarantee that agents depend on, such as evidence verification or retrieval determinism.

Bug fixes, internal refactors, performance work and documentation do not need an RFC.

## Guardrails

Every RFC must explain how it serves ContextOS's own goals, independent of any single downstream user:

1. **Fewer tokens and more accurate retrieval** for coding agents.
2. **Local-first, zero external services.** Nothing in core requires a network service, hosted database or account.
3. **Evidence-verified knowledge.** Saved facts and links stay tied to source evidence that ContextOS can re-check.
4. **Any agent via MCP.** No feature is specific to one agent, editor or model vendor.
5. **Stable, documented surfaces.** Changes respect [STABILITY.md](../STABILITY.md), are described in [UPGRADING.md](../UPGRADING.md) and are covered by upgrade tests (`scripts/legacy-upgrade-test.mjs`, `scripts/release-package-test.mjs`).
6. **No model calls in core.** Indexing, retrieval, ranking and verification are deterministic local computation.
7. **Not an orchestrator.** ContextOS supplies context and knowledge; it does not schedule, run or coordinate agents.
8. **Generic concepts only.** Designs use general concepts (project, view, principal, scope) rather than the vocabulary of one product or team.
9. **Remote and team features are opt-in.** Single-user, local stdio behaviour stays unchanged unless the user configures otherwise.

An RFC that cannot be justified against these guardrails should be rejected, however useful it is to one deployment.

## Process

```
Draft ──► Accepted ──► Implemented
  │
  └─────► Rejected (or Withdrawn)
```

1. **Draft.** Copy the structure of an existing RFC, take the next free number, and open a pull request that adds `rfcs/NNNN-short-title.md` with `Status: Draft`. Discussion happens on the pull request. Drafts may be merged so that they can be linked from the roadmap; a merged draft is not a commitment.
2. **Accepted.** The maintainer accepts the design by changing the status to `Accepted`, recording the date and the decisions taken on the open questions. Acceptance means the design is approved for implementation, not that it is scheduled.
3. **Implemented.** When the implementation ships, the status becomes `Implemented in vX.Y.Z` and the RFC links the CHANGELOG entry. Later changes to the design need a new RFC that supersedes the old one.
4. **Rejected / Withdrawn.** The RFC stays in the directory with the reason, so the discussion is not repeated.

### Stability of new surfaces

New CLI commands, MCP tools and configuration keys introduced by an RFC start as **experimental**: they are documented as such in the CHANGELOG and tool descriptions, may change in minor releases, and are not listed in [STABILITY.md](../STABILITY.md). A surface enters STABILITY.md only after it has shipped in at least one release and the maintainer decides to stabilize it. From then on the normal deprecation policy applies.

### Required sections

Each RFC has: Summary, Motivation, Detailed design, Data model / migration, Compatibility & stability, Security, Testing & acceptance, Alternatives, Open questions.

Statements about current behaviour cite the files and functions they come from. Anything the author has not verified in the code is marked **(unverified)**.

## Index

| RFC                                            | Title                          | Status   |
| ---------------------------------------------- | ------------------------------ | -------- |
| [0001](0001-remote-stable-project-identity.md) | Remote-stable project identity | Accepted |
| [0002](0002-streamable-http-transport.md)      | Streamable HTTP MCP transport  | Draft    |
| [0003](0003-principals-and-token-scopes.md)    | Principals and token scopes    | Draft    |
| [0004](0004-deterministic-context-packs.md)    | Deterministic context packs    | Draft    |
| [0006](0006-commit-pinned-views.md)            | Commit-pinned views            | Draft    |

Dependencies: 0003 depends on 0002 for remote use but also applies to local stdio. 0004 depends on 0001 and, for commit-pinned packs, on 0006 (commit-pinned views).
