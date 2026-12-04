# Contributing to ContextOS

First off, thank you for considering contributing to ContextOS! It's people like you that make ContextOS such a great tool.

## Getting Started

1. **Fork & Clone**: Fork the repository and clone your fork locally.
2. **Install Dependencies**: We use npm. Run `npm install` in the project root. (Requires Node.js >=22.12.0, matching `engines` in `package.json`.)
3. **Build**: Run `npm run build` to compile the TypeScript into `dist/` (required for the `contextos` bin). Use `npm run dev` for watch mode during development.

## Development Workflow

- **Run locally**: You can use `npx tsx bin/contextos.ts` for quick local testing without having to run a full build each time.
- **Formatting**: We use Prettier. Before submitting a PR, run `npm run format`.
- **Linting**: We use ESLint. Check for issues using `npm run lint`.
- **Testing**: We use Vitest. Run the test suite with `npm test`.

## Architecture Primer

If you are looking to contribute to the core retrieval engine, you should start by exploring:
- `src/core/retrieval/index.ts`: The entrypoint for the semantic retrieval pipeline.
- `src/core/indexer/`: Code that parses files via AST, chunks them, and stores them in SQLite.
- `src/core/compiler/`: Code that handles token budgeting and creates the final compressed LLM prompt.

For documentation, check out the `docs/` Next.js application.

## Submitting a Pull Request

1. **Create a branch**: `git checkout -b feature/your-feature-name`
2. **Commit your changes**: Write clear, descriptive commit messages.
3. **Write tests**: If you are adding a new feature or fixing a bug, please write a corresponding test in the `tests/` folder.
4. **Push & Open PR**: Push to your fork and open a Pull Request against our `main` branch. Ensure the CI pipeline passes.

## Questions?

See [SUPPORT.md](SUPPORT.md) for where to ask questions, report bugs and report security issues. You can also reach out to the maintainer on X [@siddharthakat25](https://x.com/siddharthakat25) or open a discussion if you need help navigating the codebase!

## Rebuilding parser grammars

ContextOS ships the 12 grammar WASMs and their upstream license texts in
`grammars/`. Rebuilding requires Git, the project's supported Node.js version,
and the [Tree-sitter CLI 0.27.2](https://github.com/tree-sitter/tree-sitter/releases/tag/v0.27.2).
Put `tree-sitter` on your PATH or set `TREE_SITTER_CLI` to its absolute path.
The CLI downloads its pinned WASI SDK and Binaryen toolchains on first use.

Dependabot tracks npm dependencies. Grammar updates are manual. Edit the
language's upstream commit and matching tag in `scripts/build-grammars.mjs`
(use `null` for an untagged commit), then run:

```bash
node scripts/build-grammars.mjs
npm sbom --sbom-format cyclonedx --package-lock-only | node scripts/generate-sbom.mjs > docs/sbom.cdx.json
npm test -- tests/parser tests/chunker
npm run build
PACKAGE_TARBALL=$(npm pack --silent)
npm run test:packed-install -- "$PACKAGE_TARBALL"
```

Update the corresponding entry in `THIRD-PARTY-NOTICES.md` and commit the
regenerated WASMs, manifest, license texts, and SBOM. Run the grammar build
twice and compare the manifest SHA-256 values when updating the pins.
