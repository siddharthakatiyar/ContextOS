/**
 * Fair admission control for tool calls on the daemon's single event loop.
 *
 * Every MCP session owns a FIFO queue. When a slot frees, the next waiting call is taken from the
 * next session in round-robin order, so a session that issues many (or very slow) calls cannot starve
 * the others. Queues are bounded: past the limit a call is refused immediately with a clear error
 * instead of waiting until the client's own request timeout.
 */

export class CallQueueFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallQueueFullError';
  }
}

export interface CallSchedulerOptions {
  /** Calls allowed to run at once. */
  concurrency: number;
  /** Calls one session may have waiting (not counting running calls). */
  maxQueuedPerSession: number;
  /** Calls waiting across all sessions. */
  maxQueuedTotal: number;
}

interface Waiter {
  start: () => void;
}

function integerFromEnvironment(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function schedulerOptionsFromEnvironment(): CallSchedulerOptions {
  return {
    concurrency: integerFromEnvironment('CONTEXTOS_MAX_CONCURRENT_CALLS', 4),
    maxQueuedPerSession: integerFromEnvironment('CONTEXTOS_MAX_QUEUED_CALLS_PER_SESSION', 16),
    maxQueuedTotal: integerFromEnvironment('CONTEXTOS_MAX_QUEUED_CALLS', 256)
  };
}

export class CallScheduler {
  private running = 0;
  private queued = 0;
  /** Insertion order of this Map is the round-robin order. */
  private readonly queues = new Map<string, Waiter[]>();

  constructor(private readonly options: CallSchedulerOptions) {}

  get pending(): number {
    return this.queued;
  }

  async run<T>(session: string, task: () => Promise<T>): Promise<T> {
    if (this.running >= this.options.concurrency || this.queued > 0) await this.wait(session);
    else this.running++;
    try {
      return await task();
    } finally {
      this.running--;
      this.dispatch();
    }
  }

  private wait(session: string): Promise<void> {
    const queue = this.queues.get(session) ?? [];
    if (queue.length >= this.options.maxQueuedPerSession)
      throw new CallQueueFullError(
        `ContextOS is busy: this session already has ${queue.length} tool calls waiting (limit ${this.options.maxQueuedPerSession}). Wait for earlier calls to finish, then retry.`
      );
    if (this.queued >= this.options.maxQueuedTotal)
      throw new CallQueueFullError(
        `ContextOS is busy: ${this.queued} tool calls are waiting across sessions (limit ${this.options.maxQueuedTotal}). Retry shortly.`
      );
    return new Promise<void>((resolve) => {
      queue.push({
        start: () => {
          this.running++;
          resolve();
        }
      });
      this.queued++;
      this.queues.set(session, queue);
    });
  }

  private dispatch(): void {
    while (this.running < this.options.concurrency && this.queued > 0) {
      const next = this.queues.entries().next().value as [string, Waiter[]];
      const [session, queue] = next;
      const waiter = queue.shift()!;
      this.queued--;
      // Re-insert at the back so the next slot goes to a different session.
      this.queues.delete(session);
      if (queue.length) this.queues.set(session, queue);
      waiter.start();
    }
  }
}

/** One scheduler per process: the daemon serves every session on one event loop. */
export const processCallScheduler = new CallScheduler(schedulerOptionsFromEnvironment());
