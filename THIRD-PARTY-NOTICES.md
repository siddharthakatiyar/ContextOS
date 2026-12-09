# Third-party license and provenance inventory

This inventory records the dependency and asset metadata available in this
checkout. It is provided for engineering and release review; it is not legal
advice, a license certification, or a substitute for the license and notice
files shipped by each upstream project.

## Reproducible dependency record

The machine-readable dependency record is [`docs/sbom.cdx.json`](docs/sbom.cdx.json).
The CycloneDX 1.5 SBOM combines the npm lockfile and the bundled grammar manifest.

```bash
npm sbom --sbom-format cyclonedx --package-lock-only | node scripts/generate-sbom.mjs > docs/sbom.cdx.json
```

The current root package is `@siddharthakatiyar/contextos@1.3.2`; the `docs`
workspace is `docs@1.3.2`. The lockfile contains 914 package locations (the
root project is excluded from that count), and the SBOM contains 925 component
records plus 926 dependency records, including 12 bundled grammars. npm's SBOM writer omits license objects
for the private workspace and for the `sqlite-vec` package entries; those
metadata gaps are called out below rather than inferred.

The lockfile license metadata currently groups as follows:

| SPDX/package license metadata                  | Package locations |
| ---------------------------------------------- | ----------------: |
| MIT                                            |               717 |
| Apache-2.0                                     |                47 |
| ISC                                            |                47 |
| BSD-3-Clause                                   |                23 |
| BSD-2-Clause                                   |                14 |
| MPL-2.0                                        |                25 |
| LGPL-3.0-or-later                              |                10 |
| BlueOak-1.0.0                                  |                 9 |
| MIT OR Apache                                  |                 6 |
| Apache-2.0 AND LGPL-3.0-or-later               |                 3 |
| (MIT OR CC0-1.0)                               |                 3 |
| License field absent (workspace/link metadata) |                 2 |
| CC-BY-4.0                                      |                 2 |
| Apache-2.0 AND LGPL-3.0-or-later AND MIT       |                 1 |
| Python-2.0                                     |                 1 |
| (MIT OR WTFPL)                                 |                 1 |
| CC0-1.0                                        |                 1 |
| (BSD-2-Clause OR MIT OR Apache-2.0)            |                 1 |
| Unlicense                                      |                 1 |
| 0BSD                                           |                 1 |

The summary is derived from `package-lock.json`; package metadata and upstream
notice files remain authoritative for the complete text of each license.

## Direct and native dependencies requiring attention

The root runtime dependencies are listed in `package.json` and represented in
the SBOM. The following entries have native code, dual licensing, or bundled
third-party material that deserves an explicit release check:

