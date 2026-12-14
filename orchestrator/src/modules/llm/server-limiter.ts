// One limit per model server, shared by every process that calls it (the API and the pipeline worker), measured from the calls themselves
// (adaptive-limit.ts). The slots, the waiting calls in priority order, the limit and each model's solo speed live in Redis, so both
// processes count the same calls and a restart keeps what was learned. A slot is a lease that its holder renews; a process that dies
// stops renewing and its slots come back within a minute. If Redis cannot be reached the process counts its own calls in memory with
// the limit it last knew, and tries Redis again half a minute later.

import { createHash, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import Redis, { type RedisOptions } from 'ioredis';
import { DEFAULT_CEILING, initialLimitState, nextLimitState, SpeedBaselines, workUnits, type LimitState } from './adaptive-limit';
import type { LlmUsage } from './llm-client.interface';
import { ModelServerQueue } from './model-server-queue';

const logger = new Logger('ModelServerLimit');

/** How a call ended, for the limit: a call the caller stopped teaches nothing. */
export interface CallOutcome {
  model?: string;
  usage?: LlmUsage;
  /** Overloaded or out of time: 429, 503, or cut at the per-call bound (504). */
  failure?: boolean;
  cancelled?: boolean;
}

/** Where one call stands, by the caller's id: still waiting for a slot, or sent (with how long it waited). Kept 10 minutes after it ends. */
export interface CallState {
  state: 'waiting' | 'sent' | 'done';
  waitedMs: number;
  /** The server's limit when the call was sent: how many calls the server is given at once. */
  serverLimit?: number;
}
const callStates = new Map<string, CallState & { at: number }>();
const CALL_STATE_TTL_MS = 10 * 60_000;

function noteCall(callId: string | undefined, state: CallState): void {
  if (!callId) return;
  const now = Date.now();
  callStates.set(callId, { ...state, at: now });
  for (const [id, entry] of callStates) if (entry.state === 'done' && now - entry.at > CALL_STATE_TTL_MS) callStates.delete(id);
}

/** Where a call stands in this process (the API process answers every /llm/chat). Undefined for an id never seen or long finished. */
export function callState(callId: string): CallState | undefined {
  const entry = callStates.get(callId);
  if (!entry) return undefined;
  const { at, ...state } = entry;
  return state.state === 'waiting' ? { ...state, waitedMs: Date.now() - at + state.waitedMs } : state;
}

export interface Slot {
  release(outcome?: CallOutcome): void;
}

interface Learned {
  state: LimitState;
  speeds: Record<string, number>;
  lastModel?: string;
  lastDoneAt: number;
}

const LEASE_TTL_MS = 60_000;
const RENEW_MS = 20_000;
const WAITER_TTL_MS = 10_000;
const KEY_TTL_SECONDS = 30 * 24 * 3600;
const REDIS_RETRY_AFTER_MS = 30_000;
/** A health probe waits until no real work has run on the server for this long, so it never lands between two parts of a reading. */
export const IDLE_BEFORE_PROBE_MS = 60_000;

// Takes a slot if this waiter is among the first (free slots) waiters, most urgent first. Expired slots and waiters that stopped asking
// are dropped first. The limit is what was learned (ARGV[4], this process's copy, until one is stored), under the ceiling (ARGV[8]).
// Answers {granted, running}.
const ACQUIRE = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local dead = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)
for _, w in ipairs(dead) do redis.call('ZREM', KEYS[2], w) end
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
if not redis.call('ZSCORE', KEYS[2], ARGV[2]) then redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2]) end
redis.call('ZADD', KEYS[3], now + tonumber(ARGV[6]), ARGV[2])
local running = redis.call('ZCARD', KEYS[1])
local limit = tonumber(ARGV[4])
local stored = redis.call('HGET', KEYS[4], 'limit')
if stored then limit = math.min(tonumber(stored), tonumber(ARGV[8])) end
local rank = redis.call('ZRANK', KEYS[2], ARGV[2])
if rank < limit - running then
  redis.call('ZREM', KEYS[2], ARGV[2])
  redis.call('ZREM', KEYS[3], ARGV[2])
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[5]), ARGV[2])
  for i = 1, 4 do redis.call('EXPIRE', KEYS[i], ARGV[7]) end
  return {1, running + 1}
end
for i = 1, 4 do redis.call('EXPIRE', KEYS[i], ARGV[7]) end
return {0, running}
`;

const COUNTS = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local dead = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)
for _, w in ipairs(dead) do redis.call('ZREM', KEYS[2], w) end
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
return {redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2])}
`;

/** Connection options for the limit's Redis: a command that cannot be answered fails within two seconds, and the process counts alone. */
export const LIMIT_STORE_REDIS_OPTIONS: RedisOptions = { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: 2_000 };

