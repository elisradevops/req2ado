// How many calls a model server is sent at once, measured instead of set by hand (owner, 2026-12-13: a hand-set LLM_SERVER_CONCURRENCY goes
// stale silently when the server, its memory or its models change).
//
// The usual adaptive limits (Envoy's adaptive concurrency filter, Netflix concurrency-limits) judge load from a minimum latency and a
// percentile of many short requests in each 100 ms window. These calls are few and take minutes, so the signal here is how much slower a
// call ran than the same model runs alone, per unit of work (its tokens), which one finished call already shows:
//   - A call that shared the server and ran at least 1.6x its solo time was held up: the server does not run that many at once. The limit
//     comes down to what the server did run (calls at once / slowdown). On a server that answers one request at a time, in arrival order,
//     the first of two calls runs at full speed and the second waits, so one held-up call is the evidence; outside the cautious start and
//     a probe, two in the last four are needed, so one slow answer from a busy provider does not lower it.
//   - A full round at speed (as many calls short of held up as the limit, all while others waited) raises it: doubled until the first sign
//     of load (TCP's slow start), then one at a time. A round, not one call: on a server that answers in arrival order the first of two
//     calls always finishes at full speed.
//   - A raised limit is on trial until a full round confirms it: one held-up call brings it straight back, and the next raise then needs
//     twice as many rounds (up to 32). From one call at a time this is the probe at two, which on a one-at-a-time server costs one
//     held-up call, then waits longer each time.
//   - A failure that says the server is overloaded or out of time (429, 503, a call cut at the per-call bound) halves it (loss-based, as
//     Netflix's library advises for clients).
// A call shorter than 10 s solo never lowers it: a short call's time is mostly the provider's response delay, not work.

import type { LlmUsage } from './llm-client.interface';

export const START_LIMIT = 1;
/** The limit when LLM_SERVER_CONCURRENCY sets no ceiling. */
export const DEFAULT_CEILING = 16;
export const MIN_LOWERING_SAMPLE_MS = 10_000;
const HELD_UP = 1.6;
const MAX_ROUNDS = 32;

export interface LimitState {
  limit: number;
  /** No sign of load yet: raises double, and a held-up call lowers to what the server ran. */
  slowStart: boolean;
  /** Raised or lowered and not yet confirmed by a full round at full speed: one held-up call lowers it. */
  unconfirmed: boolean;
  /** Reached by a raise: if it fails, the next raise waits twice as many rounds. */
  raised: boolean;
  /** Full-speed calls in a row. */
  fullSpeedRun: number;
  /** Full rounds needed before a raise. */
  rounds: number;
  /** The last four shared calls long enough to judge: 1 for held up. */
  recentHeldUp: number[];
}

export interface CallSample {
  elapsedMs: number;
  /** How long this call takes the model alone (its work at the model's solo speed); null while that speed is unknown. */
  expectedMs: number | null;
  /** The most calls this server was running while this one ran, this one included. */
  concurrent: number;
  /** Calls were waiting for a slot when this one finished. */
  waiting: boolean;
  /** It failed in a way that says the server is overloaded or out of time. */
  failure?: boolean;
}

export function initialLimitState(): LimitState {
  return { limit: START_LIMIT, slowStart: true, unconfirmed: false, raised: false, fullSpeedRun: 0, rounds: 1, recentHeldUp: [] };
}

function clamp(state: LimitState, ceiling: number): LimitState {
  return { ...state, limit: Math.max(1, Math.min(state.limit, Math.max(1, ceiling))) };
}

function lowered(state: LimitState, limit: number, ceiling: number): LimitState {
  const next = Math.max(1, limit);
  return clamp(
    {
      ...state,
      limit: next,
      slowStart: false,
      unconfirmed: next > 1,
      raised: false,
      fullSpeedRun: 0,
      rounds: state.raised && state.unconfirmed ? Math.min(MAX_ROUNDS, state.rounds * 2) : state.rounds,
      recentHeldUp: [],
    },
    ceiling,
  );
}

export function nextLimitState(state: LimitState, sample: CallSample, ceiling: number): LimitState {
  if (sample.failure) return lowered({ ...state, slowStart: false }, Math.floor(state.limit / 2), ceiling);
  if (sample.expectedMs === null || sample.expectedMs <= 0 || sample.elapsedMs <= 0) return clamp(state, ceiling);
  const slowdown = sample.elapsedMs / sample.expectedMs;
  const shared = sample.concurrent > 1;
  // A call that ran with more calls than the limit now allows reports a load the limit was already lowered for: it is not counted again.
  const judged = shared && sample.expectedMs >= MIN_LOWERING_SAMPLE_MS && sample.concurrent <= state.limit;
  const heldUp = judged && slowdown >= HELD_UP;
  const recentHeldUp = judged ? [...state.recentHeldUp, heldUp ? 1 : 0].slice(-4) : state.recentHeldUp;

  if (heldUp) {
    if (state.slowStart) return lowered(state, Math.min(state.limit - 1, Math.floor(sample.concurrent / slowdown)), ceiling);
    if (state.unconfirmed || recentHeldUp.reduce((a, b) => a + b, 0) >= 2) return lowered(state, state.limit - 1, ceiling);
    return clamp({ ...state, recentHeldUp, fullSpeedRun: 0 }, ceiling);
  }
  // Anything short of held up counts as keeping speed: a provider's own noise (a third either way) must not stall growth.
  if (!shared && state.limit > 1) return clamp({ ...state, recentHeldUp }, ceiling); // ran alone with room to spare: says nothing

  let next: LimitState = { ...state, recentHeldUp, fullSpeedRun: state.fullSpeedRun + 1 };
  if (next.unconfirmed && next.fullSpeedRun >= next.limit) next = { ...next, unconfirmed: false, raised: false, rounds: next.raised ? 1 : next.rounds };
  if (next.fullSpeedRun >= next.limit * next.rounds && sample.waiting && sample.concurrent >= next.limit) {
    next = { ...next, limit: next.slowStart ? next.limit * 2 : next.limit + 1, unconfirmed: true, raised: true, fullSpeedRun: 0 };
  }
  return clamp(next, ceiling);
}

/** A call's work: written tokens fully, read tokens at a tenth (reading a prompt is far faster than writing). Null when unknown. */
export function workUnits(usage: LlmUsage | undefined): number | null {
  if (!usage) return null;
  const units = (usage.completionTokens ?? 0) + (usage.promptTokens ?? 0) / 10;
  return units > 0 ? units : null;
}

const SPEED_SMOOTHING = 0.3;

/** Each model's solo speed (ms per work unit), learned only from calls that ran alone with their model already loaded. */
export class SpeedBaselines {
  constructor(private readonly msPerUnit: Record<string, number> = {}) {}

  learn(model: string, call: { units: number; elapsedMs: number; concurrent: number; modelSwitched: boolean }): void {
    if (call.concurrent > 1 || call.modelSwitched || call.units <= 0 || call.elapsedMs <= 0) return;
    const sample = call.elapsedMs / call.units;
    const known = this.msPerUnit[model];
    this.msPerUnit[model] = known === undefined ? sample : known + SPEED_SMOOTHING * (sample - known);
  }

  expectedMs(model: string, units: number): number | null {
    const known = this.msPerUnit[model];
    return known === undefined ? null : Math.round(known * units);
  }

  toJSON(): Record<string, number> {
    return { ...this.msPerUnit };
  }
}
