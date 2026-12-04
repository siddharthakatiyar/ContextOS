import { describe, expect, it } from 'vitest';
import { CallQueueFullError, CallScheduler } from '../../src/mcp/call-scheduler.js';

const defer = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const options = { concurrency: 1, maxQueuedPerSession: 4, maxQueuedTotal: 8 };

describe('CallScheduler', () => {
  it('serves waiting sessions round-robin instead of draining one session first', async () => {
    const scheduler = new CallScheduler(options);
    const gate = defer();
    const order: string[] = [];
    const task = (label: string) => async () => {
      order.push(label);
    };
    const blocker = scheduler.run('a', () => gate.promise);
    const runs = [
      scheduler.run('a', task('a1')),
      scheduler.run('a', task('a2')),
      scheduler.run('a', task('a3')),
      scheduler.run('b', task('b1')),
      scheduler.run('c', task('c1'))
    ];
    gate.resolve();
    await Promise.all([blocker, ...runs]);
    expect(order).toEqual(['a1', 'b1', 'c1', 'a2', 'a3']);
  });

  it('runs up to the concurrency limit at once', async () => {
    const scheduler = new CallScheduler({ ...options, concurrency: 2 });
    const gate = defer();
    let active = 0;
    let peak = 0;
    const task = async () => {
      peak = Math.max(peak, ++active);
      await gate.promise;
      active--;
    };
    const runs = [1, 2, 3, 4].map((i) => scheduler.run(`s${i}`, task));
    await new Promise((r) => setImmediate(r));
    expect(peak).toBe(2);
    gate.resolve();
    await Promise.all(runs);
    expect(scheduler.pending).toBe(0);
  });

  it('refuses a session past its queue limit with a clear error, without affecting others', async () => {
    const scheduler = new CallScheduler(options);
    const gate = defer();
    const blocker = scheduler.run('a', () => gate.promise);
    const queued = Array.from({ length: 4 }, () => scheduler.run('a', async () => 'ok'));
    await expect(scheduler.run('a', async () => 'no')).rejects.toBeInstanceOf(CallQueueFullError);
    await expect(scheduler.run('a', async () => 'no')).rejects.toThrow(/ContextOS is busy/);
    const other = scheduler.run('b', async () => 'fine');
    gate.resolve();
    await expect(Promise.all([blocker, ...queued])).resolves.toBeDefined();
    await expect(other).resolves.toBe('fine');
  });

  it('refuses when the total queue is full, and keeps working afterwards', async () => {
    const scheduler = new CallScheduler({ ...options, maxQueuedPerSession: 8, maxQueuedTotal: 3 });
    const gate = defer();
    const blocker = scheduler.run('a', () => gate.promise);
    const queued = ['a', 'b', 'c'].map((s) => scheduler.run(s, async () => s));
    await expect(scheduler.run('d', async () => 'd')).rejects.toBeInstanceOf(CallQueueFullError);
    gate.resolve();
    await Promise.all([blocker, ...queued]);
    await expect(scheduler.run('d', async () => 'd')).resolves.toBe('d');
  });

  it('releases the slot when a task throws', async () => {
    const scheduler = new CallScheduler(options);
    await expect(
      scheduler.run('a', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    await expect(scheduler.run('a', async () => 'after')).resolves.toBe('after');
  });
});
