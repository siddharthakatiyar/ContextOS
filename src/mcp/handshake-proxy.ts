import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError
} from '@modelcontextprotocol/sdk/types.js';
import type { ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import { getPackageVersion } from '../utils/version.js';

function isMissingTool(message: string): boolean {
  return /^(?:MCP error -32602: )*Tool(?: .+)? not found[.!]?$/i.test(message);
}

/** The handshake never imports the registry, opens a view, or starts a daemon. */
export async function runHandshakeProxy(): Promise<void> {
  const catalog = JSON.parse(
    fs.readFileSync(new URL('./tool-catalog.json', import.meta.url), 'utf8')
  ) as {
    instructions: string;
    standard: ListToolsResult;
    legacy: ListToolsResult;
  };
  const version = getPackageVersion();
  const server = new Server(
    { name: 'contextos', version },
    { capabilities: { tools: { listChanged: true } }, instructions: catalog.instructions }
  );
  let backend: Promise<Client> | undefined;
  let transport: StdioClientTransport | undefined;
  let closed = false;
  let activeClient: Client | undefined;
  const connect = async () => {
    const client = new Client(
      server.getClientVersion() ?? { name: 'mcp-client', version: 'unknown' }
    );
    activeClient = client;
    client.onclose = () => {
      if (activeClient === client) {
        backend = undefined;
        activeClient = undefined;
      }
    };
    client.fallbackNotificationHandler = (notification) => server.notification(notification);
    const connection = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL('../../bin/contextos.js', import.meta.url)),
        ...process.argv.slice(2)
      ],
      env: Object.fromEntries(
        Object.entries({ ...process.env, CONTEXTOS_DAEMON_PROXY_BACKEND: '1' }).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      stderr: 'pipe'
    });
    transport = connection;
    let diagnostic = '';
    connection.stderr?.on('data', (data: Buffer) => {
      diagnostic = (diagnostic + data.toString('utf8')).slice(-4096);
      process.stderr.write(data);
    });
    try {
      await client.connect(connection, {
        timeout: Number(process.env.CONTEXTOS_DAEMON_CONNECT_TIMEOUT_MS) || 30_000
      });
      if (closed) {
        await client.close();
        throw new Error('Client closed');
      }
      return client;
    } catch (error) {
      await connection.close();
      if (activeClient === client) backend = undefined;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}${diagnostic.trim() ? `: ${diagnostic.trim()}` : ''}`,
        { cause: error }
      );
    }
  };
  // Unknown methods, including server/discover, receive the SDK's -32601 reply.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { loadConfig } = await import('../config/index.js');
    let cwd = process.env.CONTEXTOS_REPO_ROOT || process.cwd();
    const args = process.argv.slice(2);
    const selector = ['--worktree', '--project', '--repo']
      .map((flag) => {
        const index = args.indexOf(flag);
        return index >= 0
          ? args[index + 1]
          : args.find((arg) => arg.startsWith(flag + '='))?.slice(flag.length + 1);
      })
      .find(Boolean);
    if (selector) {
      const { WorkspaceRegistry } = await import('../core/workspace/registry.js');
      const registry = new WorkspaceRegistry();
      try {
        cwd = registry.resolve(selector).rootPath;
      } finally {
        registry.close();
      }
    }
    return loadConfig({ cwd }).legacyTools ? catalog.legacy : catalog.standard;
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const client = await (backend ??= connect());
      const daemonVersion = client.getServerVersion()?.version;
      const mismatch =
        daemonVersion &&
        daemonVersion !== 'unknown' &&
        version !== 'unknown' &&
        daemonVersion !== version;
      const restartRequired = {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `ContextOS daemon is running ${daemonVersion} but this client is ${version}. New tools need the daemon restarted. Close other ContextOS clients and run contextos daemon start.`
          }
        ]
      };
      try {
        const result = await client.callTool(request.params, undefined, {
          signal: extra.signal,
          timeout: 120_000
        });
        if (
          mismatch &&
          result.isError &&
          Array.isArray(result.content) &&
          result.content.some((item) => item.type === 'text' && isMissingTool(item.text))
        )
          return restartRequired;
        return result;
      } catch (error) {
        if (
          mismatch &&
          error instanceof McpError &&
          error.code === ErrorCode.InvalidParams &&
          isMissingTool(error.message)
        )
          return restartRequired;
        throw error;
      }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `ContextOS daemon unavailable: ${error instanceof Error ? error.message : String(error)}. Run contextos daemon status to diagnose; retry the tool call.`
          }
        ]
      };
    }
  });
  server.onclose = () => {
    closed = true;
    void transport?.close();
  };
  process.stdin.once('end', () => void server.close());
  await server.connect(new StdioServerTransport());
}
