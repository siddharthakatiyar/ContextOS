import os from 'node:os';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'node:path';
import { getWorkspaceRoot, resolveWithinWorkspace } from '../../utils/fs-guard.js';
import { validateCommandArguments } from '../../utils/command-guard.js';
import { loadConfig } from '../../config/index.js';
import { getErrorMessage } from '../../utils/errors.js';

const execFileAsync = promisify(execFile);

/**
 * Whether ctx_execute may run the target repository's own scripts (npm/npx),
 * which execute attacker-controlled package.json scripts / test files on a
 * hostile repo. Default OFF; enable via config `execAllowRepoScripts: true`
 * or env `CONTEXTOS_EXEC_ALLOW_SCRIPTS=1` for trusted repositories.
 */
export function repoScriptsAllowed(root?: string): boolean {
  const env = process.env.CONTEXTOS_EXEC_ALLOW_SCRIPTS;
  if (env !== undefined && env !== '') {
    return env !== '0' && env.toLowerCase() !== 'false';
  }
  try {
    return loadConfig({ cwd: root ?? getWorkspaceRoot() }).execAllowRepoScripts === true;
  } catch {
    return false;
  }
}

/**
 * Keep child processes useful for local builds while excluding ambient secrets
 * and runtime redirection knobs such as NODE_OPTIONS and npm_config_prefix.
 * This is an environment filter, not a process sandbox.
 */
export function buildExecutionEnv(cwd?: string): NodeJS.ProcessEnv {
  const allowedExact = new Set([
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SystemRoot',
    'ComSpec',
    'CI',
    'NODE_ENV',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'LC_COLLATE'
  ]);
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedExact) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (cwd) {
    // Force npm/npx writes and package resolution back under the validated cwd;
    // ambient npm_config_* values and user-level .npmrc files are untrusted.
    env.npm_config_prefix = cwd;
    env.npm_config_global = 'false';
    env.npm_config_cache = path.join(
      os.homedir(),
      '.contextos',
      'runtime',
      'npm-cache',
      crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 16)
    );
    env.npm_config_userconfig = process.platform === 'win32' ? 'NUL' : '/dev/null';
  }
  return env;
}

/**
 * Dangerous find(1) predicates: the first group executes commands or deletes files, the second
 * (GNU find) writes its output to a file.
 */
const FIND_DANGEROUS_FLAGS = new Set([
  '-exec',
  '-execdir',
  '-delete',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls'
]);

function hasDangerousFindFlag(args: string[]): boolean {
  return args.some((arg) => FIND_DANGEROUS_FLAGS.has(arg.toLowerCase()));
}

/** Block git flags that write output to an arbitrary file. */
function hasDangerousGitOutputFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === '--output' || lower.startsWith('--output=')) {
      return true;
    }
    // `-o` as output-redirect style (standalone or `-o<path>`)
    if (lower === '-o' || (lower.startsWith('-o') && lower.length > 2 && !lower.startsWith('--'))) {
      return true;
    }
  }
  return false;
}

function hasShortFlag(arg: string, flag: string): boolean {
  return arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes(flag);
}

/** git subcommands that ctx_execute runs. All are read-only; `branch` is further restricted. */
const ALLOWED_GIT_SUBCOMMANDS = ['status', 'log', 'diff', 'branch'];

/** `git branch` flags that only list or format output. Anything else can create or alter refs. */
const GIT_BRANCH_READ_FLAGS = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-l',
  '--list',
  '--show-current',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--color',
  '--no-color',
  '--column',
  '--no-column',
  '-i',
  '--ignore-case',
  '--abbrev',
  '--no-abbrev'
]);
const GIT_BRANCH_VALUE_FLAGS = ['--sort', '--format', '--abbrev', '--color', '--column'];
/** Flags that put `git branch` into list mode, where positional arguments are patterns/commits. */
const GIT_BRANCH_LIST_MODE_FLAGS = new Set([
  '-l',
  '--list',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at'
]);

/**
 * `git branch` creates, moves, copies and deletes branches unless it is restricted to listing.
 * Returns an error message, or null when the arguments only list branches.
 */
