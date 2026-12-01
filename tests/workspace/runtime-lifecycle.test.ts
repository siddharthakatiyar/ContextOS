import { expect, it, vi } from 'vitest';
import * as indexing from '../../src/core/daemon/background-indexer.js';
import { ReadinessChangedError } from '../../src/core/workspace/readiness.js';
import { createFixtureGroup } from '../helpers/create-fixture-group.js';

it('drains watcher startup inventory before closing repository handles', async () => {
  const fixture = await createFixtureGroup();
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const inventoryStarted = new Promise<void>((resolve) => (started = resolve));
  const discover = indexing.discoverRepoFiles;
  const inventory = vi
    .spyOn(indexing, 'discoverRepoFiles')
    .mockImplementationOnce(async (...args) => {
      started();
      await blocked;
      return discover(...args);
    });
  const repo = fixture.runtime.get(fixture.sources[0]);
  const watching = repo.watch();
  // Attach the rejection handler before triggering shutdown.
  const outcome = watching.catch((error: unknown) => error);
  let closing: Promise<void> | undefined;
  try {
    await inventoryStarted;
    let closed = false;
    closing = fixture.runtime.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    expect(await outcome).toBeInstanceOf(ReadinessChangedError);
    await closing;
    expect(repo.db.getInstance().open).toBe(false);
    await expect(repo.watch()).rejects.toThrow('closing');
  } finally {
    release();
    await outcome;
    await closing;
    inventory.mockRestore();
    await fixture.cleanup();
  }
});
