import PQueue from "p-queue";

/** Typed rejection when the queue is saturated (audit F10). */
export class QueueFullError extends Error {
  constructor(readonly queued: number) {
    super(`Request queue is full (${queued} waiting). Try again shortly.`);
    this.name = "QueueFullError";
  }
}

/**
 * Counting semaphore: caps how many tasks run at once across ALL lanes.
 * FIFO handout; each task takes at most one token, so no deadlocks.
 */
class Semaphore {
  private taken = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly capacity: number) {}

  async acquire(): Promise<void> {
    if (this.taken < this.capacity) {
      this.taken++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.taken++;
  }

  release(): void {
    this.taken--;
    const next = this.waiters.shift();
    if (next) next();
  }

  /** Tokens currently held by running tasks. */
  inFlight(): number {
    return this.taken;
  }

  waiting(): number {
    return this.waiters.length;
  }
}

/**
 * Two-level request scheduling for the API layer:
 *
 * - Lane serialization: tasks sharing a `key` (the conversation ID) run
 *   strictly one after another, preserving turn order within one
 *   conversation. Keyless tasks (stateless requests without a conversation
 *   ID) share one unbounded lane in arrival order.
 * - Global cap: at most `concurrency` tasks execute at once across all
 *   lanes. The proxy already overlaps message + title completions on one
 *   account, and several box slots share an account; the pacing layer
 *   (pacer.ts) keeps the dispatch rate unchanged, this cap only bounds how
 *   many streams overlap. concurrency 1 reproduces the former single
 *   serial queue.
 */
export class RequestQueue {
  private lanes = new Map<string, PQueue>();
  private unkeyed: PQueue;
  private gate: Semaphore;

  constructor(
    concurrency: number = 1,
    private maxLanes = 64,
    /** Hard cap on tasks waiting to run. Unbounded waiting was a memory
     * DoS surface (audit F10): clients could park requests without limit.
     * Rejection carries QueueFullError; route layers map it to 503. */
    private maxQueued = 256,
  ) {
    this.gate = new Semaphore(Math.max(1, concurrency));
    this.unkeyed = new PQueue({ concurrency: Number.POSITIVE_INFINITY });
  }

  private laneFor(key: string): PQueue {
    let lane = this.lanes.get(key);
    if (lane) return lane;
    if (this.lanes.size >= this.maxLanes) {
      // Bound memory: drop the longest-standing idle lane before growing.
      for (const [k, q] of this.lanes) {
        if (q.pending === 0 && q.size === 0) {
          this.lanes.delete(k);
          break;
        }
      }
    }
    lane = new PQueue({ concurrency: 1 });
    this.lanes.set(key, lane);
    return lane;
  }

  async add<T>(fn: () => Promise<T>, key?: string): Promise<T> {
    // Reject via the promise, never a synchronous throw: callers uniformly
    // await this and the routes' catch handlers translate to 503.
    const queued = this.getSize();
    if (queued >= this.maxQueued) {
      return Promise.reject(new QueueFullError(queued));
    }
    const lane = key === undefined ? this.unkeyed : this.laneFor(key);
    return lane.add(async () => {
      await this.gate.acquire();
      try {
        return await fn();
      } finally {
        this.gate.release();
      }
    }) as Promise<T>;
  }

  getSize(): number {
    let size = this.unkeyed.size;
    for (const lane of this.lanes.values()) size += lane.size;
    return size + this.gate.waiting();
  }

  getPending(): number {
    let pending = this.unkeyed.pending;
    for (const lane of this.lanes.values()) pending += lane.pending;
    return pending - this.gate.waiting();
  }

  /** True when no task holds a concurrency slot and none is queued. */
  idle(): boolean {
    if (this.gate.inFlight() > 0) return false;
    if (this.unkeyed.size > 0 || this.unkeyed.pending > 0) return false;
    for (const lane of this.lanes.values()) {
      if (lane.size > 0 || lane.pending > 0) return false;
    }
    return true;
  }

  async waitForIdle(): Promise<void> {
    // Lane-idle implies the pipeline drained: a task waiting on the global
    // cap still counts as pending in its lane. Loop because new tasks can
    // be enqueued while we await.
    for (;;) {
      const qs = [this.unkeyed, ...this.lanes.values()];
      await Promise.all(qs.map((q) => q.onIdle()));
      if (
        qs.every((q) => q.size === 0 && q.pending === 0) &&
        this.gate.inFlight() === 0
      ) {
        return;
      }
    }
  }
}
