import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliVersion = '0.27.2';
const cli = process.env.TREE_SITTER_CLI ?? 'tree-sitter';
// Language, GitHub repository, exact commit, and matching release tag (if any).
const pins = [
  ['c', 'tree-sitter/tree-sitter-c', 'b780e47fc780ddc8da13afa35a3f4ed5c157823d', 'v0.24.2'],
  ['cpp', 'tree-sitter/tree-sitter-cpp', 'f41e1a044c8a84ea9fa8577fdd2eab92ec96de02', 'v0.23.4'],
  [
    'csharp',
    'tree-sitter/tree-sitter-c-sharp',
    'd4bbe18103c3380c6454085e589d2610938da142',
    'v0.24.0'
  ],
  ['go', 'tree-sitter/tree-sitter-go', '1547678a9da59885853f5f5cc8a99cc203fa2e2c', 'v0.25.0'],
  ['java', 'tree-sitter/tree-sitter-java', '94703d5a6bed02b98e438d7cad1136c01a60ba2c', 'v0.23.5'],
  ['kotlin', 'fwcd/tree-sitter-kotlin', 'e1a2d5ad1f61f5740677183cd4125bb071cd2f30', '0.3.8'],
  ['python', 'tree-sitter/tree-sitter-python', '0e87bd70e972aff4e060d375166e750e3f498a8b', null],
  ['ruby', 'tree-sitter/tree-sitter-ruby', '8785f80df97f6b53a6005a5d842b8a1358fe3fdd', null],
  ['rust', 'tree-sitter/tree-sitter-rust', '77a3747266f4d621d0757825e6b11edcbf991ca5', 'v0.24.2'],
  ['swift', 'alex-pinkus/tree-sitter-swift', 'b241aa0192f5b2f9865c926914989864e782628c', null],
  [
    'tsx',
    'tree-sitter/tree-sitter-typescript',
    'f975a621f4e7f532fe322e13c4f79495e0a7b2e7',
    'v0.23.2'
  ],
  [
    'typescript',
    'tree-sitter/tree-sitter-typescript',
    'f975a621f4e7f532fe322e13c4f79495e0a7b2e7',
    'v0.23.2'
  ]
];

const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.join(root, 'grammars');
const env = { ...process.env };
delete env.TREE_SITTER_WASI_SDK_PATH;
delete env.TREE_SITTER_BINARYEN_PATH;

const version = execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim();
if (version.split(/\s+/)[1] !== cliVersion) {
  throw new Error(`Expected tree-sitter ${cliVersion}, found ${version}`);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'contextos-grammars-'));
const staged = path.join(work, 'output');
fs.mkdirSync(path.join(staged, 'licenses'), { recursive: true });
const run = (command, args, cwd) => execFileSync(command, args, { cwd, env, stdio: 'inherit' });
const sources = new Map();
const manifest = [];
try {
  for (const [language, slug, commit, tag] of pins) {
    const upstream = `https://github.com/${slug}`;
    const key = `${upstream}@${commit}`;
    let source = sources.get(key);
    if (!source) {
      source = path.join(work, language);
      fs.mkdirSync(source);
      run('git', ['init', '--quiet'], source);
      run('git', ['fetch', '--quiet', '--depth=1', upstream, commit], source);
      run('git', ['checkout', '--quiet', '--detach', commit], source);
      sources.set(key, source);
    }
    const licenseText = fs.readFileSync(path.join(source, 'LICENSE'));
    if (!/Permission is hereby granted, free of charge/.test(licenseText.toString())) {
      throw new Error(`Expected an MIT license for ${language}`);
    }
    fs.writeFileSync(path.join(staged, 'licenses', `${language}.txt`), licenseText);

    const grammar = ['typescript', 'tsx'].includes(language) ? path.join(source, language) : source;
    // Swift's upstream source commit has a grammar and scanner but omits parser.c.
    if (language === 'swift' && !fs.existsSync(path.join(grammar, 'src/parser.c'))) {
      run(cli, ['generate'], grammar);
    }
    const filename = `tree-sitter-${language}.wasm`;
    const wasm = path.join(staged, filename);
    run(cli, ['build', '--wasm', '--output', wasm, '.'], grammar);
    fs.chmodSync(wasm, 0o644);
    const sha256 = createHash('sha256').update(fs.readFileSync(wasm)).digest('hex');
    manifest.push({ language, upstream, commit, tag, cliVersion, sha256, license: 'MIT' });
  }
  fs.writeFileSync(path.join(staged, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.cpSync(staged, output, { recursive: true });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
