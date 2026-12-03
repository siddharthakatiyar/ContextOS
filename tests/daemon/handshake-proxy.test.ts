import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { workspaceToolCatalog } from '../../src/mcp/tool-catalog.js';
import { MCP_SERVER_INSTRUCTIONS } from '../../src/mcp/instructions.js';
import { WorkspaceRegistry } from '../../src/core/workspace/registry.js';
import { readDaemonStatus } from '../../src/core/daemon/control.js';
import { workspaceSocketPath } from '../../src/core/workspace/daemon.js';
import { getPackageVersion } from '../../src/utils/version.js';

let home: string;
let child: ChildProcessWithoutNullStreams | undefined;
afterEach(() => {
  child?.kill('SIGTERM');
  child = undefined;
  if (home) {
    try {
      execFileSync(process.execPath, ['dist/bin/contextos.js', 'daemon', 'stop'], {
        env: { ...process.env, HOME: home },
        stdio: 'ignore',
        timeout: 10000
      });
    } catch {
      /* no daemon */
    }
    fs.rmSync(home, { recursive: true, force: true });
    home = '';
  }
  vi.restoreAllMocks();
});

it.skipIf(process.platform === 'win32').each([true, false])(
  'keeps active old clients and replaces the idle daemon on reconnect (legacy status: %s)',
  async (legacyStatus) => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-version-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const root = path.join(home, 'fixture');
    fs.mkdirSync(root);
    const registry = new WorkspaceRegistry();
    registry.register(root);
    registry.ensureGroup('status-probe');
    registry.close();
    const socketPath = workspaceSocketPath();
    const cli = path.resolve('dist/bin/contextos.js');
    const oldVersion = '1.3.0';
    const newVersion = getPackageVersion();
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CONTEXTOS_REPO_ROOT: root,
      CONTEXTOS_SKIP_SETUP: '1',
      CONTEXTOS_EMBEDDINGS: '0',
      CONTEXTOS_AUTO_PATCH_REEXEC: '1'
    };
    const preload = path.join(home, 'old-daemon.mjs');
    fs.writeFileSync(
      preload,
      `import fs from 'node:fs';
import { McpServer } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'))};
import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/index.js'))};
import { CallToolRequestSchema, ErrorCode, McpError } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/types.js'))};
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const value = read(file, ...args);
  return file === ${JSON.stringify(path.resolve('package.json'))}
    ? JSON.stringify({ ...JSON.parse(value), version: ${JSON.stringify(oldVersion)} })
    : value;
};
const register = McpServer.prototype.registerTool;
McpServer.prototype.registerTool = function (name, ...args) {
  if (name !== 'ctx_maintain') return register.call(this, name, ...args);
};
const setHandler = Server.prototype.setRequestHandler;
Server.prototype.setRequestHandler = function (schema, handler) {
  return setHandler.call(this, schema, schema === CallToolRequestSchema ? (request, extra) => {
    if (request.params.name === 'ctx_wire_missing')
      throw new McpError(ErrorCode.InvalidParams, 'Tool not found');
    if (request.params.name === 'ctx_wire_bad_args')
      throw new McpError(ErrorCode.InvalidParams, 'Bad arguments');
    return handler(request, extra);
  } : handler);
};
if (${legacyStatus}) {
  const stringify = JSON.stringify;
  JSON.stringify = (value, ...args) => {
    if (value?.version === ${JSON.stringify(oldVersion)} && value.pid === process.pid && value.group === 'default') {
      const { clientCount, ...legacy } = value;
      return stringify(legacy, ...args);
    }
    return stringify(value, ...args);
  };
}`
    );
    child = spawn(process.execPath, ['--import', preload, cli, 'daemon', 'start'], {
      env,
      cwd: root
    });
    child.stdout.resume();
    child.stderr.resume();
    const oldPid = child.pid;
    const clients = new Set<Client>();
    const open = async () => {
      const client = new Client({ name: 'upgrade-test', version: '1' });
      clients.add(client);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [cli, 'serve'],
          env: { ...env, CONTEXTOS_AUTO_PATCH: '0' },
          cwd: root,
          stderr: 'pipe'
        })
      );
      return client;
    };
    const status = () => readDaemonStatus(socketPath, 'default');
    const call = (client: Client, name = 'ctx_maintain') =>
      client.callTool({ name, arguments: name === 'ctx_maintain' ? { action: 'status' } : {} });
    try {
      await vi.waitFor(
        async () => {
          const reply = await status();
          expect(reply).toMatchObject({ pid: oldPid, version: oldVersion });
          expect(reply.clientCount).toBe(legacyStatus ? undefined : 0);
        },
        { timeout: 5000 }
      );

      // Attach directly to model a client whose relay was already connected at install time.
      const socket = net.createConnection(socketPath);
      const old = new Client({ name: 'already-connected', version: '1' });
      clients.add(old);
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(JSON.stringify({ workspaceId: 'default', cwd: root }) + '\n');
      await old.connect(new StdioServerTransport(socket, socket));
      expect(old.getServerVersion()?.version).toBe(oldVersion);
      expect((await status()).clientCount).toBe(legacyStatus ? undefined : 1);

      const parallel = await open();
      expect((await parallel.listTools()).tools.some((tool) => tool.name === 'ctx_maintain')).toBe(
        true
      );
      for (const name of ['ctx_maintain', 'ctx_wire_missing']) {
        expect(await call(parallel, name)).toMatchObject({
          isError: true,
          content: [
            {
              type: 'text',
              text: expect.stringContaining(
                `daemon is running ${oldVersion} but this client is ${newVersion}`
              )
            }
          ]
        });
      }
      expect(await call(parallel, 'ctx_wire_bad_args')).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('Bad arguments') }]
      });
      expect((await call(old, 'ctx_scope')).isError).not.toBe(true);
      expect((await status()).pid).toBe(oldPid);
      await parallel.close();
      await old.close();
      socket.destroy();
      await vi.waitFor(async () => {
        expect((await readDaemonStatus(socketPath, 'status-probe')).clientCount).toBe(0);
      });

      const reconnect = await open();
      expect(await call(reconnect)).toMatchObject({
        structuredContent: { installedVersion: newVersion }
      });
      expect(await status()).toMatchObject({ version: newVersion, clientCount: 1 });
      expect((await status()).pid).not.toBe(oldPid);
      expect(await call(reconnect, 'ctx_wire_missing')).toMatchObject({
        isError: true,
        content: [
          { type: 'text', text: expect.stringContaining('Tool ctx_wire_missing not found') }
        ]
      });
    } finally {
      await Promise.all([...clients].map((client) => client.close()));
    }
  },
  30_000
);
it('builds both tool catalogs and instructions from the real daemon registrations', async () => {
  const catalog = JSON.parse(fs.readFileSync('dist/src/mcp/tool-catalog.json', 'utf8'));
  expect(catalog.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
  expect(catalog.standard).toEqual(await workspaceToolCatalog());
  expect(catalog.legacy).toEqual(await workspaceToolCatalog(true));
  for (const tools of [catalog.standard.tools, catalog.legacy.tools]) {
    const links = tools.find((tool: { name: string }) => tool.name === 'ctx_links');
    const trace = tools.find((tool: { name: string }) => tool.name === 'ctx_trace');
    expect(links.inputSchema.properties.limit.default).toBe(20);
    expect(links.inputSchema.properties.verbose.default).toBe(false);
    expect(trace.inputSchema.properties.verbose.default).toBe(false);
  }
});
it('answers discover, initialize, ping and tools/list locally while daemon startup is slow', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-handshake-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const root = path.join(home, 'fixture');
  fs.mkdirSync(root);
  const registry = new WorkspaceRegistry();
  registry.register(root);
  registry.close();
  const start = performance.now();
  child = spawn(process.execPath, [path.resolve('dist/bin/contextos.js'), 'serve'], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      CONTEXTOS_REPO_ROOT: root,
      CONTEXTOS_SKIP_SETUP: '1',
      CONTEXTOS_TEST_DAEMON_STARTUP_DELAY_MS: '2000',
      CONTEXTOS_ALLOW_AGENT_REVIEW: '1'
    }
  });
  let buffer = '';
  const pending = new Map<string | number, (reply: Record<string, unknown>) => void>();
  child.stderr.resume();
  child.stdout.on('data', (data) => {
    buffer += data.toString();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(reply.id)?.(reply);
    }
  });
  const request = (id: string | number, method: string, params = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 10000);
      pending.set(id, (reply) => {
        clearTimeout(timeout);
        resolve(reply);
      });
      child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  expect(
    await request('server-discover-probe-1', 'server/discover', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
    })
  ).toMatchObject({ error: { code: -32601 } });
  expect(
    await request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
  ).toHaveProperty('result.serverInfo.name', 'contextos');
  expect(performance.now() - start).toBeLessThan(1000);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  expect(await request(2, 'ping')).toMatchObject({ result: {} });
  expect(await request(3, 'tools/list')).toHaveProperty('result.tools');
  expect(fs.existsSync(path.join(home, '.contextos', 'runtime', 'daemon.pid'))).toBe(false);
  const toolStart = performance.now();
  expect(await request(4, 'tools/call', { name: 'ctx_scope', arguments: {} })).toHaveProperty(
    'result.content'
  );
  expect(performance.now() - toolStart).toBeGreaterThan(2000);
  const denied = await request(5, 'tools/call', {
    name: 'ctx_review',
    arguments: { action: 'accept', task_id: 'client-task' }
  });
  expect(denied).toHaveProperty('result.isError', true);
  expect(JSON.stringify(denied)).toContain('Agent review mutations are disabled');

  // Compare the static frontend catalog with the running daemon's actual list.
  const socket = net.createConnection(path.join(home, '.contextos/runtime/daemon.sock'));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(JSON.stringify({ workspaceId: 'default', cwd: root }) + '\n');
  const daemonClient = new Client({ name: 'parity', version: '1' });
  try {
    await daemonClient.connect(new StdioServerTransport(socket, socket));
    const catalog = JSON.parse(fs.readFileSync('dist/src/mcp/tool-catalog.json', 'utf8'));
    expect(await daemonClient.listTools()).toEqual(catalog.standard);
  } finally {
    await daemonClient.close();
    socket.destroy();
  }
}, 15000);
it('returns a clear tool error when the backend cannot initialize before its deadline', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-handshake-'));
  child = spawn(process.execPath, [path.resolve('dist/bin/contextos.js'), 'serve'], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      CONTEXTOS_REPO_ROOT: home,
      CONTEXTOS_DAEMON_CONNECT_TIMEOUT_MS: '100',
      CONTEXTOS_SKIP_SETUP: '1'
    }
  });
  child.stderr.resume();
  let output = '';
  child.stdout.on('data', (data) => {
    output += data.toString();
  });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' }
      }
    }) + '\n'
  );
  await vi.waitFor(() => expect(output).toContain('serverInfo'), { timeout: 5000 });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ctx_scope', arguments: {} }
    }) + '\n'
  );
  await vi.waitFor(() => expect(output).toContain('ContextOS daemon unavailable'), {
    timeout: 5000
  });
  expect(output).toContain('"isError":true');
});

