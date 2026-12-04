# Context-pack contract (draft)

**Status: draft; experimental implementation.** `contextos pack` and `contextos pack verify` implement commit-pinned mode (see [docs/CONTEXT_PACKS.md](../docs/CONTEXT_PACKS.md)); facts and links are returned empty until RFC 0006 defines knowledge at a commit. This directory holds the JSON Schema and
examples for the deterministic context-pack operation specified in
[RFC 0004](../rfcs/0004-deterministic-context-packs.md). RFC 0004 is normative;
this schema is its machine-checkable form. `ctx_pack`, `contextos pack` and the
packet shape stay experimental until at least one release ships commit-pinned
mode.

## Files

| File | What it is |
|---|---|
| `context-pack.v1.json` | JSON Schema (draft 2020-12) for both the request and the packet. The `schema` const discriminates them. |
| `examples/valid/*.json` | Documents that must validate. |
| `examples/invalid/*.json` | Documents that must be rejected; each exercises one rule. |
| `validate.sh` | Runs both sets with `npx --yes ajv-cli@5 --spec=draft2020`. |

## Documents

- **`contextos.pack.request/v1`** — `{schema, project, commit, query, role,
  budget, include}`. `commit` is a full object id; short ids and ref names are
  rejected. `role` is one of `implement`, `review`, `debug`, `test`, `explore`.
  `budget.tokens` is 256–32000 and counted with the exact tokenizer.
- **`contextos.pack/v1`** — the closed packet: normalized `request`, `project`
  identity and commit, `engine` versions, `index` (view or commit mode),
  `budget`, ranked `items`, `knowledge` facts and links, `omitted` counts, and a
  `digest`.

Packets are serialized with `canonicalJson` after `undefined` properties are
dropped: sorted keys, no insignificant whitespace, UTF-8, arrays in schema
order. They contain no timestamps, latencies, session ids or absolute paths.

## Items, tiers and hashes

Every item carries `path`, `range`, `blob`, `fileSha256`, `chunkHash`, `tier`
and an optional `symbol`.

- **`full`** — the chunk's complete verbatim range. `content`, when present, is
  exactly the blob bytes `[startByte, endByte)` decoded as UTF-8.
- **`ref`** — a reference with no `content`. It stands where a stub would; the
  human-readable label is derived by consumers and is not in the packet.

The compiler's `stub` tier is never used, and compiler rendering (comment
stripping, config minification, mini-snippets, session dedup) never reaches a
packet. Both tiers carry range and hashes so a reference-only packet
(`include.content: false`) is the same packet with `content` stripped: same item
selection, same `budget.used`.

`reason` (`rank`, `score`, `signals`) is required on `full` items. RFC 0004's
ref-item field list does not mention it, so it is optional on `ref` items. See
the open questions.

## `budget.used` and `contextos.pack.render/v1`

`budget.used` is defined independently of `include.content` and of what is
serialized. It is the exact-tokenizer count of the concatenation, in item order,
of:

1. for each `full` item, `<path>:<startLine>-<endLine>\n` followed by the blob
   bytes of its range and a newline (read from the blob when `content` is
   absent);
2. for each `ref` item, the single line
   `<path>:<startLine>-<endLine> <symbol or "-">\n`;
3. for each fact and link, its `content` text (facts) or
   `<source> <type> <target>` (links), each followed by a newline.

This string is the `contextos.pack.render/v1` text. One function, shared by
`pack` and `pack verify`, implements it. `budget.used` must be ≤
`budget.tokens`.

## What the schema cannot check

`contextos pack verify` enforces these; the schema documents them but cannot
express them:

- `endByte > startByte` and the range lies within the blob.
- `content` byte equality for `full` items, and that `path` at `commit`
  resolves to `blob`.
- `budget.used` equals the `contextos.pack.render/v1` count and is ≤
  `budget.tokens`.
- `digest` equals `sha256(canonicalJson(packet without digest))`.
- Every fact and link evidence record holds at `commit`; failures move to
  `omitted.byReason.evidence`.
- Determinism itself: same request, same `engine` and same index content give a
  byte-identical packet.

## Validation

```
contracts/validate.sh
```

The script uses `ajv-cli@5` through `npx`, so it needs network access the first
time (npm caches it afterwards). It exits non-zero if a valid example is
rejected or an invalid example is accepted. No package.json dependency is added.

## Versioning

1. `contextos.pack/v1` is versioned independently of the package version.
   Breaking packet changes bump to `v2`, and `pack verify` keeps validating
   every older schema it has shipped.
2. Adding an optional field is additive. Removing a field, changing a type,
   tightening a constraint or removing an enum value is breaking.
3. `engine.contextos`, `engine.ranker`, `engine.chunker` and `engine.tokenizer`
   describe what produced a packet. A different ContextOS version may produce a
   different packet and must say so there.
4. In HEAD-view mode `index.viewId` and `index.generation` are local, so packets
   from two machines differ in those fields only, until commit-pinned mode
   exists.

## Open questions

1. **Link evidence shape.** RFC 0004's packet example shows link evidence as
   strings (`"evidence": ["…"]`), while its prose says every evidence entry is
   checked against the commit "in the same way" as facts. This schema encodes
   the prose: arrays of the same portable evidence records. Confirm before
   `pack` ships.
2. **`reason` on `ref` items.** Optional here because the RFC's ref field list
   omits it. Should it be required (uniform selection story) or forbidden
   (strict reading of the list)?
3. **`include` defaults.** All three flags are required so a request has no
   ambiguous defaults. If the CLI should default them, say which values.
4. **`chunkHash` format.** Constrained to sha256 hex because
   `hashContent` (`src/utils/hash.ts`) is sha256. If the chunker ever changes
   algorithm, this constraint and `pack verify` must change together.
5. **Empty packs.** `items`, `facts` and `links` may be empty. Should a pack
   that selects nothing fail instead, so a consumer never silently gets an empty
   context?
6. **`omitted.byReason`** requires `budget` and `duplicate` and allows
   `evidence`. Other reasons (ignored paths, budget floor) may need names.
7. **Signing.** `digest` proves integrity, not origin. Signing remains out of
   scope, as RFC 0004 says.
