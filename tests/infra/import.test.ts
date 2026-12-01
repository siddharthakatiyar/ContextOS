import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';
import { deleteByTask } from '../../src/core/knowledge/review.js';
import { importInfra, listInfra, INFRA_AUTHOR } from '../../src/core/infra/index.js';
import { planInfra, type InfraChunk } from '../../src/core/infra/plan.js';
import { parseInfra } from '../../src/core/parser/infra-parser.js';
import { GraphStore } from '../../src/core/knowledge/graph-store.js';
import { chunkInfra } from '../../src/core/chunker/infra-chunker.js';

let fixture: Awaited<ReturnType<typeof createFixtureGroup>> | undefined;
afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
  vi.unstubAllEnvs();
});
const fakeToken = ['super', 'private'].join('-');
const fakePassword = ['private', 'password'].join('-');
const fakeApiKey = ['fixture', 'key', 'x'.repeat(12)].join('-');
const compose = `services:
  app:
    build: .
    command: ["curl", "--password=${fakePassword}", "--token=${fakeToken}", "--api-key", "${fakeApiKey}"]
    ports: ['8080:80']
    environment:
      REDIS_HOST: redis
      PRIVATE_TOKEN: ${fakeToken}
    depends_on: [redis]
    volumes: [cache:/cache]
  worker:
    image: worker:1
    environment:
      REDIS_HOST: redis
  redis:
    image: redis:7
volumes:
  cache:
`;
async function setup() {
  fixture = await createFixtureGroup();
  const source = fixture.sources[0];
  const runtime = fixture.runtime.get(source);
  fs.writeFileSync(path.join(source.rootPath, 'docker-compose.yml'), compose);
  fs.writeFileSync(
    path.join(source.rootPath, 'Dockerfile'),
    'FROM node:22\nEXPOSE 80\nENTRYPOINT ["node", "server.js"]\n'
  );
  fs.writeFileSync(
    path.join(source.rootPath, 'infra.tf'),
    'resource "aws_sqs_queue" "jobs" { name = "private" }\n'
  );
  fs.writeFileSync(
    path.join(source.rootPath, 'deployment.yaml'),
    `apiVersion: v1
kind: List
items:
  - apiVersion: apps/v1
    kind: Deployment
    metadata: {name: app}
    spec:
      template:
        spec:
          containers:
            - name: app
              image: node:22
              envFrom:
                - configMapRef: {name: app-config}
                - secretRef: {name: app-secret}
  - apiVersion: v1
    kind: ConfigMap
    metadata: {name: app-config}
    data: {HOST: private}
  - apiVersion: v1
    kind: Secret
    metadata: {name: app-secret}
    stringData: {password: ${fakePassword}}
`
  );
  await runtime.index(true);
  return {
    fixture,
    source,
    runtime,
    scope: { home: fixture.registry.home, viewIds: [source.repoId] }
  };
}
function graphRows(home: string, table = 'verified_facts') {
  const db = new Database(path.join(home, 'graph.db'), { readonly: true });
  try {
    return db.prepare(`SELECT id, status, author, payload FROM ${table}`).all() as {
      id: string;
      status: string;
      author: string;
      payload: string;
    }[];
  } finally {
    db.close();
  }
}

