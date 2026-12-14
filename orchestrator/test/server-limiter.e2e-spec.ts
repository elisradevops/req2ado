import { createHash, randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { callState, IDLE_BEFORE_PROBE_MS, LIMIT_STORE_REDIS_OPTIONS, ServerLimiter } from '../src/modules/llm/server-limiter';

// Against the real Redis the CI Node job runs (and the local stack exposes). Two limiters for one server stand for the API and the pipeline
// worker: they share one set of slots, one queue in priority order and what was learned (owner, 2026-12-13: one queue across processes).
describe('the model server limit, shared through Redis', () => {
  const url = 'redis://localhost:6379';
  const stores: Redis[] = [];
  const store = () => {
    const s = new Redis(url, LIMIT_STORE_REDIS_OPTIONS);
    stores.push(s);
    return s;
  };
  const roots: string[] = [];
  afterAll(async () => {
    // Only this file's servers (random names): never the keys of a stack sharing this Redis.
    const cleaner = new Redis(url);
    for (const root of roots) {
      const label = createHash('sha256').update(root).digest('hex').slice(0, 12);
      await cleaner.del(...['slots', 'waiting', 'waiting-alive', 'learned'].map((k) => `llm-server:${label}:${k}`));
    }
    cleaner.disconnect();
    for (const each of stores) each.disconnect();
  });
  const server = () => {
    const root = `http://model-server-${randomUUID()}`;
    roots.push(root);
    return root;
  };
  const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
  const usage = { promptTokens: 1000, completionTokens: 200 };

  it('two processes share one slot when the limit is one: the second call waits for the first', async () => {
    const root = server();
    const api = new ServerLimiter(root, 0, store(), { pollMs: 10 });
    const worker = new ServerLimiter(root, 0, store(), { pollMs: 10 });
    const first = await api.acquire(2);
    let secondGranted = false;
    const second = worker.acquire(2).then((slot) => {
      secondGranted = true;
      return slot;
    });
    await tick(80);
    expect(secondGranted).toBe(false);
    first.release();
    (await second).release();
    expect(secondGranted).toBe(true);
  });

  it('the most urgent waiting call goes first, whichever process it comes from', async () => {
    const root = server();
    const api = new ServerLimiter(root, 0, store(), { pollMs: 10 });
    const worker = new ServerLimiter(root, 0, store(), { pollMs: 10 });
    const held = await api.acquire(2);
    const order: string[] = [];
    const summary = worker.acquire(2).then((s) => (order.push('summary'), s));
    await tick();
    const part = api.acquire(0).then((s) => (order.push('part'), s));
    await tick();
    held.release();
    (await part).release();
    (await summary).release();
    expect(order).toEqual(['part', 'summary']);
  });

  it('a caller that leaves while waiting gives its place up', async () => {
    const root = server();
    const api = new ServerLimiter(root, 0, store(), { pollMs: 10 });
    const held = await api.acquire(2);
    const leaving = new AbortController();
    const gone = api.acquire(0, leaving.signal);
    await tick();
    leaving.abort(new Error('left'));
    await expect(gone).rejects.toThrow('left');
    let nextGranted = false;
    const next = api.acquire(2).then((s) => ((nextGranted = true), s));
    held.release();
    (await next).release();
    expect(nextGranted).toBe(true);
  });

  it('a slot whose process stopped renewing it comes back', async () => {
    const root = server();
    let now = Date.now();
    const dead = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    await dead.acquire(2); // never released: the process died
    now += 61_000;
    const alive = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    (await alive.acquire(2)).release();
  });

  it('what one process learns, the other uses: full-speed solo calls with others waiting open a second slot for both', async () => {
    const root = server();
    let now = 1_000_000_000;
    const api = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    const worker = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    // The first call teaches the model's solo speed; the next two, run at that speed while another call waited, earn the try at two.
    for (const limiter of [api, worker, api]) {
      const slot = await limiter.acquire(2);
      const waiting = (limiter === api ? worker : api).acquire(2); // another call waits meanwhile
      await tick();
      now += 5_000; // under the 10 s a waiting call stays registered between its polls
      slot.release({ model: 'm', usage });
      await limiter.settled();
      (await waiting).release();
      await (limiter === api ? worker : api).settled();
    }
    const fresh = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    const a = await fresh.acquire(2);
    const b = await fresh.acquire(2); // granted at once: the limit is two now
    a.release();
    b.release();
    expect(fresh.limit).toBe(2);
  });

  it('counts the work on the server for a health check, and a call that ended under a minute ago', async () => {
    const root = server();
    let now = 2_000_000_000;
    const api = new ServerLimiter(root, 0, store(), { pollMs: 10, now: () => now });
    const slot = await api.acquire(2);
    expect(await api.busy()).toBeGreaterThanOrEqual(1);
    slot.release({ model: 'm', usage });
    await api.settled();
    expect(await api.busy()).toBe(1);
    now += IDLE_BEFORE_PROBE_MS;
    expect(await api.busy()).toBe(0);
  });

  it('keeps working on its own calls when Redis cannot be reached', async () => {
    const unreachable = new Redis('redis://127.0.0.1:1', { ...LIMIT_STORE_REDIS_OPTIONS, retryStrategy: () => null });
    unreachable.on('error', () => undefined);
    stores.push(unreachable);
    const api = new ServerLimiter(server(), 0, unreachable, { pollMs: 10 });
    const first = await api.acquire(2);
    let secondGranted = false;
    const second = api.acquire(2).then((s) => ((secondGranted = true), s));
    await tick(50);
    expect(secondGranted).toBe(false); // still one at a time, counted in this process
    first.release();
    (await second).release();
  });
});

describe('the model server limit, without Redis', () => {
  it('learns in the process: a held-up call brings a second slot back to one', async () => {
    let now = 0;
    const api = new ServerLimiter('http://local-only', 0, undefined, { now: () => now });
    const usage = { promptTokens: 1000, completionTokens: 200 };
    for (let i = 0; i < 3; i++) {
      const slot = await api.acquire(2);
      const waiting = api.acquire(2);
      now += 20_000;
      slot.release({ model: 'm', usage });
      await api.settled();
      (await waiting).release();
      await api.settled();
    }
    expect(api.limit).toBe(2);
    const a = await api.acquire(2);
    const b = await api.acquire(2);
    now += 20_000;
    a.release({ model: 'm', usage });
    now += 20_000;
    b.release({ model: 'm', usage }); // ran 40 s for 20 s of work alongside another: held up
    await api.settled();
    expect(api.limit).toBe(1);
  });

  it('a call the caller stopped teaches nothing', async () => {
    let now = 0;
    const api = new ServerLimiter('http://local-only-2', 0, undefined, { now: () => now });
    const slot = await api.acquire(2);
    now += 500_000;
    slot.release({ model: 'm', usage: { completionTokens: 10 }, cancelled: true });
    await api.settled();
    expect(api.limit).toBe(1);
  });
});

describe('where a call stands, by its caller\'s id', () => {
  // Owner finding 2026-12-14: the study spent its budget waiting behind a structure part. It asks whether its call was sent yet.
  it('says waiting while the call waits for a slot, then sent with how long it waited and the limit, then done', async () => {
    const api = new ServerLimiter('http://call-state-server', 0);
    const held = await api.acquire(0, undefined, 'part-call-0001');
    const waiting = api.acquire(1, undefined, 'study-call-0001');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(callState('study-call-0001')).toMatchObject({ state: 'waiting' });
    expect(callState('study-call-0001')!.waitedMs).toBeGreaterThanOrEqual(30);
    held.release();
    const slot = await waiting;
    expect(callState('study-call-0001')).toMatchObject({ state: 'sent', serverLimit: 1 });
    expect(callState('study-call-0001')!.waitedMs).toBeGreaterThanOrEqual(30);
    slot.release();
    expect(callState('study-call-0001')).toMatchObject({ state: 'done' });
    expect(callState('never-seen-0001')).toBeUndefined();
  });
});
