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

export class CallSessionClosedError extends Error {
  constructor() {
    super('The client disconnected before this tool call started.');
    this.name = 'CallSessionClosedError';
  }
}

export interface CallSchedulerOptions {
  /** Calls allowed to run at once. */
  concurrency: number;
  /** Calls one session may have waiting (not counting running calls). */
  maxQueuedPerSession: number;
  /** Calls waiting across all sessions. */
  maxQueuedTotal: number;
  /** Calls one session may have running at once, so it cannot burst every global slot. */
  maxInFlightPerSession: number;
}

interface Waiter {
  start: () => void;
  reject: (error: unknown) => void;
}

function integerFromEnvironment(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function schedulerOptionsFromEnvironment(): CallSchedulerOptions {
  return {
    concurrency: integerFromEnvironment('CONTEXTOS_MAX_CONCURRENT_CALLS', 4),
    maxQueuedPerSession: integerFromEnvironment('CONTEXTOS_MAX_QUEUED_CALLS_PER_SESSION', 16),
    maxQueuedTotal: integerFromEnvironment('CONTEXTOS_MAX_QUEUED_CALLS', 256),
    maxInFlightPerSession: integerFromEnvironment('CONTEXTOS_MAX_INFLIGHT_CALLS_PER_SESSION', 1)
  };
}

export class CallScheduler {
  private running = 0;
  private queued = 0;
  /** Insertion order of this Map is the round-robin order. */
  private readonly queues = new Map<string, Waiter[]>();
  private readonly inFlight = new Map<string, number>();

  constructor(private readonly options: CallSchedulerOptions) {}

  get pending(): number {
    return this.queued;
  }

  /**
   * Runs `task` once a slot is free. A call still waiting when `signal` aborts (or when its session is
   * dropped) is removed from the queue and rejected without running; a call already running is left to
   * finish and always releases its slot.
   */
  async run<T>(session: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortReason(signal);
    if (this.canStart(session)) this.begin(session);
    else await this.wait(session, signal);
    try {
      return await task();
    } finally {
      this.release(session);
      this.dispatch();
    }
  }

  /** Rejects every call the session has queued and stops counting them toward the limits. */
  dropSession(session: string): void {
    const queue = this.queues.get(session);
    if (!queue) return;
    this.queues.delete(session);
    this.queued -= queue.length;
    for (const waiter of queue) waiter.reject(new CallSessionClosedError());
  }

  // Invariant: whenever a slot is free, no queued call is eligible (dispatch runs on every release),
  // so a free slot plus an under-cap session means this call may start without queueing.
  private canStart(session: string): boolean {
    return (
      this.running < this.options.concurrency &&
      (this.inFlight.get(session) ?? 0) < this.options.maxInFlightPerSession
    );
  }

  private begin(session: string): void {
    this.running++;
    this.inFlight.set(session, (this.inFlight.get(session) ?? 0) + 1);
  }

  private release(session: string): void {
    this.running--;
    const left = (this.inFlight.get(session) ?? 1) - 1;
    if (left > 0) this.inFlight.set(session, left);
    else this.inFlight.delete(session);
  }

  private wait(session: string, signal?: AbortSignal): Promise<void> {
    const queue = this.queues.get(session) ?? [];
    if (queue.length >= this.options.maxQueuedPerSession)
      throw new CallQueueFullError(
        `ContextOS is busy: this session already has ${queue.length} tool calls waiting (limit ${this.options.maxQueuedPerSession}). Wait for earlier calls to finish, then retry.`
      );
    if (this.queued >= this.options.maxQueuedTotal)
      throw new CallQueueFullError(
        `ContextOS is busy: ${this.queued} tool calls are waiting across sessions (limit ${this.options.maxQueuedTotal}). Retry shortly.`
      );
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const current = this.queues.get(session);
        const index = current ? current.indexOf(waiter) : -1;
        if (!current || index < 0) return;
        current.splice(index, 1);
        this.queued--;
        if (!current.length) this.queues.delete(session);
        reject(abortReason(signal!));
      };
      const waiter: Waiter = {
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          this.begin(session);
          resolve();
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
      this.queued++;
      this.queues.set(session, queue);
    });
  }

  private dispatch(): void {
    while (this.running < this.options.concurrency && this.queued > 0) {
      let picked: [string, Waiter[]] | undefined;
      for (const entry of this.queues) {
        if ((this.inFlight.get(entry[0]) ?? 0) < this.options.maxInFlightPerSession) {
          picked = entry;
          break;
        }
      }
      if (!picked) return;
      const [session, queue] = picked;
      const waiter = queue.shift()!;
      this.queued--;
      // Re-insert at the back so the next slot goes to a different session.
      this.queues.delete(session);
      if (queue.length) this.queues.set(session, queue);
      waiter.start();
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('The tool call was cancelled before it started.');
}

/** One scheduler per process: the daemon serves every session on one event loop. */
export const processCallScheduler = new CallScheduler(schedulerOptionsFromEnvironment());
