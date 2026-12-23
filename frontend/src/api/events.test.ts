import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isValidLiveFrame, subscribeToJobEvents } from './events';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  withCredentials: boolean;
  closed = false;
  listeners: Record<string, ((event: MessageEvent) => void)[]> = {};

  constructor(url: string, options?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = options?.withCredentials ?? false;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (event: MessageEvent) => void): void {
    (this.listeners[type] ??= []).push(handler);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data: unknown): void {
    for (const handler of this.listeners[type] ?? []) {
      handler({ data: JSON.stringify(data) } as MessageEvent);
    }
  }
}

// Older tests here never unsubscribe. Their visibility listeners are removed after every test, so they cannot reopen streams in a later one.
const visibilityListeners: EventListenerOrEventListenerObject[] = [];
beforeEach(() => {
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'visibilitychange') visibilityListeners.push(listener);
    add(type, listener, options);
  });
});
afterEach(() => {
  for (const listener of visibilityListeners.splice(0)) document.removeEventListener('visibilitychange', listener);
});

describe('subscribeToJobEvents', () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens an EventSource against the job events endpoint and forwards parsed stage payloads', () => {
    const onStage = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', onStage);

    const source = FakeEventSource.instances[0];
    expect(source.url).toBe('https://api.example/jobs/job-1/events');
    // Real regression: without this, the session cookie AuthGuard requires
    // is never sent (EventSource defaults to no credentials on a
    // cross-origin request), the SSE connection 401s, and the job silently
    // looks stuck forever even though it's progressing server-side.
    expect(source.withCredentials).toBe(true);

    source.emit('stage', { stage: 'parse' });
    expect(onStage).toHaveBeenCalledWith('parse');
  });

  // The server ends the stream itself on a final stage. A browser EventSource then reconnects on its own (about 3 s later) to a job that is
  // already finished -- seen live as a second, pointless /events request, once with a 503. Closing on the final stage prevents that.
  it.each(['diff_ready', 'succeeded', 'failed', 'cancelled'])('closes the stream after the final stage %s, so the browser never reconnects', (stage) => {
    const onStage = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', onStage);
    const source = FakeEventSource.instances[0];

    source.emit('stage', { stage });

    expect(onStage).toHaveBeenCalledWith(stage);
    expect(source.closed).toBe(true);
  });

  it('keeps the stream open when onStage rejects a stale terminal stage, then closes on a valid terminal stage', () => {
    const onStage = vi.fn((stage: string) => (stage === 'diff_ready' ? false : undefined));
    const onNarration = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', onStage, onNarration);
    const source = FakeEventSource.instances[0];

    source.emit('stage', { stage: 'diff_ready' });
    expect(source.closed).toBe(false);

    source.emit('stage', { stage: 'writing' });
    source.emit('narration', {
      phase: 'writing',
      writeSubPhase: 'create',
      branchIndex: null,
      branchCount: 0,
      blocksDone: 1,
      blocksTotal: 3,
      kbGrounded: false,
      kbCitations: [],
      message: 'Creating work items -- 1 of 3',
    });
    expect(onNarration).toHaveBeenCalledTimes(1);
    expect(source.closed).toBe(false);

    source.emit('stage', { stage: 'succeeded' });
    expect(source.closed).toBe(true);
  });

  it('keeps the stream open for every non-final stage', () => {
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn());
    const source = FakeEventSource.instances[0];

    for (const stage of ['parse', 'infer_hierarchy_start', 'generate_requirements_done', 'dedup_check', 'writing']) source.emit('stage', { stage });

    expect(source.closed).toBe(false);
  });

  it('forwards parsed narration payloads to onNarration', () => {
    const onNarration = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), onNarration);

    const source = FakeEventSource.instances[0];
    const narration = {
      phase: 'infer_hierarchy',
      branchIndex: 0,
      branchCount: 3,
      blocksDone: 10,
      blocksTotal: 50,
      kbGrounded: false,
      kbCitations: [],
      message: 'Analyzing structure (section 1 of 3)',
    };
    source.emit('narration', narration);

    expect(onNarration).toHaveBeenCalledWith(narration);
  });

  it('does not throw when a narration event arrives and onNarration is omitted', () => {
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn());
    const source = FakeEventSource.instances[0];

    expect(() => source.emit('narration', { phase: 'infer_hierarchy', message: 'x' })).not.toThrow();
  });

  it('skips (and logs) a malformed narration payload instead of forwarding undefined fields', () => {
    // Previously a blind `as NarrationEvent` cast -- a shape mismatch (a
    // renamed/dropped field on the backend) silently propagated `undefined`
    // into typed state with no signal at all.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onNarration = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), onNarration);
    const source = FakeEventSource.instances[0];

    source.emit('narration', { phase: 'infer_hierarchy', message: 'x' }); // missing branchCount/blocksDone/etc

    expect(onNarration).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('skips (and logs) a narration payload with an unrecognized phase', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onNarration = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), onNarration);
    const source = FakeEventSource.instances[0];

    source.emit('narration', {
      phase: 'some_future_phase_this_frontend_does_not_know_about',
      branchIndex: 0,
      branchCount: 3,
      blocksDone: 10,
      blocksTotal: 50,
      kbGrounded: false,
      kbCitations: [],
      message: 'x',
    });

    expect(onNarration).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('skips (and logs) a malformed stage payload instead of forwarding an unrecognized stage', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onStage = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', onStage);
    const source = FakeEventSource.instances[0];

    source.emit('stage', { stage: 'some_future_stage_this_frontend_does_not_know_about' });

    expect(onStage).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('calls onError on the native error event (previously no handling at all -- a silent infinite reconnect loop)', () => {
    const onError = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, onError);
    const source = FakeEventSource.instances[0];

    source.emit('error', {});

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does not throw when an error event arrives and onError is omitted', () => {
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn());
    const source = FakeEventSource.instances[0];

    expect(() => source.emit('error', {})).not.toThrow();
  });

  it('returns a function that closes the underlying EventSource', () => {
    const unsubscribe = subscribeToJobEvents('job-1', 'https://api.example', vi.fn());
    const source = FakeEventSource.instances[0];

    expect(source.closed).toBe(false);
    unsubscribe();
    expect(source.closed).toBe(true);
  });
});