export function createLimitStore(url: string): Redis {
  const store = new Redis(url, LIMIT_STORE_REDIS_OPTIONS);
  store.on('error', (err: Error) => logger.warn(`limit store unreachable: ${err.message}`));
  return store;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('aborted');
}

export class ServerLimiter {
  private learned: Learned = { state: initialLimitState(), speeds: {}, lastDoneAt: 0 };
  private readonly local: ModelServerQueue;
  private readonly keys: string[];
  private readonly label: string;
  private redisDownUntil = 0;
  private readonly holding = new Set<{ peak: number }>();
  private writes: Promise<void> = Promise.resolve();

  constructor(
    serverRoot: string,
    private readonly ceiling: number,
    private readonly store?: Redis,
    private readonly options: { pollMs?: number; now?: () => number } = {},
  ) {
    // The server's address never reaches a key or a log line: a short digest names it.
    this.label = createHash('sha256').update(serverRoot).digest('hex').slice(0, 12);
    const prefix = `llm-server:${this.label}`;
    this.keys = [`${prefix}:slots`, `${prefix}:waiting`, `${prefix}:waiting-alive`, `${prefix}:learned`];
    this.local = new ModelServerQueue(this.learned.state.limit);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get cap(): number {
    return this.ceiling > 0 ? this.ceiling : DEFAULT_CEILING;
  }

  /** The limit now (what was learned, under the ceiling). */
  get limit(): number {
    return Math.min(this.learned.state.limit, this.cap);
  }

  private redisUsable(): boolean {
    return this.store !== undefined && this.now() >= this.redisDownUntil;
  }

  private redisFailed(err: unknown): void {
    this.redisDownUntil = this.now() + REDIS_RETRY_AFTER_MS;
    logger.warn(`server ${this.label}: limit store failed (${(err as Error).message}); counting this process's calls alone for now`);
  }

  private async loadLearned(): Promise<void> {
    if (!this.redisUsable()) return;
    try {
      const json = await this.store!.hget(this.keys[3], 'json');
      if (json) this.learned = JSON.parse(json) as Learned;
      this.local.setLimit(this.limit);
    } catch (err) {
      this.redisFailed(err);
    }
  }

  /** Real work running or waiting on this server, plus one if a call ended under a minute ago. */
  async busy(): Promise<number> {
    const recent = this.now() - this.learned.lastDoneAt < IDLE_BEFORE_PROBE_MS ? 1 : 0;
    const local = this.local.busy();
    if (!this.redisUsable()) return local + recent;
    try {
      const [running, waiting] = (await this.store!.eval(COUNTS, 3, this.keys[0], this.keys[1], this.keys[2], this.now())) as [number, number];
      const json = await this.store!.hget(this.keys[3], 'json');
      const lastDoneAt = json ? (JSON.parse(json) as Learned).lastDoneAt : 0;
      return Math.max(running + waiting, local) + (this.now() - lastDoneAt < IDLE_BEFORE_PROBE_MS ? 1 : 0);
    } catch (err) {
      this.redisFailed(err);
      return local + recent;
    }
  }

  /** Waits for a slot, most urgent first (lower priority number), then first come. A caller that leaves while waiting gives its place up. */
  async acquire(priority: number, signal?: AbortSignal, callId?: string): Promise<Slot> {
    if (signal?.aborted) throw abortError(signal);
    const askedAt = Date.now();
    noteCall(callId, { state: 'waiting', waitedMs: 0 });
    try {
      const slot = await this.acquireSlot(priority, signal);
      noteCall(callId, { state: 'sent', waitedMs: Date.now() - askedAt, serverLimit: this.limit });
      return {
        release: (outcome) => {
          const sent = callId ? callStates.get(callId) : undefined;
          if (sent) noteCall(callId, { state: 'done', waitedMs: sent.waitedMs, serverLimit: sent.serverLimit });
          slot.release(outcome);
        },
      };
    } catch (err) {
      noteCall(callId, { state: 'done', waitedMs: Date.now() - askedAt });
      throw err;
    }
  }

  private async acquireSlot(priority: number, signal?: AbortSignal): Promise<Slot> {
    await this.loadLearned();
    const record = { peak: 0 };
    const modelBefore = this.learned.lastModel;
    let free: () => Promise<{ running: number; waiting: number }>;
    let running: number;
    const viaRedis = this.redisUsable() ? await this.acquireShared(priority, signal) : null;
    if (viaRedis) {
      ({ free, running } = viaRedis);
    } else {
      const release = await this.local.acquire(priority, signal);
      running = this.local.runningCount();
      free = async () => {
        const before = { running: this.local.runningCount(), waiting: this.local.waitingCount() };
        release();
        return before;
      };
    }
    this.holding.add(record);
    for (const held of this.holding) held.peak = Math.max(held.peak, running);
    const startedAt = this.now();
    let released = false;
    return {
      release: (outcome) => {
        if (released) return;
        released = true;
        this.holding.delete(record);
        this.writes = this.writes
          .then(async () => {
            // Counted as the call ends, before its slot is handed on: the calls running with it, and whether any were waiting.
            const atEnd = await free();
            if (!outcome || outcome.cancelled || !outcome.model) return;
            await this.learn(outcome, { elapsedMs: this.now() - startedAt, concurrent: Math.max(record.peak, atEnd.running), waiting: atEnd.waiting > 0, modelBefore });
          })
          .catch((err: unknown) => logger.warn(`server ${this.label}: limit not updated (${(err as Error).message})`));
      },
    };
  }

  /** The Redis slot, or null when Redis failed (the caller then counts in this process). Polls until granted or the caller leaves. */
  private async acquireShared(priority: number, signal?: AbortSignal): Promise<{ free: () => Promise<{ running: number; waiting: number }>; running: number } | null> {
    const id = randomUUID();
    const score = priority * 1e13 + this.now();
    const pollMs = this.options.pollMs ?? 500;
    const leave = () => this.store!.zrem(this.keys[1], id).catch(() => undefined);
    for (;;) {
      if (signal?.aborted) {
        await leave();
        throw abortError(signal);
      }
      let granted: number;
      let running: number;
      try {
        [granted, running] = (await this.store!.eval(ACQUIRE, 4, ...this.keys, this.now(), id, score, this.limit, LEASE_TTL_MS, WAITER_TTL_MS, KEY_TTL_SECONDS, this.cap)) as [number, number];
      } catch (err) {
        this.redisFailed(err);
        await leave();
        return null;
      }
      if (granted === 1) {
        const renew = setInterval(() => {
          this.store!.zadd(this.keys[0], 'XX', this.now() + LEASE_TTL_MS, id).catch(() => undefined);
        }, RENEW_MS);
        renew.unref?.();
        return {
          running,
          free: async () => {
            clearInterval(renew);
            try {
              const [r, w] = (await this.store!.eval(COUNTS, 3, this.keys[0], this.keys[1], this.keys[2], this.now())) as [number, number];
              await this.store!.zrem(this.keys[0], id);
              return { running: r, waiting: w };
            } catch (err) {
              this.redisFailed(err);
              return { running: 0, waiting: 0 };
            }
          },
        };
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }

  private async learn(outcome: CallOutcome, call: { elapsedMs: number; concurrent: number; waiting: boolean; modelBefore?: string }): Promise<void> {
    await this.loadLearned(); // another process may have learned meanwhile
    const model = outcome.model!;
    const speeds = new SpeedBaselines({ ...this.learned.speeds });
    const units = workUnits(outcome.usage);
    const expectedMs = units === null ? null : speeds.expectedMs(model, units);
    const before = this.learned.state.limit;
    const state = nextLimitState(this.learned.state, { elapsedMs: call.elapsedMs, expectedMs, concurrent: call.concurrent, waiting: call.waiting, failure: outcome.failure }, this.cap);
    if (units !== null && !outcome.failure) {
      speeds.learn(model, { units, elapsedMs: call.elapsedMs, concurrent: call.concurrent, modelSwitched: call.modelBefore !== undefined && call.modelBefore !== model });
    }
    this.learned = { state, speeds: speeds.toJSON(), lastModel: model, lastDoneAt: this.now() };
    this.local.setLimit(this.limit);
    if (state.limit !== before) {
      const why = outcome.failure ? 'a call failed for load or time' : expectedMs !== null && call.elapsedMs / expectedMs >= 1.6 ? 'a call was held up' : 'calls kept their solo speed';
      logger.log(`server ${this.label}: limit ${before} -> ${state.limit} (${why}; ${call.concurrent} at once)`);
    }
    if (!this.redisUsable()) return;
    try {
      await this.store!.multi().hset(this.keys[3], 'json', JSON.stringify(this.learned), 'limit', String(state.limit)).expire(this.keys[3], KEY_TTL_SECONDS).exec();
    } catch (err) {
      this.redisFailed(err);
    }
  }

  /** For tests: wait until every released slot has been counted and learned from. */
  settled(): Promise<void> {
    return this.writes;
  }
}

const limiters = new Map<string, ServerLimiter>();

/** The one limiter of the model server at `serverRoot` in this process. */
export function limiterFor(serverRoot: string, ceiling: number, store?: Redis): ServerLimiter {
  let limiter = limiters.get(serverRoot);
  if (!limiter) {
    limiter = new ServerLimiter(serverRoot, ceiling, store);
    limiters.set(serverRoot, limiter);
  }
  return limiter;
}
