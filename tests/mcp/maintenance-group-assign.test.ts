import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerWorkspaceTools } from '../../src/mcp/workspace-tools.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';

afterEach(() => vi.unstubAllEnvs());

type Fixture = Awaited<ReturnType<typeof createFixtureGroup>>;

async function connect(fixture: Fixture) {
  const server = new McpServer({ name: 'group-assign', version: '1' });
  const client = new Client({ name: 'group-assign-test', version: '1' });
  registerWorkspaceTools(server, fixture.runtime, {
    cwd: fixture.sources[0].rootPath,
    workspace: fixture.group.name
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    (await client.callTool({
      name: 'ctx_maintain',
      arguments: {
        repo: fixture.sources[0].repoId,
        action: 'group_assign',
        verbose: true,
        args,
        ...extra
      }
    })) as { isError?: boolean; structuredContent: Record<string, unknown> };
  return {
    call,
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

const members = (fixture: Fixture, group: string) =>
  fixture.registry
    .list(group, true)
    .map((s) => s.name)
    .sort();

describe('ctx_maintain group_assign', () => {
  it('dry runs without changing anything, then creates the group and adds projects on confirm', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      const args = { group: 'team-x', add: ['service-a', 'shared'] };
      const preview = await call(args);
      expect(preview.isError).toBeUndefined();
      expect(preview.structuredContent).toMatchObject({
        preview: true,
        group: 'team-x',
        createsGroup: true,
        add: ['service-a', 'shared'],
        remove: [],
        confirmToken: expect.any(String)
      });
      expect(fixture.registry.groups().map((g) => g.name)).not.toContain('team-x');

      const done = await call(args, { confirm_token: preview.structuredContent.confirmToken });
      expect(done.isError).toBeUndefined();
      expect(done.structuredContent).toMatchObject({
        group: 'team-x',
        created: true,
        added: ['service-a', 'shared'],
        removed: []
      });
      expect(members(fixture, 'team-x')).toEqual(['service-a', 'shared']);
      // The original group is untouched.
      expect(members(fixture, 'foundation-130')).toEqual(['service-a', 'service-b', 'shared']);

      const removal = { group: 'team-x', remove: ['shared'] };
      const removePreview = await call(removal);
      expect(removePreview.structuredContent).toMatchObject({
        createsGroup: false,
        remove: ['shared']
      });
      await call(removal, { confirm_token: removePreview.structuredContent.confirmToken });
      expect(members(fixture, 'team-x')).toEqual(['service-a']);
      // Removal keeps the project registered and indexed.
      expect(fixture.registry.project('shared').name).toBe('shared');
    } finally {
      await close();
      await fixture.cleanup();
    }
  });

  it('rejects invalid, replayed and mismatched tokens', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      const args = { group: 'team-y', add: ['service-b'] };
      expect(await call(args, { confirm_token: 'not-a-token' })).toMatchObject({
        isError: true,
        structuredContent: { error: 'invalid_token' }
      });
      const preview = await call(args);
      const token = preview.structuredContent.confirmToken;
      // Changing the arguments after the preview invalidates the token.
      expect(
        await call({ group: 'team-y', add: ['shared'] }, { confirm_token: token })
      ).toMatchObject({ isError: true, structuredContent: { error: 'args_mismatch' } });
      expect(fixture.registry.groups().map((g) => g.name)).not.toContain('team-y');
      const second = await call(args);
      const ok = await call(args, { confirm_token: second.structuredContent.confirmToken });
      expect(ok.isError).toBeUndefined();
      // Replaying a consumed token is refused and does not run again.
      expect(
        await call(args, { confirm_token: second.structuredContent.confirmToken })
      ).toMatchObject({ isError: true, structuredContent: { error: 'used' } });
      expect(members(fixture, 'team-y')).toEqual(['service-b']);
    } finally {
      await close();
      await fixture.cleanup();
    }
  });

  it('invalidates a token when membership changes after the preview', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      fixture.registry.ensureGroup('team-z');
      const args = { group: 'team-z', add: ['service-a'] };
      const preview = await call(args);
      fixture.registry.applyGroupAssignment('team-z', ['service-b']);
      const stale = await call(args, { confirm_token: preview.structuredContent.confirmToken });
      expect(stale).toMatchObject({
        isError: true,
        structuredContent: {
          error: 'state_changed',
          preview: true,
          confirmToken: expect.any(String)
        }
      });
      expect(members(fixture, 'team-z')).toEqual(['service-b']);
    } finally {
      await close();
      await fixture.cleanup();
    }
  });

  it('reports unknown projects and non-members without changing state', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      const unknown = await call({ group: 'team-q', add: ['no-such-project'] });
      expect(unknown).toMatchObject({
        isError: true,
        structuredContent: {
          error: 'maintenance_error',
          message: expect.stringContaining('Unknown repository/project: no-such-project')
        }
      });
      expect(unknown.structuredContent.confirmToken).toBeUndefined();
      expect(await call({ group: 'foundation-130', remove: ['no-such-project'] })).toMatchObject({
        isError: true
      });
      fixture.registry.ensureGroup('empty-group');
      expect(await call({ group: 'empty-group', remove: ['service-a'] })).toMatchObject({
        isError: true,
        structuredContent: { message: expect.stringContaining('is not a member') }
      });
      expect(
        await call({ group: 'foundation-130', add: ['shared'], remove: ['shared'] })
      ).toMatchObject({ isError: true });
      expect(members(fixture, 'foundation-130')).toEqual(['service-a', 'service-b', 'shared']);
      expect(fixture.registry.groups().map((g) => g.name)).not.toContain('team-q');
    } finally {
      await close();
      await fixture.cleanup();
    }
  });

  it('rejects path-like and malformed arguments', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '0');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      expect(await call({ group: 'a/b', add: ['service-a'] })).toMatchObject({ isError: true });
      expect(await call({ group: 'g', add: 'service-a' })).toMatchObject({
        isError: true,
        structuredContent: { error: 'invalid_args' }
      });
      expect(await call({ group: 'g', path: '/tmp/x' })).toMatchObject({
        isError: true,
        structuredContent: { error: 'invalid_args' }
      });
    } finally {
      await close();
      await fixture.cleanup();
    }
  });

  it('respects the maintenance mutation policy', async () => {
    vi.stubEnv('CONTEXTOS_MAINTENANCE_READONLY', '1');
    const fixture = await createFixtureGroup();
    const { call, close } = await connect(fixture);
    try {
      const args = { group: 'team-ro', add: ['service-a'] };
      const preview = await call(args);
      expect(preview.structuredContent).toMatchObject({
        preview: true,
        mutationsAllowed: false,
        policyReason: 'environment_readonly'
      });
      expect(preview.structuredContent.confirmToken).toBeUndefined();
      expect(await call(args, { confirm_token: 'anything' })).toMatchObject({
        isError: true,
        structuredContent: { error: 'mutations_disabled' }
      });
      expect(fixture.registry.groups().map((g) => g.name)).not.toContain('team-ro');
    } finally {
      await close();
      await fixture.cleanup();
    }
  });
});