| Package                                                      | Installed version | Metadata                                                                             | Upstream source or notice                                                                                                                                   |
| ------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite-vec` and the platform package `sqlite-vec-linux-x64` | 0.1.9             | `MIT OR Apache` in npm metadata; v0.1.9 offers the MIT License or Apache License 2.0 | [MIT text](https://github.com/asg017/sqlite-vec/blob/v0.1.9/LICENSE-MIT) and [Apache text](https://github.com/asg017/sqlite-vec/blob/v0.1.9/LICENSE-APACHE) |
| `better-sqlite3`                                             | 12.10.0           | MIT                                                                                  | [WiseLibs/better-sqlite3](https://github.com/WiseLibs/better-sqlite3)                                                                                       |
| `onnxruntime-node` and `onnxruntime-common`                  | 1.30.0            | MIT                                                                                  | [ONNX Runtime license](https://github.com/microsoft/onnxruntime/blob/main/LICENSE)                                                                          |
| `@huggingface/transformers`                                  | 4.3.0             | Apache-2.0                                                                           | [Transformers.js license](https://github.com/huggingface/transformers.js/blob/main/LICENSE)                                                                 |
| `sharp` and `@img/sharp-linux-x64`                           | 0.35.5            | Apache-2.0                                                                           | [sharp repository](https://github.com/lovell/sharp)                                                                                                         |
| `@img/sharp-libvips-linux-x64` and musl variant              | 1.3.4             | LGPL-3.0-or-later in package metadata                                                | [sharp-libvips third-party notices](https://github.com/lovell/sharp-libvips/blob/main/THIRD-PARTY-NOTICES.md); [libvips project](https://www.libvips.org/)  |
| `web-tree-sitter` | 0.27.2 | MIT | [Tree-sitter](https://github.com/tree-sitter/tree-sitter) |

The `sharp` and libvips packages are transitive dependencies of the
Transformers package. ContextOS's embedding path processes text and does not
pass repository images to `sharp`; this does not remove the notice obligations
for any redistribution that includes those packages. The platform packages
listed above are optional in npm's graph, so the exact native set depends on
the target operating system and architecture.

The runtime embedding model is `sentence-transformers/all-MiniLM-L6-v2`, loaded
on demand into `~/.contextos/models`. The model is not downloaded by the SBOM
or by this inventory. Review its [model card and license metadata](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
when a release includes a populated model cache or redistributes model files.

## Bundled Tree-sitter grammars

The package includes the upstream MIT license texts in [`grammars/licenses/`](grammars/licenses/).
The [grammar manifest](grammars/manifest.json) records full commit IDs and WASM checksums.

| Grammar | Upstream commit | License |
| --- | --- | --- |
| `c` | [tree-sitter/tree-sitter-c@b780e47fc780](https://github.com/tree-sitter/tree-sitter-c/tree/b780e47fc780ddc8da13afa35a3f4ed5c157823d) | MIT |
| `cpp` | [tree-sitter/tree-sitter-cpp@f41e1a044c8a](https://github.com/tree-sitter/tree-sitter-cpp/tree/f41e1a044c8a84ea9fa8577fdd2eab92ec96de02) | MIT |
| `csharp` | [tree-sitter/tree-sitter-c-sharp@d4bbe18103c3](https://github.com/tree-sitter/tree-sitter-c-sharp/tree/d4bbe18103c3380c6454085e589d2610938da142) | MIT |
| `go` | [tree-sitter/tree-sitter-go@1547678a9da5](https://github.com/tree-sitter/tree-sitter-go/tree/1547678a9da59885853f5f5cc8a99cc203fa2e2c) | MIT |
| `java` | [tree-sitter/tree-sitter-java@94703d5a6bed](https://github.com/tree-sitter/tree-sitter-java/tree/94703d5a6bed02b98e438d7cad1136c01a60ba2c) | MIT |
| `kotlin` | [fwcd/tree-sitter-kotlin@e1a2d5ad1f61](https://github.com/fwcd/tree-sitter-kotlin/tree/e1a2d5ad1f61f5740677183cd4125bb071cd2f30) | MIT |
| `python` | [tree-sitter/tree-sitter-python@0e87bd70e972](https://github.com/tree-sitter/tree-sitter-python/tree/0e87bd70e972aff4e060d375166e750e3f498a8b) | MIT |
| `ruby` | [tree-sitter/tree-sitter-ruby@8785f80df97f](https://github.com/tree-sitter/tree-sitter-ruby/tree/8785f80df97f6b53a6005a5d842b8a1358fe3fdd) | MIT |
| `rust` | [tree-sitter/tree-sitter-rust@77a3747266f4](https://github.com/tree-sitter/tree-sitter-rust/tree/77a3747266f4d621d0757825e6b11edcbf991ca5) | MIT |
| `swift` | [alex-pinkus/tree-sitter-swift@b241aa0192f5](https://github.com/alex-pinkus/tree-sitter-swift/tree/b241aa0192f5b2f9865c926914989864e782628c) | MIT |
| `tsx` | [tree-sitter/tree-sitter-typescript@f975a621f4e7](https://github.com/tree-sitter/tree-sitter-typescript/tree/f975a621f4e7f532fe322e13c4f79495e0a7b2e7) | MIT |
| `typescript` | [tree-sitter/tree-sitter-typescript@f975a621f4e7](https://github.com/tree-sitter/tree-sitter-typescript/tree/f975a621f4e7f532fe322e13c4f79495e0a7b2e7) | MIT |

## Repository assets and provenance

The following tracked assets have no creator, source URL, or license metadata
in this repository. Their ownership and redistribution rights are therefore
unresolved; no ownership is asserted here.

| Asset                               | SHA-256                                                            | Provenance status                                         |
| ----------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------- |
| `docs/public/query-where.gif`       | `119045fe65e8115b20613f4374b8d2d6b599d4c60036b15008fdb6c8894c2aa1` | Repository-local GIF; source/creator/license not recorded |
| `docs/public/without-contextos.gif` | `817bbc60ab1e3df3ab1e506e78b71c4df390792a6b0c57e24b892ac8a2c7ff33` | Repository-local GIF; source/creator/license not recorded |
| `docs/src/app/icon.svg`             | `71841fd9045f3790bfd477b6896da344268c59f676e90bc2726a97eb28d930df` | Repository-local SVG; attribution/license not recorded    |

The docs homepage also references an external Product Hunt badge SVG at
`api.producthunt.com`; it is not bundled in this repository. The app uses
`next/font/google` for the Geist and Geist Mono families. A docs build emits
those downloaded WOFF2 assets into generated output; the upstream
[`vercel/geist-font` license](https://github.com/vercel/geist-font/blob/main/LICENSE.txt)
identifies the font software as SIL Open Font License 1.1 (also published as
[`OFL.txt`](https://github.com/vercel/geist-font/blob/main/OFL.txt)). The font
files are generated output rather than tracked source files; retain the
upstream license and attribution when redistributing a captured static build.

Generated `docs/out/` files, the local `.contextos` databases, npm caches, and
model caches are build or runtime state rather than tracked source assets and
are not part of the checked-in provenance record.

## Updating this record

After changing manifests, regenerate the SBOM and review native package notice
files again. Keep package-provided license texts and third-party notices with
any distributable artifact that bundles those dependencies.
