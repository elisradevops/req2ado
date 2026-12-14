// How many model calls one model server is sent at once, most urgent first (LLM_SERVER_CONCURRENCY).
//
// A local model server can answer one request at a time and hold one large model in memory. Calls sent to it together wait inside it while
// their own time limits run, and a call for another model swaps the one being read out of memory (owner finding 2026-12-13: a structure
// reading, a document study, an AI summary and health checks sent at once, and the reading's parts timed out). With a limit, the
// orchestrator holds the extra calls itself: a call's time limit starts only when it is sent, and the part the user is waiting for goes
// first. Without a limit (0, the default: a provider behind a proxy runs many calls at once) every call goes at once, as before.
//
// One queue per server in this process, shared by every user's client. Calls made from another process (the pipeline worker) are not
// counted: they come one job at a time, and the wizard's readings, which this is for, all go through this process.

import type { LlmChatOptions } from './llm-client.interface';

/** Lower goes first: a structure part (Start waits for it), then a study window, then any other call. */
export function priorityOf(opts: Pick<LlmChatOptions, 'budgetKind'> | undefined): number {
  if (opts?.budgetKind === 'structure') return 0;
  if (opts?.budgetKind === 'study') return 1;
  return 2;
}

interface Waiter {
  priority: number;
  order: number;
  grant: (release: () => void) => void;
}

export class ModelServerQueue {
  private running = 0;
  private waiting: Waiter[] = [];
  private arrivals = 0;

  /** `limit` calls at once; 0 is no limit. */
  constructor(private limit: number) {}

  /** A new limit (server-limiter.ts measures it): a raise lets waiting calls go at once; a lowering lets running calls finish. */
  setLimit(limit: number): void {
    this.limit = limit;
    this.drain();
  }

  runningCount(): number {
    return this.running;
  }

  waitingCount(): number {
    return this.waiting.length;
  }

  /** Calls running plus calls waiting: a health check is left for later while this is above 0 (see ModelHealthService). */
  busy(): number {
    return this.running + this.waiting.length;
  }

  /** Waits for a slot (most urgent first, then first come) and answers the function that gives it back. A caller that leaves while
   *  waiting (its signal aborts) gives its place up: the promise rejects and the call is never sent. */
  acquire(priority: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    if (this.limit <= 0 || (this.running < this.limit && this.waiting.length === 0)) {
      this.running += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { priority, order: this.arrivals++, grant: resolve };
      this.waiting.push(waiter);
      this.waiting.sort((a, b) => a.priority - b.priority || a.order - b.order);
      signal?.addEventListener(
        'abort',
        () => {
          const at = this.waiting.indexOf(waiter);
          if (at < 0) return; // already running: its caller's own signal stops it
          this.waiting.splice(at, 1);
          reject(signal.reason ?? new Error('aborted'));
        },
        { once: true },
      );
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiting.length > 0 && (this.limit <= 0 || this.running < this.limit)) {
      this.running += 1;
      this.waiting.shift()!.grant(this.releaser());
    }
  }
}

const queues = new Map<string, ModelServerQueue>();

/** The one queue of the model server at `serverRoot` in this process. */
export function queueFor(serverRoot: string, limit: number): ModelServerQueue {
  let queue = queues.get(serverRoot);
  if (!queue) {
    queue = new ModelServerQueue(limit);
    queues.set(serverRoot, queue);
  }
  return queue;
}
