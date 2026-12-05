import { describe, expect, it } from 'vitest';
import {
  CallQueueFullError,
  CallScheduler,
  CallSessionClosedError,
  schedulerOptionsFromEnvironment
} from '../../src/mcp/call-scheduler.js';

const defer = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const options = {
  concurrency: 1,
  maxQueuedPerSession: 4,
  maxQueuedTotal: 8,
  maxInFlightPerSession: 8
};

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

describe('CallScheduler cancellation and per-session cap', () => {
  const settle = () => new Promise((r) => setImmediate(r));

  it('removes a queued call whose signal aborts, and never runs it', async () => {
    const scheduler = new CallScheduler({ ...options, concurrency: 1 });
    const gate = defer();
    const blocker = scheduler.run('a', () => gate.promise);
    const controller = new AbortController();
    let ran = false;
    const aborted = scheduler.run(
      'b',
      async () => {
        ran = true;
      },
      controller.signal
    );
    expect(scheduler.pending).toBe(1);
    controller.abort(new Error('cancelled'));
    await expect(aborted).rejects.toThrow('cancelled');
    expect(scheduler.pending).toBe(0);
    gate.resolve();
    await blocker;
    await settle();
    expect(ran).toBe(false);
    await expect(scheduler.run('b', async () => 'ok')).resolves.toBe('ok');
  });

  it('rejects at once when the signal is already aborted', async () => {
    const scheduler = new CallScheduler(options);
    const controller = new AbortController();
    controller.abort();
    await expect(scheduler.run('a', async () => 'x', controller.signal)).rejects.toBeDefined();
    expect(scheduler.pending).toBe(0);
  });

  it('dropSession rejects queued calls, frees the limits and never runs the handlers', async () => {
    const scheduler = new CallScheduler({
      ...options,
      concurrency: 1,
      maxQueuedPerSession: 2,
      maxQueuedTotal: 2
    });
    const gate = defer();
    const blocker = scheduler.run('live', () => gate.promise);
    let ran = 0;
    const dead = [1, 2].map(() =>
      scheduler.run('dead', async () => {
        ran++;
      })
    );
    const rejections = dead.map((p) => expect(p).rejects.toBeInstanceOf(CallSessionClosedError));
    await expect(scheduler.run('x', async () => 'no')).rejects.toBeInstanceOf(CallQueueFullError);
    scheduler.dropSession('dead');
    await Promise.all(rejections);
    expect(scheduler.pending).toBe(0);
    // Limits are free again: the total queue accepts new waiters.
    const after = [scheduler.run('x', async () => 'x'), scheduler.run('y', async () => 'y')];
    gate.resolve();
    await expect(Promise.all([blocker, ...after])).resolves.toBeDefined();
    expect(ran).toBe(0);
  });

  it('keeps a running call of a dropped session and still releases its slot', async () => {
    const scheduler = new CallScheduler({ ...options, concurrency: 1 });
    const gate = defer();
    const running = scheduler.run('a', async () => {
      await gate.promise;
      return 'done';
    });
    const queued = scheduler.run('a', async () => 'never');
    const rejected = expect(queued).rejects.toBeInstanceOf(CallSessionClosedError);
    scheduler.dropSession('a');
    await rejected;
    gate.resolve();
    await expect(running).resolves.toBe('done');
    await expect(scheduler.run('b', async () => 'next')).resolves.toBe('next');
  });

  it('releases the slot and dispatches the next call when a running task throws', async () => {
    const scheduler = new CallScheduler({ ...options, concurrency: 1 });
    const gate = defer();
    const failing = scheduler.run('a', async () => {
      await gate.promise;
      throw new Error('boom');
    });
    const next = scheduler.run('b', async () => 'next');
    gate.resolve();
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('next');
    expect(scheduler.pending).toBe(0);
  });

  it('caps one session to its in-flight limit so others are not starved', async () => {
    const scheduler = new CallScheduler({ ...options, concurrency: 3, maxInFlightPerSession: 1 });
    const gate = defer();
    let activeA = 0;
    let peakA = 0;
    const taskA = async () => {
      peakA = Math.max(peakA, ++activeA);
      await gate.promise;
      activeA--;
    };
    const order: string[] = [];
    const as = [1, 2, 3].map(() => scheduler.run('a', taskA));
    const b = scheduler.run('b', async () => {
      order.push('b');
    });
    await settle();
    expect(peakA).toBe(1);
    expect(order).toEqual(['b']);
    gate.resolve();
    await Promise.all([...as, b]);
    expect(peakA).toBe(1);
  });

  it('reads the per-session cap from the environment and ignores invalid values', () => {
    const key = 'CONTEXTOS_MAX_INFLIGHT_CALLS_PER_SESSION';
    const saved = process.env[key];
    try {
      delete process.env[key];
      expect(schedulerOptionsFromEnvironment().maxInFlightPerSession).toBe(1);
      process.env[key] = '3';
      expect(schedulerOptionsFromEnvironment().maxInFlightPerSession).toBe(3);
      for (const bad of ['0', '-1', 'abc', '', '1.5']) {
        process.env[key] = bad;
        expect(schedulerOptionsFromEnvironment().maxInFlightPerSession).toBe(1);
      }
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  });
});