export function validateGitBranchArgs(args: readonly string[]): string | null {
  const rest = args.slice(1);
  let listMode = false;
  const positionals: string[] = [];
  for (const arg of rest) {
    if (arg === '--') return 'git branch: "--" is not allowed.';
    if (arg.startsWith('-')) {
      const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      const allowed =
        GIT_BRANCH_READ_FLAGS.has(name) ||
        (arg.includes('=') && GIT_BRANCH_VALUE_FLAGS.includes(name)) ||
        GIT_BRANCH_VALUE_FLAGS.includes(arg);
      if (!allowed) {
        return `git branch is limited to listing branches; option ${arg} is not allowed. Allowed: ${[
          ...GIT_BRANCH_READ_FLAGS
        ].join(', ')}, --sort=, --format=.`;
      }
      if (GIT_BRANCH_LIST_MODE_FLAGS.has(name)) listMode = true;
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 0 && !listMode) {
    return 'git branch with a positional argument creates a branch; add --list (or --contains/--merged/--points-at) to filter, or omit the argument.';
  }
  return null;
}

/** tsc flags that write files, or switch it into a build/emit mode. */
const TSC_WRITE_FLAGS = new Set([
  '--build',
  '-b',
  '--incremental',
  '-i',
  '--composite',
  '--tsbuildinfofile',
  '--generatetrace',
  '--generatecpuprofile',
  '--outfile',
  '--outdir',
  '--declarationdir'
]);

/**
 * Without repository-script opt-in, tsc is limited to type-checking: it must run with --noEmit
 * and may not use options that write build output, build info, traces or profiles.
 */
export function validateTscArgs(args: readonly string[], scriptsAllowed: boolean): string | null {
  if (scriptsAllowed) return null;
  let noEmit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    const name = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;
    if (TSC_WRITE_FLAGS.has(name)) {
      return `tsc option ${arg} can write files and is only allowed when execAllowRepoScripts is enabled. Use tsc --noEmit to type-check.`;
    }
    if (name === '--noemit') {
      const value = lower.includes('=')
        ? lower.slice(lower.indexOf('=') + 1)
        : args[i + 1]?.toLowerCase();
      noEmit = value !== 'false';
    }
  }
  return noEmit
    ? null
    : 'tsc is limited to type-checking (tsc --noEmit) unless execAllowRepoScripts is enabled.';
}

/** git options that run an external program or a textconv filter. Rejected after the subcommand. */
function hasGitExternalProgramFlag(args: readonly string[]): boolean {
  return args.some((arg) => {
    const lower = arg.toLowerCase();
    return lower === '--ext-diff' || lower === '--textconv' || lower === '--no-index';
  });
}

/**
 * Options injected into git invocations to blunt hostile repository configuration. They disable
 * the fsmonitor hook program, external diff drivers and textconv filters. This reduces, but does
 * not remove, the risk of a repository that ships its own .git/config; see SECURITY.md.
 */
export function hardenedGitArgs(args: readonly string[]): string[] {
  const [subcommand, ...rest] = args;
  const prefix = ['-c', 'core.fsmonitor=false', '-c', 'core.pager=cat'];
  const diffLike = subcommand === 'diff' || subcommand === 'log';
  return [...prefix, subcommand!, ...(diffLike ? ['--no-ext-diff', '--no-textconv'] : []), ...rest];
}

/** Reject options that make an allowed filesystem command follow symlinks. */
export function validateSymlinkFollowOptions(exe: string, args: readonly string[]): string | null {
  const command = exe.toLowerCase();
  const lowerArgs = args.map((arg) => arg.toLowerCase());

  if (
    lowerArgs.some(
      (arg) => arg === '--follow' || arg.startsWith('--follow=') || arg.startsWith('--dereference')
    )
  ) {
    return 'Symlink-following options are not allowed for confined execution.';
  }

  if (
    command === 'find' &&
    args.some((arg) => arg.toLowerCase() === '-follow' || hasShortFlag(arg, 'L'))
  ) {
    return 'find symlink-following options (-L, -follow) are not allowed.';
  }

  if (
    command === 'grep' &&
    args.some((arg) => arg.toLowerCase() === '--dereference-recursive' || hasShortFlag(arg, 'R'))
  ) {
    return 'grep recursive symlink-following options (-R, --dereference-recursive) are not allowed.';
  }

  if (
    command === 'ls' &&
    args.some((arg) => arg.toLowerCase() === '--dereference' || hasShortFlag(arg, 'L'))
  ) {
    return 'ls symlink-dereference options (-L, --dereference) are not allowed.';
  }

  // `tree -l` treats links to directories as directories; combined short
  // forms such as -al must be rejected as well.
  if (command === 'tree' && args.some((arg) => hasShortFlag(arg, 'l'))) {
    return 'tree symlink-following option (-l) is not allowed.';
  }

  return null;
}

