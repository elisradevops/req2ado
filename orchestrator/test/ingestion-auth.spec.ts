import { readFileSync } from 'fs';
import { join } from 'path';
import { IngestionHttpClient } from '../src/modules/pipeline/ingestion-http.client';

describe('calls to ingestion', () => {
  const before = process.env.LLM_PROXY_BEARER;
  afterEach(() => {
    process.env.LLM_PROXY_BEARER = before;
    jest.restoreAllMocks();
  });

  it('carry the shared bearer', async () => {
    process.env.LLM_PROXY_BEARER = 'shared-secret';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    await new IngestionHttpClient('http://ingestion:8000').purgeUserKb('u').catch(() => undefined);
    expect((fetchSpy.mock.calls[0][1]!.headers as Record<string, string>).Authorization).toBe('Bearer shared-secret');
  });

  it('all go through the one function that adds it', () => {
    const source = readFileSync(join(__dirname, '../src/modules/pipeline/ingestion-http.client.ts'), 'utf8');
    // The only direct fetch left is inside that function.
    expect(source.match(/\bawait fetch\(/g) ?? []).toHaveLength(0);
  });
});
