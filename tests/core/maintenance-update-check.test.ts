import { afterEach, expect, it, vi } from 'vitest';
import updateCheck from '../../src/core/maintenance/actions/update-check.js';
import type { MaintenanceContext } from '../../src/core/maintenance/types.js';

const ctx: MaintenanceContext = {
  home: process.env.HOME!,
  scope: { sources: [], repoIds: [] },
  config: {} as MaintenanceContext['config'],
  writeContext: {},
  actions: [],
  verbose: false
};

afterEach(() => vi.unstubAllGlobals());

it('keeps registry failures and malformed versions unknown and reports the command', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('registry unavailable'))
    .mockResolvedValueOnce(Response.json({ version: 'invalid' }));
  vi.stubGlobal('fetch', fetch);

  expect(await updateCheck.run(ctx, {})).toMatchObject({ registryStatus: 'not_checked' });
  expect(fetch).not.toHaveBeenCalled();

  for (let i = 0; i < 2; i++) {
    expect(await updateCheck.run(ctx, { check_registry: true })).toMatchObject({
      registryStatus: 'unknown',
      latestVersion: 'unknown',
      updateAvailable: null,
      command: 'contextos update'
    });
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});