export function registerExecuteTool(server: McpServer, rootOverride?: string) {
  server.tool(
    'ctx_execute',
    'Run one allowlisted command (no shell, pipes or redirects) inside the selected project. Always available: ls, cat, head, tail, wc, find (no -exec/-delete/-fprint*), grep, tree (no -o), read-only git (status, log, diff, and branch listing only), and tsc --noEmit. Only when execAllowRepoScripts or CONTEXTOS_EXEC_ALLOW_SCRIPTS=1 is set (off by default; trusted repositories only): npm test, npm run test|build|lint, npx vitest|jest, and tsc with emit. Absolute paths, .. traversal, symlink-following options and global npm options are rejected. 30 second timeout, 1 MB output buffer, output trimmed to 250 lines. Cannot install packages, commit, or modify git refs.',
    {
      command: z.string().describe('The shell command to execute'),
      cwd: z
        .string()
        .optional()
        .describe('Working directory for the command (defaults to current directory)')
    },
    async ({ command, cwd }) => {
      try {
        const cmdParts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
        if (cmdParts.length === 0) {
          return { content: [{ type: 'text', text: 'Empty command.' }], isError: true };
        }

        const exe = cmdParts[0] as string;
        const args: string[] = cmdParts.slice(1).map((arg) => {
          if (
            (arg.startsWith('"') && arg.endsWith('"')) ||
            (arg.startsWith("'") && arg.endsWith("'"))
          ) {
            return arg.slice(1, -1);
          }
          return arg;
        });

        const allowedCommands = [
          'ls',
          'cat',
          'head',
          'tail',
          'wc',
          'find',
          'grep',
          'tree',
          'npm',
          'npx',
          'tsc',
          'git'
        ];

        if (!allowedCommands.includes(exe)) {
          return {
            content: [
              {
                type: 'text',
                text: `Command not allowed. Allowed executables are: ${allowedCommands.join(', ')}`
              }
            ],
            isError: true
          };
        }

        const symlinkOptionError = validateSymlinkFollowOptions(exe, args);
        if (symlinkOptionError) {
          return {
            content: [{ type: 'text', text: symlinkOptionError }],
            isError: true
          };
        }

        if (exe === 'find' && hasDangerousFindFlag(args)) {
          return {
            content: [
              {
                type: 'text',
                text: 'Dangerous find flags (-exec, -execdir, -delete, -ok, -okdir) are not allowed.'
              }
            ],
            isError: true
          };
        }

        if ((exe === 'npm' || exe === 'npx') && !repoScriptsAllowed(rootOverride)) {
          return {
            content: [
              {
                type: 'text',
                text: "Running repository scripts (npm/npx) is disabled. These execute the indexed repository's own package.json scripts / test files, which is unsafe on untrusted repos. Enable for trusted repositories via config `execAllowRepoScripts: true` or env `CONTEXTOS_EXEC_ALLOW_SCRIPTS=1`."
              }
            ],
            isError: true
          };
        }

        if (exe === 'npm') {
          if (args[0] !== 'test' && args[0] !== 'run') {
            return {
              content: [
                { type: 'text', text: `Arbitrary npm commands are not allowed. Allowed: test, run` }
              ],
              isError: true
            };
          }
          if (args[0] === 'run') {
            const allowedScripts = ['test', 'build', 'lint'];
            if (!allowedScripts.includes(args[1])) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `Arbitrary npm run scripts are not allowed. Allowed scripts: ${allowedScripts.join(', ')}`
                  }
                ],
                isError: true
              };
            }
          }
        }

        if (exe === 'npx') {
          const allowedNpx = ['vitest', 'jest'];
          if (!allowedNpx.includes(args[0])) {
            return {
              content: [
                {
                  type: 'text',
                  text: `Arbitrary npx commands are not allowed. Allowed: ${allowedNpx.join(', ')}`
                }
              ],
              isError: true
            };
          }
        }

        if (exe === 'git') {
          if (!ALLOWED_GIT_SUBCOMMANDS.includes(args[0])) {
            return {
              content: [
                {
                  type: 'text',
                  text: `Arbitrary git commands are not allowed. Allowed: ${ALLOWED_GIT_SUBCOMMANDS.join(', ')}`
                }
              ],
              isError: true
            };
          }
          if (hasDangerousGitOutputFlag(args)) {
            return {
              content: [
                { type: 'text', text: 'Git output-redirect flags (--output, -o) are not allowed.' }
              ],
              isError: true
            };
          }
          if (hasGitExternalProgramFlag(args)) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'git --ext-diff, --textconv and --no-index are not allowed.'
                }
              ],
              isError: true
            };
          }
          const branchError = args[0] === 'branch' ? validateGitBranchArgs(args) : null;
          if (branchError) {
            return { content: [{ type: 'text', text: branchError }], isError: true };
          }
        }

        if (exe === 'tree' && args.some((arg) => hasShortFlag(arg, 'o'))) {
          return {
            content: [
              { type: 'text', text: 'tree -o writes output to a file and is not allowed.' }
            ],
            isError: true
          };
        }

        if (exe === 'tsc') {
          const tscError = validateTscArgs(args, repoScriptsAllowed(rootOverride));
          if (tscError) {
            return { content: [{ type: 'text', text: tscError }], isError: true };
          }
        }

        const root = rootOverride ?? getWorkspaceRoot();
        const targetCwd = cwd || root;
        const resolvedCwd = resolveWithinWorkspace(root, targetCwd);
        if (resolvedCwd === null) {
          return {
            content: [
              { type: 'text', text: `Execution outside workspace root (${root}) is not allowed.` }
            ],
            isError: true
          };
        }

        // Validate ordinary operands and the values hidden inside command
        // options such as npm's --prefix=../outside form.
        const argumentError = validateCommandArguments(root, resolvedCwd, args);
        if (argumentError) {
          return {
            content: [{ type: 'text', text: argumentError }],
            isError: true
          };
        }

        const finalArgs = exe === 'git' ? hardenedGitArgs(args) : args;
        const { stdout, stderr } = await execFileAsync(exe, finalArgs, {
          cwd: resolvedCwd,
          env: buildExecutionEnv(exe === 'npm' || exe === 'npx' ? resolvedCwd : undefined),
          timeout: 30000,
          maxBuffer: 1024 * 1024
        });

        const capOutput = (output: string) => {
          const lines = output.split('\n');
          if (lines.length <= 250) return output;
          const head = lines.slice(0, 200).join('\n');
          const tail = lines.slice(lines.length - 50).join('\n');
          return `${head}\n\n... [${lines.length - 250} lines omitted by ContextOS] ...\n\n${tail}`;
        };

        let output = '';
        if (stdout) output += `STDOUT:\n${capOutput(stdout)}\n`;
        if (stderr) output += `STDERR:\n${capOutput(stderr)}\n`;

        return {
          structuredContent: { stdout: capOutput(stdout), stderr: capOutput(stderr), exitCode: 0 },
          content: [
            { type: 'text', text: output || 'Command completed successfully with no output.' }
          ]
        };
      } catch (error) {
        const capOutput = (output: string) => {
          if (!output) return '';
          const lines = output.split('\n');
          if (lines.length <= 250) return output;
          const head = lines.slice(0, 200).join('\n');
          const tail = lines.slice(lines.length - 50).join('\n');
          return `${head}\n\n... [${lines.length - 250} lines omitted by ContextOS] ...\n\n${tail}`;
        };
        const failure =
          typeof error === 'object' && error !== null
            ? (error as { code?: unknown; stdout?: unknown; stderr?: unknown })
            : {};
        const exitCode =
          typeof failure.code === 'string' || typeof failure.code === 'number'
            ? failure.code
            : 'unknown';
        const stdoutText = typeof failure.stdout === 'string' ? failure.stdout : '';
        const stderrText = typeof failure.stderr === 'string' ? failure.stderr : '';
        return {
          structuredContent: {
            stdout: capOutput(stdoutText),
            stderr: capOutput(stderrText),
            exitCode
          },
          content: [
            {
              type: 'text',
              text: `Command failed with exit code ${exitCode}:\n\nSTDOUT:\n${capOutput(stdoutText)}\n\nSTDERR:\n${capOutput(stderrText)}\n\nError Message:\n${getErrorMessage(error)}`
            }
          ],
          isError: true
        };
      }
    }
  );
}