describe('subscribeToJobEvents live run events', () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const progress = {
    type: 'progress', seq: 3, pct: 42, stage: 'improve', unit: 'items', done: 12, total: 36,
    estimated: true, emittedAt: 'x',
  };
  const frame = { type: 'live', seq: 4, lane: 0, kind: 'item', ref: 'r1', title: 'Chassis size', emittedAt: 'x' };
  const beat = { type: 'heartbeat', at: 'x', idleSeconds: 15, inFlight: [{ lane: 0, kind: 'writing', ref: 'r1' }] };

  it('registers no live listeners unless handlers are given, so an older page is unaffected', () => {
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn());
    const source = FakeEventSource.instances[0];
    expect(Object.keys(source.listeners).sort()).toEqual(['error', 'narration', 'stage']);
  });

  it('forwards valid progress, live and heartbeat events', () => {
    const handlers = { onProgress: vi.fn(), onLive: vi.fn(), onHeartbeat: vi.fn() };
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, undefined, handlers);
    const source = FakeEventSource.instances[0];
    source.emit('progress', progress);
    source.emit('live', frame);
    source.emit('heartbeat', beat);
    expect(handlers.onProgress).toHaveBeenCalledWith(progress);
    expect(handlers.onLive).toHaveBeenCalledWith(frame);
    expect(handlers.onHeartbeat).toHaveBeenCalledWith(beat);
  });

  it('drops an unknown frame kind, stage or unit quietly (a newer backend may send more)', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handlers = { onProgress: vi.fn(), onLive: vi.fn() };
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, undefined, handlers);
    const source = FakeEventSource.instances[0];
    source.emit('live', { ...frame, kind: 'telepathy' });
    source.emit('progress', { ...progress, stage: 'brand_new_stage' });
    source.emit('progress', { ...progress, unit: 'parsecs' });
    expect(handlers.onLive).not.toHaveBeenCalled();
    expect(handlers.onProgress).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(2); // a progress event is a known type, so a bad shape is reported
  });

  it('rejects out-of-range or malformed payloads without throwing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handlers = { onProgress: vi.fn(), onLive: vi.fn(), onHeartbeat: vi.fn() };
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, undefined, handlers);
    const source = FakeEventSource.instances[0];
    source.emit('progress', { ...progress, pct: 140 });
    source.emit('progress', { ...progress, seq: 'x' });
    source.emit('live', { ...frame, lane: 'a' });
    source.emit('live', { type: 'live', seq: 1, lane: 0, kind: 'compare', compare: { kind: 'conflict' } });
    source.emit('heartbeat', { ...beat, idleSeconds: 'soon' });
    source.emit('heartbeat', { ...beat, inFlight: [{ lane: 0, kind: 'item' }] });
    for (const listener of source.listeners.live ?? []) listener({ data: 'not json' } as MessageEvent);
    expect(handlers.onProgress).not.toHaveBeenCalled();
    expect(handlers.onLive).not.toHaveBeenCalled();
    expect(handlers.onHeartbeat).not.toHaveBeenCalled();
  });

  it('accepts a complete compare frame', () => {
    const onLive = vi.fn();
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, undefined, { onLive });
    const compare = {
      kind: 'duplicate', similarity: 0.9, a: { ref: 'proposed', text: 'one' }, b: { ref: 'ado-1', text: 'two' },
    };
    FakeEventSource.instances[0].emit('live', { type: 'live', seq: 5, lane: 0, kind: 'compare', compare, emittedAt: 'x' });
    expect(onLive).toHaveBeenCalledTimes(1);
  });

  const notice = {
    type: 'notice', id: 'n1', kind: 'output_limit_reached', severity: 'warning', count: 1,
    facts: { step: 'write', lastRef: 'r1' }, emittedAt: 'x',
  };

  it('forwards a valid notice and drops an unknown kind, severity or shape quietly', () => {
    const handlers = { onNotice: vi.fn() };
    subscribeToJobEvents('job-1', 'https://api.example', vi.fn(), undefined, undefined, handlers);
    const source = FakeEventSource.instances[0];
    source.emit('notice', notice);
    source.emit('notice', { ...notice, kind: 'from_the_future' });
    source.emit('notice', { ...notice, severity: 'fatal' });
    source.emit('notice', { ...notice, facts: null });
    source.emit('notice', { ...notice, count: 'many' });
    expect(handlers.onNotice).toHaveBeenCalledTimes(1);
    expect(handlers.onNotice).toHaveBeenCalledWith(notice);
  });
});

