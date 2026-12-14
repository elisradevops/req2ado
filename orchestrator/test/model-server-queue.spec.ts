import { ModelServerQueue, priorityOf, queueFor } from '../src/modules/llm/model-server-queue';

// Owner finding 2026-12-13: on a local model server that answers one request at a time, the structure reading, the document study, the AI
// summary and health checks all sent calls at once; they waited inside the server while their time limits ran, and a check for another
// model swapped the reading's model out of memory. The orchestrator now sends a server only as many calls as it can run, most urgent first.
describe('ModelServerQueue', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('with no limit, every call goes at once (production unchanged)', async () => {
    const queue = new ModelServerQueue(0);
    const releases = await Promise.all([queue.acquire(2), queue.acquire(2), queue.acquire(0)]);
    expect(queue.busy()).toBe(3);
    releases.forEach((release) => release());
    expect(queue.busy()).toBe(0);
  });

  it('with one slot, the waiting call that matters most goes next, then the rest in the order they came', async () => {
    const queue = new ModelServerQueue(1);
    const order: string[] = [];
    const first = await queue.acquire(2);
    const later = ['summary', 'study', 'reading', 'job'].map((name, i) =>
      queue.acquire([2, 1, 0, 2][i]).then((release) => {
        order.push(name);
        release();
      }),
    );
    await tick();
    expect(queue.busy()).toBe(5); // one running, four waiting
    first();
    await Promise.all(later);
    expect(order).toEqual(['reading', 'study', 'summary', 'job']);
  });

  it('a waiting call whose caller left gives its place up and never runs', async () => {
    const queue = new ModelServerQueue(1);
    const first = await queue.acquire(2);
    const controller = new AbortController();
    const waiting = queue.acquire(0, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(queue.busy()).toBe(1);
    first();
    expect(queue.busy()).toBe(0);
  });

  it('releasing twice frees one slot only', async () => {
    const queue = new ModelServerQueue(1);
    const release = await queue.acquire(1);
    release();
    release();
    const again = await queue.acquire(1);
    expect(queue.busy()).toBe(1);
    again();
  });

  it('ranks a structure part above a study window above any other call', () => {
    expect([priorityOf({ budgetKind: 'structure' }), priorityOf({ budgetKind: 'study' }), priorityOf({}), priorityOf(undefined)]).toEqual([0, 1, 2, 2]);
  });

  it('is one queue per model server, shared by every user\'s client', () => {
    expect(queueFor('http://server-a', 1)).toBe(queueFor('http://server-a', 1));
    expect(queueFor('http://server-a', 1)).not.toBe(queueFor('http://server-b', 1));
  });
});
