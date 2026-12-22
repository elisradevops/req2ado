import { describe, it, expect, vi, beforeEach } from 'vitest';
import { previewStructure } from './jobs';

vi.mock('./config', () => ({ loadRuntimeConfig: async () => ({ apiBaseUrl: '/api' }) }));

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

const file = new File(['x'], 'x.docx');
const reading = { readingSessionId: 's-1', expiresAt: 9, model: 'm1', contract: { sections: [], requirements: [] } };

// Owner finding 2026-12-13: a long reading showed only a spinner, then failed at 5 minutes. Streamed, the page sees each part read.
describe('previewStructure', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('reports the parts read, even with a line split across chunks, and resolves to the reading', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(streamOf('{"type":"progress","done":0,"total":4}\n{"type":"prog', 'ress","done":2,"total":5}\n', `${JSON.stringify({ type: 'result', ...reading })}\n`), { status: 200 }),
    );
    const progress = vi.fn();
    expect(await previewStructure(file, 'm1', undefined, progress)).toEqual(reading);
    expect(progress.mock.calls).toEqual([[{ done: 0, total: 4 }], [{ done: 2, total: 5 }]]);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/api/jobs/preview/structure/stream');
    expect(((init as RequestInit).body as FormData).get('model')).toBe('m1');
  });

  it('rejects with the server code and words, shaped as the page reads any refused request', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(streamOf('{"type":"error","status":422,"code":"structure_read_failed","message":"Part of the file could not be used. Nothing was kept."}\n'), { status: 200 }),
    );
    await expect(previewStructure(file, 'm1')).rejects.toMatchObject({
      response: { status: 422, data: { code: 'structure_read_failed', message: 'Part of the file could not be used. Nothing was kept.' } },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ code: 'model_not_offered', message: 'no' }), { status: 403 }));
    await expect(previewStructure(file, 'm1')).rejects.toMatchObject({ response: { status: 403, data: { code: 'model_not_offered' } } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(streamOf('{"type":"progress","done":1,"total":3}\n'), { status: 200 }));
    await expect(previewStructure(file, 'm1')).rejects.toMatchObject({ response: { status: 502, data: { message: 'The reading ended without an answer.' } } });
  });
});

// BE-016: however the reading ends, the response is let go, so its connection is not held until the server closes it.
describe('previewStructure releases the response', () => {
  function openStream(chunk: string, cancel: () => void): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel,
    });
  }

  it('after the answer, even when the server has not closed the stream', async () => {
    const cancel = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(openStream(`${JSON.stringify({ type: 'result', ...reading })}\n`, cancel), { status: 200 }));
    await previewStructure(file, undefined);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });

  it('after a line that is not JSON', async () => {
    const cancel = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(openStream('not json\n', cancel), { status: 200 }));
    await expect(previewStructure(file, undefined)).rejects.toThrow();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });
});