describe('model_progress live frames', () => {
  const base = { type: 'live', seq: 3, lane: -1, kind: 'model_progress', prompt: 'p', stage: 's', emittedAt: 'x' };
  it('accepts one with elapsed time and tokens, or with no token count (a plain call)', () => {
    expect(isValidLiveFrame({ ...base, elapsedS: 12.5, tokens: 100 })).toBe(true);
    expect(isValidLiveFrame({ ...base, elapsedS: 12.5, tokens: null })).toBe(true);
  });
  it('rejects one without a usable elapsed time or with a non-numeric token count', () => {
    expect(isValidLiveFrame({ ...base, elapsedS: 'soon', tokens: 1 })).toBe(false);
    expect(isValidLiveFrame({ ...base, elapsedS: 3, tokens: 'many' })).toBe(false);
  });
});

// BE-016: the page, not the browser, decides when a dropped stream comes back, and a hidden tab holds no stream.
describe('subscribeToJobEvents connection lifecycle', () => {
  let visibility: DocumentVisibilityState = 'visible';
  let subscriptions: (() => void)[] = [];
  // Every subscription is ended after its test, so no listener from one test answers another test's visibility change.
  const subscribe = (...args: Parameters<typeof subscribeToJobEvents>): (() => void) => {
    const unsubscribe = subscribeToJobEvents(...args);
    subscriptions.push(unsubscribe);
    return unsubscribe;
  };

  function setVisibility(next: DocumentVisibilityState): void {
    visibility = next;
    document.dispatchEvent(new Event('visibilitychange'));
  }

  function openSources(): FakeEventSource[] {
    return FakeEventSource.instances.filter((source) => !source.closed);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1); // the longest wait of each step, so the timings below are exact
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    for (const unsubscribe of subscriptions) unsubscribe();
    subscriptions = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('closes a dropped stream at once instead of leaving the browser to retry it', () => {
    subscribe('job-1', '/api', vi.fn());
    FakeEventSource.instances[0].emit('error', {});
    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(openSources()).toHaveLength(0);
  });

  it('waits longer after each failure (1 s, 2 s, 4 s ... at most 30 s) and keeps one stream at a time', async () => {
    subscribe('job-1', '/api', vi.fn());
    const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (const [index, wait] of waits.entries()) {
      FakeEventSource.instances[index].emit('error', {});
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(FakeEventSource.instances).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeEventSource.instances).toHaveLength(index + 2);
      expect(openSources()).toHaveLength(1);
    }
  });

  it('starts again from 1 s once an event arrives on the new stream', async () => {
    subscribe('job-1', '/api', vi.fn());
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(1_000);
    FakeEventSource.instances[1].emit('error', {});
    await vi.advanceTimersByTimeAsync(2_000);
    FakeEventSource.instances[2].emit('stage', { stage: 'parse' });
    FakeEventSource.instances[2].emit('error', {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeEventSource.instances).toHaveLength(4);
  });

  it('checks the job before reopening and reopens only while it still runs', async () => {
    const reconcile = vi.fn().mockResolvedValue('live');
    subscribe('job-1', '/api', vi.fn(), undefined, undefined, undefined, undefined, { reconcile });
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(openSources()).toHaveLength(1);
  });

  it('stays closed when the check finds the job finished', async () => {
    const reconcile = vi.fn().mockResolvedValue('final');
    subscribe('job-1', '/api', vi.fn(), undefined, undefined, undefined, undefined, { reconcile });
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])('stops for good when the check is refused with %s (a 401 is sent to login by httpClient)', async (status) => {
    const reconcile = vi.fn().mockRejectedValue({ response: { status } });
    subscribe('job-1', '/api', vi.fn(), undefined, undefined, undefined, undefined, { reconcile });
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('keeps waiting, without opening a stream, while the check cannot reach the server', async () => {
    const onError = vi.fn();
    const reconcile = vi.fn().mockRejectedValueOnce(new Error('Network error')).mockResolvedValue('live');
    subscribe('job-1', '/api', vi.fn(), undefined, onError, undefined, undefined, { reconcile });
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(openSources()).toHaveLength(1);
  });

  it('closes the stream when the tab stays hidden, and checks then reopens when shown', async () => {
    const reconcile = vi.fn().mockResolvedValue('live');
    subscribe('job-1', '/api', vi.fn(), undefined, undefined, undefined, undefined, { reconcile });
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(15_000 - 1);
    expect(openSources()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(openSources()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(openSources()).toHaveLength(1);
  });

  it('keeps the stream through a short switch away from the tab', async () => {
    subscribe('job-1', '/api', vi.fn());
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(5_000);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(openSources()).toHaveLength(1);
  });

  it('does not reconnect while hidden after a drop, only once shown again', async () => {
    subscribe('job-1', '/api', vi.fn());
    setVisibility('hidden');
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(openSources()).toHaveLength(1);
  });

  it('opens nothing for a page loaded in a hidden tab until it is shown', async () => {
    visibility = 'hidden';
    subscribe('job-1', '/api', vi.fn());
    expect(FakeEventSource.instances).toHaveLength(0);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(openSources()).toHaveLength(1);
  });

  it('a check still running when the page unsubscribes opens nothing', async () => {
    let resolve: (state: 'live') => void = () => undefined;
    const reconcile = vi.fn(() => new Promise<'live'>((r) => (resolve = r)));
    const unsubscribe = subscribe('job-1', '/api', vi.fn(), undefined, undefined, undefined, undefined, { reconcile });
    FakeEventSource.instances[0].emit('error', {});
    await vi.advanceTimersByTimeAsync(1_000);
    unsubscribe();
    resolve('live');
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('unsubscribing stops listening for tab visibility', async () => {
    const unsubscribe = subscribe('job-1', '/api', vi.fn());
    unsubscribe();
    setVisibility('hidden');
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('a final stage closes the stream and nothing reconnects afterwards', async () => {
    subscribe('job-1', '/api', vi.fn());
    FakeEventSource.instances[0].emit('stage', { stage: 'succeeded' });
    FakeEventSource.instances[0].emit('error', {});
    setVisibility('hidden');
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