describe('indexed infrastructure import', () => {
  it('persists sanitized inventories and exact evidence, and reruns without duplicates', async () => {
    const { scope, source, runtime, fixture } = await setup();
    const report = await importInfra({ scope });
    expect(report.views[0].facts).toBe(9); // 3 compose + mapped Docker + stage + TF + 3 k8s
    expect(report.views[0].links).toBe(3);
    const facts = graphRows(scope.home);
    expect(facts).toHaveLength(9);
    for (const row of facts) {
      const data = JSON.parse(row.payload);
      expect(row).toMatchObject({ status: 'verified', author: INFRA_AUTHOR });
      expect(data).toMatchObject({ provenance: 'code', scope: 'view', scopeId: source.repoId });
      expect(data.evidence.length).toBeGreaterThan(0);
      expect(
        data.evidence.every(
          (e: { generation: number }) => e.generation === report.views[0].generation
        )
      ).toBe(true);
    }
    const text = JSON.stringify(facts);
    const graph = new GraphStore({
      home: scope.home,
      resolve: (viewId) => ({
        source: fixture.registry.resolve(viewId),
        db: fixture.runtime.get(fixture.registry.resolve(viewId)).db.getInstance()
      })
    });
    try {
      const outputs = [
        text,
        JSON.stringify(runtime.db.getInstance().prepare('SELECT * FROM chunks').all()),
        JSON.stringify(runtime.db.getInstance().prepare('SELECT * FROM chunks_fts').all()),
        JSON.stringify(graph.exportKnowledge([source.repoId])),
        JSON.stringify(report),
        JSON.stringify(listInfra(scope))
      ];
      for (const output of outputs) {
        for (const value of [fakeToken, fakePassword, fakeApiKey]) {
          expect(output).not.toContain(value);
        }
      }
    } finally {
      graph.close();
    }
    expect(text).not.toContain('server.js'); // executable only
    expect(text).toContain('REDIS_HOST');
    expect(
      JSON.parse(
        facts.find((row) => JSON.parse(row.payload).content.includes('aws_sqs_queue'))!.payload
      ).category
    ).toBe('queue');
    const links = graphRows(scope.home, 'verified_links');
    expect(links.every((row) => JSON.parse(row.payload).evidence.length === 2)).toBe(true);
    expect(links.every((row) => JSON.parse(row.payload).provenance.kind === 'code')).toBe(true);
    expect(links.some((row) => JSON.parse(row.payload).rationale.includes('depends_on'))).toBe(
      true
    );
    expect(
      links.filter((row) => JSON.parse(row.payload).rationale.includes('secretRef'))
    ).toHaveLength(1);
    await importInfra({ scope });
    expect(
      graphRows(scope.home)
        .map((r) => r.id)
        .sort()
    ).toEqual(facts.map((r) => r.id).sort());
    expect(
      graphRows(scope.home, 'verified_links')
        .map((r) => r.id)
        .sort()
    ).toEqual(links.map((r) => r.id).sort());
    expect(listInfra(scope)).toHaveLength(12);
    expect(report.skipped.some((s) => s.reason.includes('hosts are redacted'))).toBe(true);
  });

  it('updates service+kind identity in place and retains disappeared evidence as stale', async () => {
    const { scope, source, runtime } = await setup();
    await importInfra({ scope });
    const before = graphRows(scope.home);
    const app = before.find(
      (r) =>
        JSON.parse(r.payload).content.includes('compose-service app') &&
        !JSON.parse(r.payload).content.includes('"stage"')
    )!;
    fs.writeFileSync(
      path.join(source.rootPath, 'docker-compose.yml'),
      compose.replace('8080:80', '9090:80')
    );
    await runtime.index(true);
    await importInfra({ scope });
    const updated = graphRows(scope.home).find((r) => r.id === app.id)!;
    expect(updated.status).toBe('verified');
    expect(JSON.parse(updated.payload).content).toContain('9090:80');
    expect(graphRows(scope.home)).toHaveLength(before.length);
    const linkIds = graphRows(scope.home, 'verified_links')
      .map((row) => row.id)
      .sort();
    fs.writeFileSync(
      path.join(source.rootPath, 'docker-compose.yml'),
      compose
        .replace('8080:80', '9090:80')
        .replace('services:\n', 'services:\n  first: {image: first:1}\n')
    );
    await runtime.index(true);
    await importInfra({ scope });
    expect(graphRows(scope.home)).toHaveLength(before.length + 1);
    expect(
      graphRows(scope.home, 'verified_links')
        .map((row) => row.id)
        .sort()
    ).toEqual(linkIds);
    expect(graphRows(scope.home).find((row) => row.id === app.id)?.status).toBe('verified');
    fs.unlinkSync(path.join(source.rootPath, 'infra.tf'));
    await runtime.index(true);
    await importInfra({ scope });
    const removed = graphRows(scope.home).find((r) =>
      JSON.parse(r.payload).content.includes('terraform-block')
    )!;
    expect(removed.status).toBe('stale');
    expect(JSON.parse(removed.payload).staleReason).toBe('file deleted');
    expect(listInfra(scope).find((r) => r.id === removed.id)?.status).toBe('stale');
    fs.writeFileSync(
      path.join(source.rootPath, 'infra.tf'),
      'resource "aws_sqs_queue" "jobs" { name = "private" }\n'
    );
    await runtime.index(true);
    await importInfra({ scope });
    expect(listInfra(scope).find((row) => row.id === removed.id)?.status).toBe('verified');
  });

  it('dry run leaves graph records and lifecycle timestamps unchanged and respects selected view', async () => {
    const { scope, fixture } = await setup();
    expect(fs.existsSync(path.join(scope.home, 'graph.db'))).toBe(false);
    await importInfra({ scope, dryRun: true });
    expect(fs.existsSync(path.join(scope.home, 'graph.db'))).toBe(false);
    await importInfra({ scope });
    const before = graphRows(scope.home);
    const links = graphRows(scope.home, 'verified_links');
    const plan = await importInfra({ scope, dryRun: true });
    expect(plan.dryRun).toBe(true);
    expect(graphRows(scope.home)).toEqual(before);
    expect(graphRows(scope.home, 'verified_links')).toEqual(links);
    expect(plan.views).toHaveLength(1);
    expect(listInfra({ home: scope.home, viewIds: [fixture.sources[1].repoId] })).toEqual([]);
  });

  it('respects disabled infra and supports group selectors without importing other authors', async () => {
    const { scope, source } = await setup();
    const group = await importInfra({ scope: 'group:foundation-130', dryRun: true });
    expect(group.views).toHaveLength(3);
    fs.mkdirSync(path.join(source.rootPath, '.contextos'), { recursive: true });
    fs.writeFileSync(
      path.join(source.rootPath, '.contextos/config.json'),
      JSON.stringify({ indexing: { infra: false } })
    );
    const disabled = await importInfra({ scope });
    expect(disabled.views).toEqual([]);
    expect(disabled.skipped[0].reason).toContain('disabled');
    expect(listInfra(scope)).toEqual([]);
  });

  it('refuses stale generations and does not recover unindexed filesystem data', async () => {
    const { scope, source } = await setup();
    fs.writeFileSync(
      path.join(source.rootPath, 'docker-compose.yml'),
      compose + '\n# not indexed\n'
    );
    await expect(importInfra({ scope })).rejects.toThrow(/changed since indexing/);
    expect(graphRows(scope.home)).toEqual([]);
  });

  it('initializes an existing empty graph before listing and importing', async () => {
    const { scope } = await setup();
    const file = path.join(scope.home, 'graph.db');
    expect(fs.existsSync(file)).toBe(false);
    new Database(file).close(); // A process opened the file but has not published its schema.
    expect(listInfra(scope)).toEqual([]);
    await importInfra({ scope });
    expect(graphRows(scope.home)).toHaveLength(9);
    expect(listInfra(scope)).toHaveLength(12);
  });

  it('waits for a concurrent graph initializer before reading its schema', async () => {
    const { scope } = await setup();
    const file = path.join(scope.home, 'graph.db');
    const sqlite = new URL('../../node_modules/better-sqlite3/lib/index.js', import.meta.url).href;
    // Publish the file while the first DDL transaction is still in progress.
    // The stdout handshake forces the reader into the previously failing window.
    const program = `import Database from ${JSON.stringify(sqlite)};
      const db = new Database(${JSON.stringify(file)});
      db.pragma('journal_mode = WAL');
      db.exec('BEGIN IMMEDIATE; CREATE TABLE verified_links (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)');
      process.stdout.write('initializing');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const done = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once('data', () => resolve());
        child.once('error', reject);
        child.once('exit', (code) =>
          reject(new Error(`Initializer exited early: ${code}: ${stderr}`))
        );
      });
      expect(listInfra(scope)).toEqual([]);
      expect(await done, stderr).toBe(0);
      await importInfra({ scope });
      expect(graphRows(scope.home)).toHaveLength(9);
      expect(listInfra(scope)).toHaveLength(12);
    } finally {
      child.kill();
      await done;
    }
  });

  it('runs the compiled CLI and automatically imports a completed generation in its worker', async () => {
    const { scope, source } = await setup();
    const env = { ...process.env, HOME: fixture!.home, CONTEXTOS_EMBEDDINGS: '0' };
    const cli = path.resolve('dist/bin/contextos.js');
    const exec = promisify(execFile);
    const result = await exec(
      process.execPath,
      [cli, 'infra', 'import', '--scope', `view:${source.repoId}`, '--dry-run', '--json'],
      { cwd: source.rootPath, env }
    );
    expect(JSON.parse(result.stdout).dryRun).toBe(true);
    // Exercise the real compiled scheduling hook; the subprocess stays alive until
    // polling sees its saved facts, without coupling assertions to timer duration.
    const module = new URL('../../dist/src/core/infra/scheduler.js', import.meta.url).href;
    const inventoryModule = new URL('../../dist/src/core/infra/index.js', import.meta.url).href;
    const program = `import {listInfra} from ${JSON.stringify(inventoryModule)}; import {scheduleInfraImport} from ${JSON.stringify(module)}; scheduleInfraImport(${JSON.stringify(scope.home)}, ${JSON.stringify(source.repoId)}); scheduleInfraImport(${JSON.stringify(scope.home)}, ${JSON.stringify(source.repoId)}); const end=Date.now()+15000; const t=setInterval(()=>{if(listInfra(${JSON.stringify(scope)}).length === 12){clearInterval(t); process.exit(0)}else if(Date.now()>end)process.exit(1)},100);`;
    await exec(process.execPath, ['--input-type=module', '-e', program], {
      cwd: source.rootPath,
      env
    });
    expect(graphRows(scope.home)).toHaveLength(9);
    const listed = await exec(process.execPath, [cli, 'infra', 'list', '--json'], {
      cwd: source.rootPath,
      env
    });
    expect(JSON.parse(listed.stdout)).toHaveLength(12);
    for (const value of [fakeToken, fakePassword, fakeApiKey]) {
      expect(result.stdout + result.stderr + listed.stdout + listed.stderr).not.toContain(value);
    }
  }, 25000);
});

function structural(file: string, content: string): InfraChunk[] {
  const doc = parseInfra(file, content)!;
  return chunkInfra(file, doc, { layer: 'repo' }).map((c) => ({
    ref: `ref:${c.id}`,
    file: c.sourceFile,
    kind: c.language!,
    name: c.symbolName!,
    content: c.content
  }));
}
describe('conservative planning', () => {
  it('never connects shared host/name coincidences or redacted environment values', () => {
    const plan = planInfra(
      structural('/repo/docker-compose.yml', compose.replace('    depends_on: [redis]\n', ''))
    );
    expect(plan.links).toEqual([]);
    expect(plan.facts).toHaveLength(3);
  });
  it('requires exact compose file scope, rejects invalid JSON, and never imports shell heuristics', () => {
    const chunks = structural('/one/compose.yml', 'services:\n  app: {depends_on: [redis]}\n');
    chunks.push(...structural('/two/compose.yml', 'services:\n  redis: {image: "redis:7"}\n'));
    chunks.push({ ref: 'bad', file: '/bad', kind: 'compose-service', name: 'bad', content: '{' });
    chunks.push(...structural('/repo/run.sh', 'redis-cli --host redis\n'));
    const plan = planInfra(chunks);
    expect(plan.links).toEqual([]);
    expect(plan.facts).toHaveLength(2);
    expect(plan.skipped.map((s) => s.reason)).toContain('invalid structural JSON');
  });
  it('does not connect resource refs across Kubernetes namespaces', () => {
    const chunks = structural(
      '/repo/app.yaml',
      'apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: app, namespace: prod}\nspec: {template: {spec: {containers: [{name: app, envFrom: [{configMapRef: {name: config}}]}]}}}\n'
    );
    chunks.push(
      ...structural(
        '/repo/config.yaml',
        'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: config, namespace: dev}\ndata: {HOST: private}\n'
      )
    );
    expect(planInfra(chunks).links).toEqual([]);
    chunks.push(
      ...chunks
        .slice(1)
        .map((c) => ({ ...c, ref: 'other', content: c.content.replace('dev', 'prod') }))
    );
    expect(planInfra(chunks).links).toHaveLength(1);
    chunks.push(...chunks.slice(2).map((c) => ({ ...c, ref: 'duplicate' })));
    expect(planInfra(chunks).links).toEqual([]);
  });
});

it('associates Dockerfile targets only through explicit compose build mappings', () => {
  const chunks = structural(
    '/repo/compose.yml',
    'services:\n  app: {build: {context: ., dockerfile: Dockerfile, target: builder}}\n  unmapped: {image: node:22}\n'
  );
  chunks.push(
    ...structural(
      '/repo/Dockerfile',
      'FROM node:22 AS builder\nEXPOSE 3000\nENTRYPOINT ["node", "secret-argument"]\nFROM alpine:3 AS runtime\nEXPOSE 80\n'
    )
  );
  const plan = planInfra(chunks);
  const mapping = plan.facts.filter((f) => f.refs.length === 2);
  expect(mapping).toHaveLength(1);
  expect(mapping[0].content).toContain('node:22 AS builder');
  expect(mapping[0].content).toContain('3000');
  expect(mapping[0].content).not.toContain('secret-argument');
  expect(mapping[0].content).not.toContain('alpine');
});

it('imports Terraform labels and attribute names without literal values', () => {
  const plan = planInfra(
    structural(
      '/repo/main.tf',
      `resource "aws_db_instance" "main" {\n  password = "${fakePassword}"\n  port = 5432\n}\nmodule "worker" { source = "private-source" }\n`
    )
  );
  expect(plan.facts).toHaveLength(2);
  expect(plan.facts[0].category).toBe('database');
  expect(plan.facts[0].content).toContain('aws_db_instance');
  expect(plan.facts[0].content).toContain('password');
  expect(JSON.stringify(plan)).not.toContain(fakePassword);
  expect(JSON.stringify(plan)).not.toContain('private-source');
  expect(JSON.stringify(plan)).not.toContain('5432');
});

it('keeps infrastructure imports and verify sweeps outside ambient agent tasks', async () => {
  const { scope, source, runtime } = await setup();
  vi.stubEnv('CONTEXTOS_TASK_ID', 'ambient-task');
  vi.stubEnv('CONTEXTOS_AUTHOR', 'ambient-agent');
  vi.stubEnv('CONTEXTOS_MODEL', 'ambient-model');
  await importInfra({ scope });
  const rollback = { home: scope.home, scope: { sources: [source], repoIds: [source.repoId] } };
  expect(deleteByTask('ambient-task', { ...rollback, dryRun: true }).count).toBe(0);
  deleteByTask('ambient-task', rollback);
  expect(listInfra(scope)).toHaveLength(12);
  const db = new Database(path.join(scope.home, 'graph.db'), { readonly: true });
  try {
    for (const table of ['verified_facts', 'verified_links']) {
      const rows = db.prepare(`SELECT author, task_id, model FROM ${table}`).all();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows)
        expect(row).toEqual({ author: INFRA_AUTHOR, task_id: null, model: null });
    }
  } finally {
    db.close();
  }
  // The import entrypoint runs verification first; a subsequent changed-evidence pass
  // must keep the same attribution and remain immune to task rollback.
  fs.appendFileSync(path.join(source.rootPath, 'docker-compose.yml'), '\n# edited\n');
  await runtime.index(true);
  await importInfra({ scope });
  expect(deleteByTask('ambient-task', { ...rollback, dryRun: true }).count).toBe(0);
});
