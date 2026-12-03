# Security Policy

## Supported Versions

From v1.0.0 onward, only the latest patch release of the current major version is supported with security patches.

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | :white_check_mark: |
| < 1.0.0 | :x:                |

## Reporting a Vulnerability

Please do not report security vulnerabilities through public GitHub issues. 

If you believe you have found a security vulnerability in ContextOS, please report it to us via email at **siddharthakatiyar25@gmail.com**.

We take all security vulnerabilities seriously. Thank you for improving the security of ContextOS!

### Scope

We are particularly interested in:
- Path traversal vulnerabilities during indexing (e.g., escaping the workspace).
- SQL injection vulnerabilities in SQLite queries.
- Remote Code Execution (RCE) via malicious repositories.
- Denial of Service (DoS) vectors targeting the background daemon.

## Running ContextOS on untrusted repositories

ContextOS serves context from whatever repository it points at. Two things to know when that repository is not fully trusted:

- **`ctx_execute` repository scripts are opt-in.** The `ctx_execute` MCP tool can run `npm test`, `npm run build|lint`, `npx vitest|jest` and `tsc` with emit only when `execAllowRepoScripts: true` is configured (or `CONTEXTOS_EXEC_ALLOW_SCRIPTS=1` is set). These commands execute the target repository's `package.json` scripts and test files, so keep the setting disabled for untrusted repositories. Without the opt-in, only read-only commands remain: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `find` (without `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint*` or `-fls`), `tree` (without `-o`), `git status|log|diff`, `git branch` restricted to listing, and `tsc --noEmit`.
- **File access is confined to the workspace root.** The file-reading and indexing MCP tools resolve every path against `CONTEXTOS_REPO_ROOT` and reject anything that escapes it — including via `..` segments and symlinks.
- **`git` on a repo shipped with its own `.git`.** `ctx_execute` allows read-only `git status|log|diff` and list-only `git branch`. A repository *delivered as a directory containing an attacker-controlled `.git/config`* (e.g. an extracted archive rather than a normal `git clone`) can configure programs that git runs for these commands: `core.fsmonitor`, `diff.external`, textconv filters and `filter.<name>.clean` drivers selected through `.gitattributes`. ContextOS runs git with `core.fsmonitor=false`, `--no-ext-diff` and `--no-textconv`, and rejects `--ext-diff`, `--textconv` and `--no-index`, which closes the first three. Clean filters cannot be disabled generically, so a fully-untrusted, pre-packaged repository still needs an OS-level sandbox. A normal `git clone` writes a fresh, safe `.git/config` and carries none of this risk.
- **Review and maintenance approvals are not human authentication.** `ctx_maintain` confirmation tokens prove that a dry-run preview is current and unchanged; the same agent that requested the preview can submit the token. Human approval comes from the agent client's own permission prompt, so keep `ctx_maintain` and `ctx_execute` on prompt (they advertise `destructiveHint`). Set `CONTEXTOS_MAINTENANCE_READONLY=1` or `maintenance.allowAgentMutations: false` to disable maintenance mutations at the daemon, and leave `CONTEXTOS_ALLOW_AGENT_REVIEW` unset so agents cannot accept, reject or promote knowledge. In review mode (`knowledge.review` or `CONTEXTOS_REVIEW_MODE=1`) agent-requested `verified` status is downgraded to `proposed`; only writes with `provenance: "user"`, which require evidence, stay verified. `author`, `model` and `task_id` are caller-supplied labels, not verified identities.
- **Reads are confined to the workspace, not filtered.** `ctx_read_file`, `ctx_expand` and `ctx_execute cat|head|tail|grep` can read any file under the project root, including `.env` files, if it is not ignored. Keep secrets out of indexed projects or use client-side deny rules.

## Dependency and runtime notes

The current lockfile was checked with `npm audit` for both the full graph and
the production graph; both reports contained zero vulnerabilities at the time
of this release. Re-run the audit after dependency changes because transitive
metadata and advisories can change.

- **`onnxruntime-node` → `adm-zip`** is used by the ONNX Runtime package
  installer. ContextOS does not accept repository-provided model archives; it
  requests the fixed `sentence-transformers/all-MiniLM-L6-v2` model through the
  Transformers runtime and keeps its cache under `~/.contextos/models`.
- **`sharp` / libvips** is an optional transitive dependency of
  `@huggingface/transformers`. ContextOS's embedding path is text-only and does
  not pass repository images to `sharp`. The installed libvips package carries
  LGPL-3.0-or-later metadata; see the repository's third-party inventory for
  redistribution notes.
- **Optional CUDA files:** on Linux x64, `onnxruntime-node` may download CUDA
  provider files during installation. CPU-only installations can set
  `ONNXRUNTIME_NODE_INSTALL=skip`; this retains the bundled CPU runtime and
  avoids that optional download.