it('fails an immediate tool call after daemon SIGKILL promptly and reconnects on the next call', async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-killed-daemon-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const root = path.join(home, 'fixture');
  fs.mkdirSync(root);
  const registry = new WorkspaceRegistry();
  registry.register(root);
  registry.close();
  child = spawn(
    process.execPath,
    [path.resolve('dist/bin/contextos.js'), 'serve', '--group', 'default'],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CONTEXTOS_REPO_ROOT: root,
        CONTEXTOS_SKIP_SETUP: '1',
        CONTEXTOS_EMBEDDINGS: '0'
      }
    }
  );
  child.stderr.resume();
  let buffer = '';
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  child.stdout.on('data', (data) => {
    buffer += data.toString();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(reply.id)?.(reply);
    }
  });
  const request = (id: number, method: string, params = {}, timeoutMs = 10000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} lost its reply`)), timeoutMs);
      pending.set(id, (value) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      });
      child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'kill-test', version: '1' }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  expect(await request(2, 'tools/call', { name: 'ctx_scope', arguments: {} })).toHaveProperty(
    'result.content'
  );
  const pidText = fs.readFileSync(path.join(home, '.contextos/runtime/daemon.pid'), 'utf8');
  const pid = Number(pidText.trim());
  const started = performance.now();
  process.kill(pid, 'SIGKILL');
  // No yield between kill and send: exercise the close/write race.
  const failed = await request(3, 'tools/call', { name: 'ctx_scope', arguments: {} }, 3000);
  expect(performance.now() - started).toBeLessThan(3000);
  expect(JSON.stringify(failed)).toContain('daemon unavailable');
  expect(await request(4, 'tools/call', { name: 'ctx_scope', arguments: {} })).toHaveProperty(
    'result.content'
  );
}, 20000);
