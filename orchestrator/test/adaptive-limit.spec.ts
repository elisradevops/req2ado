import { initialLimitState, nextLimitState, SpeedBaselines, workUnits, type CallSample, type LimitState } from '../src/modules/llm/adaptive-limit';

// Owner, 2026-12-13: a hand-set LLM_SERVER_CONCURRENCY goes stale silently. The limit is measured instead (adaptive-limit.ts).
const call = (over: Partial<CallSample> = {}): CallSample => ({ elapsedMs: 20_000, expectedMs: 20_000, concurrent: 1, waiting: true, ...over });
const settled = (over: Partial<LimitState> = {}): LimitState => ({ ...initialLimitState(), slowStart: false, ...over });
const run = (state: LimitState, samples: CallSample[], ceiling = 16) => samples.reduce((s, sample) => nextLimitState(s, sample, ceiling), state);
const pair = () => [call({ concurrent: 2 }), call({ concurrent: 2, elapsedMs: 40_000 })]; // a one-at-a-time server, in arrival order

describe('the model server limit', () => {
  it('starts at one call, so the first call teaches the model its solo speed', () => {
    expect(initialLimitState().limit).toBe(1);
    expect(run(initialLimitState(), [call({ expectedMs: null })]).limit).toBe(1);
  });

  it('on a server that answers one request at a time, in order, settles at one after a single held-up call', () => {
    let s = run(initialLimitState(), [call()]); // a full-speed call with another waiting: try two
    expect(s.limit).toBe(2);
    s = run(s, [call({ concurrent: 2 })]); // the first of the pair finishes at full speed: not yet a full round
    expect(s.limit).toBe(2);
    s = run(s, [call({ concurrent: 2, elapsedMs: 40_000 })]); // the second waited for it
    expect(s).toMatchObject({ limit: 1, slowStart: false, rounds: 2 });
  });

  it('tries two again only after twice as many full-speed calls each time a try fails', () => {
    let s = run(initialLimitState(), [call(), ...pair()]);
    expect(run(s, [call()]).limit).toBe(1);
    s = run(s, [call(), call()]);
    expect(s.limit).toBe(2);
    s = run(s, pair());
    expect(s).toMatchObject({ limit: 1, rounds: 4 });
    expect(run(s, [call(), call(), call()]).limit).toBe(1);
  });

  it('on a server that runs four at once, doubles by full rounds and settles at four', () => {
    let s = run(initialLimitState(), [call(), call({ concurrent: 2 }), call({ concurrent: 2 })]);
    expect(s.limit).toBe(4);
    s = run(s, Array.from({ length: 4 }, () => call({ concurrent: 4 })));
    expect(s.limit).toBe(8);
    // Eight at once on four slots: the first four at full speed, the next four held up for one call's time.
    s = run(s, [...Array.from({ length: 4 }, () => call({ concurrent: 8 })), call({ concurrent: 8, elapsedMs: 40_000 })]);
    expect(s.limit).toBe(4);
    s = run(s, Array.from({ length: 3 }, () => call({ concurrent: 8, elapsedMs: 40_000 }))); // ran before the lowering: not counted again
    expect(s.limit).toBe(4);
  });

  it('once settled, a failed raise comes straight back and the next waits longer', () => {
    let s = run(settled({ limit: 4 }), Array.from({ length: 4 }, () => call({ concurrent: 4 })));
    expect(s).toMatchObject({ limit: 5, unconfirmed: true });
    s = run(s, [call({ concurrent: 5, elapsedMs: 40_000 })]);
    expect(s).toMatchObject({ limit: 4, rounds: 2 });
    expect(run(s, Array.from({ length: 7 }, () => call({ concurrent: 4 }))).limit).toBe(4);
    expect(run(s, Array.from({ length: 8 }, () => call({ concurrent: 4 }))).limit).toBe(5);
  });

  it('one slow answer on a confirmed limit does not lower it; a second in the last four does', () => {
    const s = run(settled({ limit: 4 }), [call({ concurrent: 4, elapsedMs: 40_000, waiting: false })]);
    expect(s.limit).toBe(4);
    expect(run(s, [call({ concurrent: 4, elapsedMs: 40_000, waiting: false })]).limit).toBe(3);
  });

  it('a short call never lowers it: its time is mostly the provider\'s response delay', () => {
    expect(run(settled({ limit: 4, unconfirmed: true }), [call({ concurrent: 4, expectedMs: 2_000, elapsedMs: 9_000 })]).limit).toBe(4);
  });

  it('raises only while calls wait and the server is used up to the limit', () => {
    expect(nextLimitState(settled({ limit: 2 }), call({ concurrent: 2, waiting: false }), 16).limit).toBe(2);
    expect(run(settled({ limit: 3 }), Array.from({ length: 3 }, () => call({ concurrent: 2 }))).limit).toBe(3);
  });

  it('halves on an overload or a cut call, never below one, and ends the cautious start', () => {
    expect(nextLimitState(settled({ limit: 6 }), call({ failure: true }), 16).limit).toBe(3);
    expect(nextLimitState(settled({ limit: 1 }), call({ failure: true }), 16).limit).toBe(1);
    expect(nextLimitState(initialLimitState(), call({ failure: true }), 16).slowStart).toBe(false);
  });

  it('changes nothing while the model\'s solo speed is unknown', () => {
    expect(nextLimitState(settled({ limit: 3 }), call({ expectedMs: null, concurrent: 3, elapsedMs: 90_000 }), 16).limit).toBe(3);
  });

  it('keeps under the ceiling LLM_SERVER_CONCURRENCY sets', () => {
    expect(run(settled({ limit: 4 }), Array.from({ length: 4 }, () => call({ concurrent: 4 })), 4).limit).toBe(4);
    expect(nextLimitState(settled({ limit: 5 }), call({ concurrent: 1, waiting: false }), 1).limit).toBe(1);
  });
});

describe('workUnits', () => {
  it('counts written tokens fully and read tokens at a tenth', () => {
    expect(workUnits({ promptTokens: 2000, completionTokens: 300 })).toBe(500);
    expect(workUnits(undefined)).toBeNull();
    expect(workUnits({ promptTokens: 0, completionTokens: 0 })).toBeNull();
  });
});

describe('SpeedBaselines', () => {
  it('learns a model\'s solo speed from calls that ran alone, and gives a call\'s expected time', () => {
    const speeds = new SpeedBaselines();
    expect(speeds.expectedMs('m', 100)).toBeNull();
    speeds.learn('m', { units: 100, elapsedMs: 10_000, concurrent: 1, modelSwitched: false });
    expect(speeds.expectedMs('m', 200)).toBe(20_000);
  });

  it('never learns from a call that shared the server or that loaded its model first', () => {
    const speeds = new SpeedBaselines();
    speeds.learn('m', { units: 100, elapsedMs: 50_000, concurrent: 2, modelSwitched: false });
    speeds.learn('m', { units: 100, elapsedMs: 90_000, concurrent: 1, modelSwitched: true });
    expect(speeds.expectedMs('m', 100)).toBeNull();
  });

  it('follows the model as it changes, smoothed', () => {
    const speeds = new SpeedBaselines();
    speeds.learn('m', { units: 100, elapsedMs: 10_000, concurrent: 1, modelSwitched: false });
    speeds.learn('m', { units: 100, elapsedMs: 20_000, concurrent: 1, modelSwitched: false });
    const expected = speeds.expectedMs('m', 100)!;
    expect(expected).toBeGreaterThan(10_000);
    expect(expected).toBeLessThan(20_000);
  });
});
