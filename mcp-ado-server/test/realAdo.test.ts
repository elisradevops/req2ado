import { describe, it, expect, vi } from 'vitest';
import axios from 'axios';
import { readFileSync } from 'fs';
import { resolveApiVersion, RealAdoBackend, resetApiVersionCache } from '../src/backends/realAdo';
import { beforeEach } from 'vitest';
import type { AdoCredential } from '../src/auth/patAuth';
import type { AdoMcpConfig } from '../src/config/env';

vi.mock('fs', () => ({ readFileSync: vi.fn() }));

beforeEach(() => resetApiVersionCache());

const credential: AdoCredential = { orgUrl: 'https://tfs.internal/tfs/Collection', pat: 'fake-pat' };

const testConfig: AdoMcpConfig = {
  adoProject: 'MyProject',
  apiVersionLadder: ['7.1'],
  batchSize: 200,
  concurrency: 8,
  mcpBearer: 'test-bearer',
  port: 0,
  backend: 'real',
  mockDbPath: '',
};

describe('resolveApiVersion', () => {
  it('returns the first ladder entry that responds 200', async () => {
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });

    const result = await resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient);

    expect(result).toBe('7.1');
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getSpy.mock.calls[0][0]).toContain('api-version=7.1');
  });

  it('falls back to the second ladder entry when the first returns 400 (version mismatch)', async () => {
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockRejectedValueOnce({ response: { status: 400 } })
      .mockResolvedValueOnce({ status: 200, data: {} });

    const result = await resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient);

    expect(result).toBe('5.1');
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to "none" (omits the query param) when both versions 400', async () => {
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockRejectedValueOnce({ response: { status: 400 } })
      .mockRejectedValueOnce({ response: { status: 400 } })
      .mockResolvedValueOnce({ status: 200, data: {} });

    const result = await resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient);

    expect(result).toBe('none');
    expect(getSpy.mock.calls[2][0]).not.toContain('api-version');
  });

  it('throws if every ladder entry returns 400', async () => {
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockRejectedValue({ response: { status: 400 } });

    await expect(resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient)).rejects.toThrow(
      /no api-version/i,
    );
  });

  it('fails immediately on a non-400 status (e.g. 401 bad PAT) without exhausting the ladder', async () => {
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get').mockRejectedValue({ response: { status: 401 } });

    await expect(resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient)).rejects.toThrow(
      /401/,
    );
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it('probes the collection-level wit/fields endpoint, not org-level connectionData', async () => {
    // Regression: found live against a real ADO org that connectionData
    // rejects api-version 7.1/7.0/5.1 with 400 (resolving to "none"), while
    // the actual wit/workitems create endpoint accepts 7.1 directly and,
    // unlike connectionData, hard-requires an explicit api-version --
    // "none" 400'd there with "No api-version was supplied". Probing the
    // same _apis/wit/* family we actually write to avoids that mismatch.
    // Collection-level (no project prefix) is used so the probe works when
    // no default project is configured (e.g. during discoverProjects).
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });

    await resolveApiVersion(credential.orgUrl, ['7.1'], credential, httpClient);

    const url = getSpy.mock.calls[0][0] as string;
    expect(url).toContain('/_apis/wit/fields');
    expect(url).not.toContain('connectionData');
    expect(url).not.toContain(`/${testConfig.adoProject}/`);
  });

  it('sends the PAT as a Basic auth header on every probe', async () => {
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });

    await resolveApiVersion(credential.orgUrl, ['7.1'], credential, httpClient);

    const expectedHeader = `Basic ${Buffer.from(':fake-pat').toString('base64')}`;
    expect(getSpy.mock.calls[0][1]?.headers?.Authorization).toBe(expectedHeader);
  });

  it('retries the same ladder candidate on a 503 before resolving it (does not fall through to the next rung)', async () => {
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockResolvedValueOnce({ status: 200, data: {} });

    const result = await resolveApiVersion(credential.orgUrl, ['7.1', '5.1', 'none'], credential, httpClient);

    expect(result).toBe('7.1');
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(getSpy.mock.calls[0][0]).toContain('api-version=7.1');
    expect(getSpy.mock.calls[1][0]).toContain('api-version=7.1');
  });

  it("RealAdoBackend's api-version probe uses the collection-level wit/fields URL regardless of which project is requested", async () => {
    // Regression guard for the collection-level probe design: the probe must
    // NOT include any project segment so it works even when no default project
    // is configured (e.g. during discoverProjects or a ping call). Asserts on
    // the FIRST get call (the probe) specifically, not the second (the real
    // endpoint) -- the real endpoint URL carries the project, but the probe
    // must always be collection-scoped.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { name: 'OtherProject', children: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.readAreaPaths(5, 'OtherProject');

    const probeUrl = getSpy.mock.calls[0][0] as string;
    expect(probeUrl).toContain('/_apis/wit/fields');
    expect(probeUrl).not.toContain('/OtherProject/');
    expect(probeUrl).not.toContain('/MyProject/');
  });
});

describe('RealAdoBackend.resolveProject (fail-loud on a missing project)', () => {
  it('throws a clear error rather than silently building a URL with "undefined" when neither a per-request project nor config.adoProject is set', async () => {
    const noDefaultConfig: AdoMcpConfig = { ...testConfig, adoProject: undefined };
    const backend = new RealAdoBackend(noDefaultConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get');
    const postSpy = vi.spyOn(httpClient, 'post');
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await expect(backend.createWorkItem({ type: 'Requirement', fields: {} })).rejects.toThrow(
      /No ADO project resolved/,
    );
    // Confirms this fails BEFORE any real HTTP call, not on a malformed response.
    expect(getSpy).not.toHaveBeenCalled();
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('still falls back to config.adoProject when no per-request project is given and a default IS configured', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { id: 1, fields: {} } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.createWorkItem({ type: 'Requirement', fields: {} });

    expect(postSpy.mock.calls[0][0]).toContain(`/${testConfig.adoProject}/_apis/wit/workitems/$Requirement`);
  });
});

describe('RealAdoBackend.createWorkItem', () => {
  it('POSTs a JSON-Patch body to the correct work-item-type endpoint', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} }); // api-version probe
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({
      status: 200,
      data: { id: 42, fields: { 'System.Title': 'Test req' } },
    });
    // @ts-expect-error -- injecting the spied client for the test
    backend.httpClient = httpClient;

    const result = await backend.createWorkItem({ type: 'Requirement', fields: { 'System.Title': 'Test req' } });

    expect(result.id).toBe(42);
    expect(result.type).toBe('Requirement');
    expect(postSpy.mock.calls[0][0]).toContain('/wit/workitems/$Requirement');
    expect(postSpy.mock.calls[0][1]).toEqual([{ op: 'add', path: '/fields/System.Title', value: 'Test req' }]);
    expect(postSpy.mock.calls[0][2]?.headers?.['Content-Type']).toBe('application/json-patch+json');
  });

  it('passes System.History through as a JSON-Patch field on create', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { id: 7, fields: {} } });
    // @ts-expect-error -- injecting the spied client for the test
    backend.httpClient = httpClient;

    await backend.createWorkItem({ type: 'Requirement', fields: { 'System.Title': 'T', 'System.History': '<p>d</p>' } });

    expect(postSpy.mock.calls[0][1]).toContainEqual({ op: 'add', path: '/fields/System.History', value: '<p>d</p>' });
  });

  it('sets parentId to null on a newly created item with no parent field', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { id: 1, fields: {} } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.createWorkItem({ type: 'Epic', fields: {} });
    expect(result.parentId).toBeNull();
  });

  it('targets the per-request project, not config.adoProject, when one is passed', async () => {
    // Discriminating test: config.adoProject ('MyProject') and the passed
    // project ('OtherProject') are deliberately DIFFERENT values here -- a
    // test asserting against config.adoProject with no override supplied
    // would pass even if this parameter were silently ignored. This is the
    // real bug the project param exists to fix: a job whose area path
    // belongs to a different project than the server's configured default
    // must have its work item created into ITS OWN project, not the
    // server-wide default.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} }); // api-version probe
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { id: 7, fields: {} } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.createWorkItem({ type: 'Requirement', fields: {} }, 'OtherProject');

    expect(postSpy.mock.calls[0][0]).toContain('/OtherProject/_apis/wit/workitems/$Requirement');
    expect(postSpy.mock.calls[0][0]).not.toContain('/MyProject/');
  });
});

describe('RealAdoBackend.getWorkItem', () => {
  it('GETs the work item by id and maps the response', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: {
          id: 42,
          fields: { 'System.WorkItemType': 'Requirement', 'System.Title': 'Test req' },
          relations: [],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.getWorkItem(42);
    expect(result).not.toBeNull();
    expect(result?.id).toBe(42);
    expect(result?.type).toBe('Requirement');
  });

  it('returns null on a 404', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockRejectedValueOnce({ response: { status: 404 } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.getWorkItem(9999);
    expect(result).toBeNull();
  });

  it('extracts parentId from a Hierarchy-Reverse relation when present', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          id: 42,
          fields: { 'System.WorkItemType': 'Requirement' },
          relations: [
            {
              rel: 'System.LinkTypes.Hierarchy-Reverse',
              url: 'https://tfs.internal/tfs/Collection/_apis/wit/workItems/7',
            },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.getWorkItem(42);
    expect(result?.parentId).toBe(7);
  });
});

describe('RealAdoBackend.getWorkItemsBatch', () => {
  it('returns an empty array without making any HTTP call for an empty id list', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi.spyOn(httpClient, 'get');
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    expect(await backend.getWorkItemsBatch([])).toEqual([]);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('chunks ids at config.batchSize and issues one comma-joined GET per chunk', async () => {
    const smallBatchConfig: AdoMcpConfig = { ...testConfig, batchSize: 2, concurrency: 8 };
    const backend = new RealAdoBackend(smallBatchConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: { value: [{ id: 1, fields: { 'System.WorkItemType': 'Requirement' } }, { id: 2, fields: { 'System.WorkItemType': 'Requirement' } }] },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: { value: [{ id: 3, fields: { 'System.WorkItemType': 'Requirement' } }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const results = await backend.getWorkItemsBatch([1, 2, 3]);

    expect(results.map((r) => r.id)).toEqual([1, 2, 3]);
    // 1 api-version probe + 2 chunk GETs (batchSize=2 over 3 ids -> [1,2], [3])
    expect(getSpy).toHaveBeenCalledTimes(3);
    expect(getSpy.mock.calls[1][0]).toContain('ids=1,2');
    expect(getSpy.mock.calls[2][0]).toContain('ids=3');
  });

  it('dispatches chunk requests with bounded concurrency, not all at once', async () => {
    // batchSize=1 -> 4 chunks of 1 id each; concurrency=2 -> at most 2
    // in-flight GETs (beyond the initial api-version probe) at any moment.
    const boundedConfig: AdoMcpConfig = { ...testConfig, batchSize: 1, concurrency: 2 };
    const backend = new RealAdoBackend(boundedConfig, credential);
    const httpClient = axios.create();
    let inFlight = 0;
    let maxInFlight = 0;
    const getSpy = vi.spyOn(httpClient, 'get').mockImplementation(async (url: string) => {
      if (url.includes('ids=')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        const id = Number(url.match(/ids=(\d+)/)?.[1]);
        return { status: 200, data: { value: [{ id, fields: { 'System.WorkItemType': 'Requirement' } }] } };
      }
      return { status: 200, data: {} }; // api-version probe
    });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const results = await backend.getWorkItemsBatch([1, 2, 3, 4]);

    expect(results.map((r) => r.id).sort()).toEqual([1, 2, 3, 4]);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(getSpy).toHaveBeenCalledTimes(5); // 1 probe + 4 single-id chunk GETs
  });

  it('requests errorPolicy=Omit -- ADO\'s default for this endpoint FAILS the whole request if any id is missing, not omits it', async () => {
    // Real gap this closes: a deleted/nonexistent id anywhere in the batch
    // would otherwise 400 (TF401232) the ENTIRE chunk with no ADO default
    // omission -- the exact detection signal stale-match verification
    // (DryRunService.verifyExistingAdoIdsStillExist) depends on.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: { value: [{ id: 1, fields: { 'System.WorkItemType': 'Requirement' } }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.getWorkItemsBatch([1, 999999]);

    expect(getSpy.mock.calls[1][0]).toContain('errorPolicy=Omit');
  });

  it('a real deleted id is simply absent from the result, not an error, when errorPolicy=Omit is honored', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        // ADO's real response when errorPolicy=Omit and one id (999999) doesn't exist.
        status: 200,
        data: { value: [{ id: 1, fields: { 'System.WorkItemType': 'Requirement' } }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const results = await backend.getWorkItemsBatch([1, 999999]);

    expect(results.map((r) => r.id)).toEqual([1]);
  });

  it('tolerates a null placeholder for a dead id instead of true omission -- confirmed live crash', async () => {
    // Real gap this closes: errorPolicy=Omit does not always drop a
    // dead/deleted id from the response array -- ADO can instead return a
    // `null` entry in its place. Confirmed live: this crashed the whole
    // batch with "Cannot read properties of null (reading 'id')",
    // silently defeating DryRunService.verifyExistingAdoIdsStillExist's
    // stale-match check for every id in the batch, not just the dead one
    // -- a deleted-in-ADO dedup match then stayed in a job's diff
    // unverified and un-downgraded.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: { value: [{ id: 1, fields: { 'System.WorkItemType': 'Requirement' } }, null] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const results = await backend.getWorkItemsBatch([1, 532]);

    expect(results.map((r) => r.id)).toEqual([1]);
  });

  it('reads across the real 200-ID ADO batch boundary without dropping items', async () => {
    const prodBatchConfig: AdoMcpConfig = { ...testConfig, batchSize: 200, concurrency: 8 };
    const backend = new RealAdoBackend(prodBatchConfig, credential);
    const httpClient = axios.create();
    const ids = Array.from({ length: 250 }, (_, i) => i + 1);
    const getSpy = vi.spyOn(httpClient, 'get').mockImplementation(async (url: string) => {
      if (url.includes('/_apis/wit/fields')) return { status: 200, data: {} };
      const match = url.match(/ids=([^&]+)/);
      const chunkIds = (match?.[1] ?? '').split(',').map(Number);
      return {
        status: 200,
        data: { value: chunkIds.map((id) => ({ id, fields: { 'System.WorkItemType': 'Requirement', 'System.Title': `T-${id}` } })) },
      };
    });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const results = await backend.getWorkItemsBatch(ids);

    expect(results).toHaveLength(250);
    expect(results[0].id).toBe(1);
    expect(results[249].id).toBe(250);
    expect(getSpy).toHaveBeenCalledTimes(3); // 1 probe + [1..200] + [201..250]
  });
});

describe('RealAdoBackend.linkParentChild', () => {
  it('PATCHes a Hierarchy-Reverse relation add op onto the child work item', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const patchSpy = vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.linkParentChild(42, 7);

    expect(patchSpy.mock.calls[0][0]).toContain('/wit/workitems/42');
    expect(patchSpy.mock.calls[0][1]).toEqual([
      {
        op: 'add',
        path: '/relations/-',
        value: {
          rel: 'System.LinkTypes.Hierarchy-Reverse',
          url: expect.stringContaining('/workItems/7'),
        },
      },
    ]);
  });

  it('retries on a 429 before succeeding', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const patchSpy = vi
      .spyOn(httpClient, 'patch')
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.linkParentChild(42, 7);
    expect(patchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('RealAdoBackend.queryIds', () => {
  it('runs a WIQL query built from the field-match map and returns matching ids', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} }); // api-version probe
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({
      status: 200,
      data: { workItems: [{ id: 1 }, { id: 2 }] },
    });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.queryIds({ 'Custom.SourceHash': 'abc123' });

    expect(result).toEqual([1, 2]);
    expect(postSpy.mock.calls[0][0]).toContain('/wit/wiql');
    expect(postSpy.mock.calls[0][1].query).toContain("[Custom.SourceHash] = 'abc123'");
  });

  it('combines multiple field-match entries with AND, using UNDER for System.AreaPath and = for every other field', async () => {
    // Regression: System.AreaPath previously used exact-match (=), which
    // misses nested area-path sub-nodes -- a normal ADO hierarchy shape.
    // UNDER matches the node itself plus its entire subtree. Every other
    // field keeps exact-match semantics, unaffected by this fix.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.queryIds({ 'Custom.SourceHash': 'abc123', 'System.AreaPath': 'Project\\Area1' });

    const query = postSpy.mock.calls[0][1].query;
    expect(query).toContain("[Custom.SourceHash] = 'abc123'");
    expect(query).toContain("[System.AreaPath] UNDER 'Project\\Area1'");
    expect(query).not.toContain("[System.AreaPath] = ");
    expect(query).toContain(' AND ');
  });

  it('searchWorkItems scopes to the project, the types and the area path, matches each title word, newest first, capped (2026-12-15)', async () => {
    // Owner finding 2026-12-15: a collection-wide title search capped at 25 BEFORE filtering dropped the right Epic in production.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [{ id: 9 }, { id: 4 }] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const ids = await backend.searchWorkItems({
      project: "Proj's",
      titleWords: ['Mechanical', "Radar's"],
      types: ['Epic', 'Capability'],
      areaPath: 'Proj\\Area',
      top: 25,
    });

    expect(ids).toEqual([9, 4]);
    const [url, body] = postSpy.mock.calls[0];
    expect(url).toContain('$top=25');
    const query = body.query;
    expect(query).toContain("[System.TeamProject] = 'Proj''s'");
    expect(query).toContain("[System.WorkItemType] IN ('Epic', 'Capability')");
    expect(query).toContain("[System.AreaPath] UNDER 'Proj\\Area'");
    expect(query).toContain("[System.Title] CONTAINS 'Mechanical'");
    expect(query).toContain("[System.Title] CONTAINS 'Radar''s'");
    expect(query).toContain('ORDER BY [System.ChangedDate] DESC');
  });

  it('searchWorkItems with titleEquals asks for the exact title, and leaves out the filters it was not given', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.searchWorkItems({ project: 'Proj', titleEquals: 'Power', top: 5 });

    const query = postSpy.mock.calls[0][1].query;
    expect(query).toContain("[System.Title] = 'Power'");
    expect(query).not.toContain('WorkItemType');
    expect(query).not.toContain('AreaPath');
  });

  it('a key ending in "~" asks for the words anywhere in the field (CONTAINS), escaped like every value (2026-12-14)', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.queryIds({ 'System.Title~': "Radar's Subsystem" });

    const query = postSpy.mock.calls[0][1].query;
    expect(query).toContain("[System.Title] CONTAINS 'Radar''s Subsystem'");
    expect(query).not.toContain('System.Title~');
  });

  it('asks again with CONTAINS WORDS when the server refuses CONTAINS for the field (a PlainText field), and only then', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const refusal = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { message: "TF51005: The operator 'Contains' is not supported for the field type PlainText." } },
    });
    const postSpy = vi.spyOn(httpClient, 'post').mockRejectedValueOnce(refusal).mockResolvedValueOnce({ status: 200, data: { workItems: [{ id: 7 }] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const ids = await backend.queryIds({ 'Custom.CustomerId~': 'X-ABC-123' });

    expect(ids).toEqual([7]);
    expect(postSpy.mock.calls[0][1].query).toContain("[Custom.CustomerId] CONTAINS 'X-ABC-123'");
    expect(postSpy.mock.calls[1][1].query).toContain("[Custom.CustomerId] CONTAINS WORDS 'X-ABC-123'");
  });

  it('does not retry an unrelated failure, nor an exact-match query', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 400, data: 'The query is malformed.' } }));
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;
    await expect(backend.queryIds({ 'Custom.CustomerId~': 'X' })).rejects.toThrow();
    expect(postSpy.mock.calls.filter((c) => String(c[1].query).includes('WORDS'))).toHaveLength(0);
  });

  it('returns an empty array when nothing matches', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.queryIds({ 'Custom.SourceHash': 'nonexistent' });
    expect(result).toEqual([]);
  });

  it('escapes single quotes in field values to prevent WIQL injection', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.queryIds({ 'System.Title': "O'Brien's spec" });
    const query = postSpy.mock.calls[0][1].query;
    expect(query).toContain("O''Brien''s spec");
  });

  it('uses config.adoProject by default', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.queryIds({ 'System.AreaPath': 'Project\\Area1' });

    expect(postSpy.mock.calls[0][0]).toContain(`/${testConfig.adoProject}/_apis/wit/wiql`);
  });

  it('uses the given project instead of the configured default', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { workItems: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.queryIds({ 'System.AreaPath': 'OtherProject\\Area1' }, 'OtherProject');

    expect(postSpy.mock.calls[0][0]).toContain('/OtherProject/_apis/wit/wiql');
  });

  it('falls back to [System.Id] keyset pagination when ADO returns VS402337', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const page1 = Array.from({ length: 10_000 }, (_, i) => ({ id: i + 1 }));
    const page2 = [{ id: 10_001 }, { id: 10_002 }];
    const postSpy = vi
      .spyOn(httpClient, 'post')
      .mockRejectedValueOnce({ response: { status: 400, data: { typeKey: 'WorkItemTrackingQueryResultSizeLimitExceededException', message: 'VS402337: limit exceeded' } } })
      .mockResolvedValueOnce({ status: 200, data: { workItems: page1 } })
      .mockResolvedValueOnce({ status: 200, data: { workItems: page2 } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.queryIds({ 'System.AreaPath': 'Project\\Area1' });

    expect(result).toHaveLength(10_002);
    expect(result[0]).toBe(1);
    expect(result[10_001]).toBe(10_002);
    expect(postSpy).toHaveBeenCalledTimes(3);
    expect(postSpy.mock.calls[1][0]).toContain('$top=10000');
    expect((postSpy.mock.calls[1][1] as { query: string }).query).toContain('[System.Id] > 0 ORDER BY [System.Id] asc');
    expect((postSpy.mock.calls[2][1] as { query: string }).query).toContain('[System.Id] > 10000 ORDER BY [System.Id] asc');
  });
});

describe('RealAdoBackend.setFields', () => {
  it('PATCHes a JSON-Patch add op per field', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const patchSpy = vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.setFields(42, { 'System.State': 'Active' });

    expect(patchSpy.mock.calls[0][0]).toContain('/wit/workitems/42');
    expect(patchSpy.mock.calls[0][1]).toEqual([{ op: 'add', path: '/fields/System.State', value: 'Active' }]);
  });
});

describe('RealAdoBackend.discoverFields', () => {
  it('GETs the work-item-type fields endpoint and returns the reference names', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        // Real ADO wraps list responses as { count, value: [...] }, not { fields: [...] } --
        // this fixture previously used the wrong shape and masked a real bug (see realAdo.ts).
        data: {
          count: 3,
          value: [
            { referenceName: 'System.Title' },
            { referenceName: 'Custom.CustomerRequirementId' },
            { referenceName: 'Microsoft.VSTS.CMMI.RequirementType' },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverFields('Requirement');
    expect(result).toEqual(['System.Title', 'Custom.CustomerRequirementId', 'Microsoft.VSTS.CMMI.RequirementType']);
  });

  it('targets the per-request project, not config.adoProject, when one is passed', async () => {
    // Discriminating: config.adoProject and the passed project deliberately
    // differ -- see createWorkItem's own identical-shaped test for why.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({ status: 200, data: { count: 0, value: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.discoverFields('Requirement', 'OtherProject');

    expect(getSpy.mock.calls[1][0]).toContain('/OtherProject/_apis/wit/workitemtypes/Requirement/fields');
    expect(getSpy.mock.calls[1][0]).not.toContain('/MyProject/');
  });
});

describe('RealAdoBackend.discoverFieldTypes', () => {
  it('reads the collection field list and keeps each field\'s data type and readOnly flag', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: {
          count: 2,
          value: [
            { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', type: 'html', readOnly: false },
            { referenceName: 'System.Id', name: 'ID', type: 'integer', readOnly: true },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverFieldTypes('OtherProject');

    expect(getSpy.mock.calls[1][0]).toContain('/OtherProject/_apis/wit/fields');
    expect(result).toEqual([
      { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', type: 'html', readOnly: false },
      { referenceName: 'System.Id', name: 'ID', type: 'integer', readOnly: true },
    ]);
  });
});

describe('RealAdoBackend.discoverFieldsDetailed: name and default', () => {
  it('keeps the display name, and marks a field that has a default value', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          value: [
            { referenceName: 'Microsoft.VSTS.CMMI.Committed', name: 'Committed', alwaysRequired: true, defaultValue: 'No' },
            { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', defaultValue: null },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverFieldsDetailed('Requirement');

    expect(result[0]).toMatchObject({ name: 'Committed', alwaysRequired: true, hasDefault: true });
    expect(result[1]).toMatchObject({ name: 'Justification' });
    expect(result[1].hasDefault).toBeUndefined();
  });
});

describe('RealAdoBackend.discoverFieldsDetailed', () => {
  it('requests the allowedValues expand and parses each field\'s picklist metadata', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: {
          count: 2,
          value: [
            { referenceName: 'System.Title' },
            {
              referenceName: 'Microsoft.VSTS.CMMI.RequirementType',
              allowedValues: ['Functional', 'Safety', 'Security'],
              alwaysRequired: true,
            },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverFieldsDetailed('Requirement');

    expect(getSpy.mock.calls[1][0]).toContain('$expand=allowedValues');
    // A field the response entry omits allowedValues/alwaysRequired for
    // (a non-picklist field) must parse to [] / false, never undefined --
    // an absent list and an empty list are the same fact for every caller.
    expect(result).toEqual([
      { referenceName: 'System.Title', allowedValues: [], alwaysRequired: false },
      {
        referenceName: 'Microsoft.VSTS.CMMI.RequirementType',
        allowedValues: ['Functional', 'Safety', 'Security'],
        alwaysRequired: true,
      },
    ]);
  });

  it('builds a "?"-prefixed $expand when the resolved api-version is "none" -- no stray "&"', async () => {
    const noneVersionConfig: AdoMcpConfig = { ...testConfig, apiVersionLadder: ['none'] };
    const backend = new RealAdoBackend(noneVersionConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { count: 0, value: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.discoverFieldsDetailed('Requirement');

    const url = getSpy.mock.calls[1][0] as string;
    expect(url).toContain('/fields?$expand=allowedValues');
    expect(url).not.toContain('&&');
    expect(url).not.toMatch(/\?.*&\$expand/);
  });

  it('targets the per-request project, not config.adoProject, when one is passed', async () => {
    // Discriminating: config.adoProject and the passed project deliberately
    // differ -- see createWorkItem's own identical-shaped test for why.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({ status: 200, data: { count: 0, value: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.discoverFieldsDetailed('Requirement', 'OtherProject');

    expect(getSpy.mock.calls[1][0]).toContain('/OtherProject/_apis/wit/workitemtypes/Requirement/fields');
    expect(getSpy.mock.calls[1][0]).not.toContain('/MyProject/');
  });
});

describe('RealAdoBackend.readAreaPaths', () => {
  it('uses config.adoProject by default', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { name: 'MyProject', children: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.readAreaPaths(5);

    expect(getSpy.mock.calls[1][0]).toContain('/MyProject/_apis/wit/classificationnodes/areas');
    expect(result.path).toBe('MyProject');
  });

  it('overrides config.adoProject when a project argument is passed', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { name: 'OtherProject', children: [] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.readAreaPaths(5, 'OtherProject');

    expect(getSpy.mock.calls[1][0]).toContain('/OtherProject/_apis/wit/classificationnodes/areas');
    expect(result.path).toBe('OtherProject');
  });
});

describe('RealAdoBackend.readStates', () => {
  it('uses config.adoProject by default', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { value: [{ name: 'Proposed' }, { name: 'Active' }] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.readStates('Requirement');

    expect(getSpy.mock.calls[1][0]).toContain('/MyProject/_apis/wit/workitemtypes/Requirement/states');
    expect(result).toEqual(['Proposed', 'Active']);
  });

  it('overrides config.adoProject when a project argument is passed -- process templates (and their states) can genuinely differ per project', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({ status: 200, data: { value: [{ name: 'New' }, { name: 'Committed' }, { name: 'Done' }] } });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.readStates('Requirement', 'OtherProject');

    expect(getSpy.mock.calls[1][0]).toContain('/OtherProject/_apis/wit/workitemtypes/Requirement/states');
    expect(result).toEqual(['New', 'Committed', 'Done']);
  });
});

describe('RealAdoBackend.discoverWorkItemTypeCategories', () => {
  it('resolves Epic/Feature/Requirement categories to their real defaultWorkItemType names', async () => {
    // Confirmed real bug this fixes: createWorkItem previously sent
    // req2ado's internal "Requirement" label straight to ADO as the type
    // name -- correct only for CMMI. An Agile project's real
    // Requirement-category type is "User Story" -- this is the case that
    // matters most.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: {
          value: [
            { referenceName: 'Microsoft.EpicCategory', defaultWorkItemType: { name: 'Epic' } },
            { referenceName: 'Microsoft.FeatureCategory', defaultWorkItemType: { name: 'Feature' } },
            { referenceName: 'Microsoft.RequirementCategory', defaultWorkItemType: { name: 'User Story' } },
            { referenceName: 'Microsoft.TaskCategory', defaultWorkItemType: { name: 'Task' } },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverWorkItemTypeCategories();

    expect(getSpy.mock.calls[1][0]).toContain('/MyProject/_apis/wit/workitemtypecategories');
    expect(result).toEqual({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' });
  });

  it('overrides config.adoProject when a project argument is passed', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          value: [
            { referenceName: 'Microsoft.EpicCategory', defaultWorkItemType: { name: 'Epic' } },
            { referenceName: 'Microsoft.FeatureCategory', defaultWorkItemType: { name: 'Feature' } },
            { referenceName: 'Microsoft.RequirementCategory', defaultWorkItemType: { name: 'Product Backlog Item' } },
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverWorkItemTypeCategories('OtherProject');

    expect(result.Requirement).toBe('Product Backlog Item');
  });

  it('throws a clear error when a category is missing from the process template response', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          value: [
            { referenceName: 'Microsoft.EpicCategory', defaultWorkItemType: { name: 'Epic' } },
            { referenceName: 'Microsoft.FeatureCategory', defaultWorkItemType: { name: 'Feature' } },
            // Requirement category missing entirely
          ],
        },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await expect(backend.discoverWorkItemTypeCategories()).rejects.toThrow(/missing an expected work-item-type category/);
  });
});

describe('RealAdoBackend.discoverProjects', () => {
  it('GETs the collection-level projects endpoint and maps id/name', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: { count: 2, value: [{ id: 'abc-1', name: 'Project' }, { id: 'abc-2', name: 'OtherProject' }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverProjects();

    expect(getSpy.mock.calls[1][0]).toContain('/_apis/projects');
    expect(getSpy.mock.calls[1][0]).not.toContain('/MyProject/_apis/projects');
    expect(result).toEqual([
      { id: 'abc-1', name: 'Project' },
      { id: 'abc-2', name: 'OtherProject' },
    ]);
  });

  it('follows x-ms-continuationtoken headers across project pages', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        headers: { 'x-ms-continuationtoken': 'tok-page-2' },
        data: { count: 1, value: [{ id: 'p1', name: 'PageOne' }] },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: { count: 1, value: [{ id: 'p2', name: 'PageTwo' }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverProjects();

    expect(result).toEqual([
      { id: 'p1', name: 'PageOne' },
      { id: 'p2', name: 'PageTwo' },
    ]);
    expect(getSpy).toHaveBeenCalledTimes(3);
    expect(getSpy.mock.calls[2][0]).toContain('continuationToken=tok-page-2');
  });
});

describe('RealAdoBackend.getWorkItemIcon', () => {
  it('embeds api-version inside the Accept header, matching the real SDK -- a bare image/svg+xml still negotiates to JSON', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
        data: Buffer.from('<svg></svg>'),
      });
    // @ts-expect-error -- injecting the spied client for the test
    backend.httpClient = httpClient;

    const result = await backend.getWorkItemIcon('icon_clipboard', 'AD3737');

    const iconCall = httpClient.get.mock.calls[1];
    expect(iconCall[0]).toContain('/_apis/wit/workitemicons/icon_clipboard');
    // testConfig.apiVersionLadder is ['7.1'] -- confirmed against
    // azure-devops-node-api's own ClientApiBase.createAcceptHeader
    // (`type + ';api-version=' + apiVersion`), the exact mechanism the
    // official SDK uses for this endpoint's getWorkItemIconSvg.
    expect(iconCall[1]?.headers?.Accept).toBe('image/svg+xml;api-version=7.1');
    expect(result.contentType).toBe('image/svg+xml');
  });

  it('falls back to a bare image/svg+xml Accept header when the api-version ladder resolves to none', async () => {
    const backend = new RealAdoBackend({ ...testConfig, apiVersionLadder: ['none'] }, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
        data: Buffer.from('<svg></svg>'),
      });
    // @ts-expect-error -- injecting the spied client for the test
    backend.httpClient = httpClient;

    await backend.getWorkItemIcon('icon_clipboard', 'AD3737');

    const iconCall = httpClient.get.mock.calls[1];
    expect(iconCall[1]?.headers?.Accept).toBe('image/svg+xml');
    expect(iconCall[0]).not.toContain('api-version');
  });
});

describe('RealAdoBackend.uploadAttachment', () => {
  it('POSTs raw bytes to attachments, then PATCHes an AttachedFile relation onto the work item', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} }); // api-version probe
    const postSpy = vi
      .spyOn(httpClient, 'post')
      .mockResolvedValueOnce({ status: 200, data: { id: 'attachment-guid', url: 'https://tfs.internal/tfs/Collection/_apis/wit/attachments/attachment-guid' } });
    const patchSpy = vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.uploadAttachment(42, 'figure-f0.png', Buffer.from('fake-png-bytes').toString('base64'), 'image/png');

    expect(postSpy.mock.calls[0][0]).toContain('/_apis/wit/attachments?fileName=figure-f0.png');
    expect(postSpy.mock.calls[0][1]).toEqual(Buffer.from('fake-png-bytes'));
    // ADO's attachments-create endpoint only accepts application/octet-stream
    // (confirmed via the official REST reference and a live 400 -- the
    // figure's real mimeType must never reach this header).
    expect(postSpy.mock.calls[0][2]?.headers?.['Content-Type']).toBe('application/octet-stream');

    expect(patchSpy.mock.calls[0][0]).toContain('/wit/workitems/42');
    expect(patchSpy.mock.calls[0][1]).toEqual([
      {
        op: 'add',
        path: '/relations/-',
        value: {
          rel: 'AttachedFile',
          url: 'https://tfs.internal/tfs/Collection/_apis/wit/attachments/attachment-guid',
          attributes: { comment: 'figure-f0.png' },
        },
      },
    ]);
  });

  it('url-encodes a fileName containing special characters', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi.spyOn(httpClient, 'post').mockResolvedValueOnce({ status: 200, data: { url: 'https://tfs.internal/attachments/x' } });
    vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.uploadAttachment(1, 'figure f0 (rev 2).png', Buffer.from('x').toString('base64'), 'image/png');

    expect(postSpy.mock.calls[0][0]).toContain(`fileName=${encodeURIComponent('figure f0 (rev 2).png')}`);
  });

  it('targets the per-request project, not config.adoProject, when one is passed', async () => {
    // Discriminating: config.adoProject and the passed project deliberately
    // differ -- see createWorkItem's own identical-shaped test for why.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi
      .spyOn(httpClient, 'post')
      .mockResolvedValueOnce({ status: 200, data: { id: 'attachment-guid', url: 'https://tfs.internal/tfs/Collection/_apis/wit/attachments/attachment-guid' } });
    vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.uploadAttachment(1, 'fig.png', Buffer.from('x').toString('base64'), 'image/png', 'OtherProject');

    expect(postSpy.mock.calls[0][0]).toContain('/OtherProject/_apis/wit/attachments');
    expect(postSpy.mock.calls[0][0]).not.toContain('/MyProject/');
  });

  it('retries the upload on a 429 before succeeding', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} });
    const postSpy = vi
      .spyOn(httpClient, 'post')
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce({ status: 200, data: { url: 'https://tfs.internal/attachments/x' } });
    vi.spyOn(httpClient, 'patch').mockResolvedValueOnce({ status: 200, data: {} });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.uploadAttachment(1, 'fig.png', Buffer.from('x').toString('base64'), 'image/png');
    expect(postSpy).toHaveBeenCalledTimes(2);
  });
});

describe('RealAdoBackend.discoverLinkTypes', () => {
  it('accepts an optional project param for interface parity but does not scope the URL to it -- workitemrelationtypes is collection-level', async () => {
    // Unlike createWorkItem/discoverFields/discoverFieldsDetailed/
    // uploadAttachment, there is no wrong-project bug to fix here: real
    // ADO's workitemrelationtypes endpoint has no {project}/ segment at
    // all, so a project override genuinely has nowhere to apply. This test
    // documents that deliberately, rather than leaving it unverified.
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const getSpy = vi
      .spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} }) // api-version probe
      .mockResolvedValueOnce({
        status: 200,
        data: { value: [{ referenceName: 'System.LinkTypes.Hierarchy-Reverse', name: 'Parent' }] },
      });
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    await backend.discoverLinkTypes('OtherProject');

    const url = getSpy.mock.calls[1][0] as string;
    expect(url).toContain('/_apis/wit/workitemrelationtypes');
    expect(url).not.toContain('OtherProject');
    expect(url).not.toContain('MyProject');
  });

  it('falls back to the seed catalog when the live call fails', async () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get')
      .mockResolvedValueOnce({ status: 200, data: {} })
      .mockRejectedValueOnce(new Error('network error'));
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;

    const result = await backend.discoverLinkTypes();

    expect(result.length).toBeGreaterThan(0);
  });
});

describe('RealAdoBackend CA-trust TLS construction', () => {
  it('constructs an https.Agent with the CA bundle when caCertPath is configured', () => {
    vi.mocked(readFileSync).mockReturnValue(Buffer.from('fake-ca-cert-content'));

    const backend = new RealAdoBackend({ ...testConfig, caCertPath: '/fake/ca.pem' }, credential);

    expect(readFileSync).toHaveBeenCalledWith('/fake/ca.pem');
    // @ts-expect-error -- inspecting the private client's constructed agent
    expect(backend.httpClient.defaults.httpsAgent).toBeDefined();
  });

  it('uses the default axios instance (no custom agent) when caCertPath is unset', () => {
    vi.mocked(readFileSync).mockClear();

    const backend = new RealAdoBackend({ ...testConfig, caCertPath: undefined }, credential);

    expect(readFileSync).not.toHaveBeenCalled();
    // @ts-expect-error -- inspecting the private client's constructed agent
    expect(backend.httpClient.defaults.httpsAgent).toBeUndefined();
  });
});


// index.ts builds a new RealAdoBackend for every request, so every operation used to repeat the api-version probe (GET wit/fields, a collection-wide
// listing): 3 of the 6 ADO calls behind one orchestrator job fetch. The resolved version is now remembered per (org, PAT) for a short time.
describe('api-version probe cache across backend instances', () => {
  function backendWith(cred: AdoCredential, get: ReturnType<typeof vi.fn>): RealAdoBackend {
    const backend = new RealAdoBackend(testConfig, cred);
    const httpClient = axios.create();
    vi.spyOn(httpClient, 'get').mockImplementation(get as never);
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;
    return backend;
  }
  const ok = () => vi.fn().mockResolvedValue({ status: 200, data: { name: 'P', children: [] } });
  const probesIn = (get: ReturnType<typeof vi.fn>) => get.mock.calls.filter((c) => String(c[0]).includes('/_apis/wit/fields')).length;

  it('probes once for two backends with the same org and PAT', async () => {
    const get = ok();
    await backendWith(credential, get).readAreaPaths(5, 'P');
    await backendWith(credential, get).readAreaPaths(5, 'P');
    expect(probesIn(get)).toBe(1);
  });

  it('shares one in-flight probe between backends that start at the same time (the orchestrator fires three lookups together)', async () => {
    const get = ok();
    await Promise.all([backendWith(credential, get).readAreaPaths(5, 'P'), backendWith(credential, get).readAreaPaths(5, 'P'), backendWith(credential, get).readAreaPaths(5, 'P')]);
    expect(probesIn(get)).toBe(1);
  });

  it('never reuses a version resolved with another PAT or against another org', async () => {
    const get = ok();
    await backendWith(credential, get).readAreaPaths(5, 'P');
    await backendWith({ ...credential, pat: 'another-pat' }, get).readAreaPaths(5, 'P');
    await backendWith({ orgUrl: 'https://other.internal/tfs/Collection', pat: credential.pat }, get).readAreaPaths(5, 'P');
    expect(probesIn(get)).toBe(3);
  });

  it('does not remember a failed probe', async () => {
    const get = vi.fn().mockResolvedValueOnce({ status: 401, data: {} }).mockResolvedValue({ status: 200, data: { name: 'P', children: [] } });
    await expect(backendWith(credential, get).readAreaPaths(5, 'P')).rejects.toThrow();
    await backendWith(credential, get).readAreaPaths(5, 'P');
    expect(probesIn(get)).toBe(2);
  });

  it('probes again once the remembered version is older than the cache lifetime', async () => {
    const get = ok();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    await backendWith(credential, get).readAreaPaths(5, 'P');
    now.mockReturnValue(1_000_000 + 11 * 60 * 1000);
    await backendWith(credential, get).readAreaPaths(5, 'P');
    now.mockRestore();
    expect(probesIn(get)).toBe(2);
  });
});

describe('RealAdoBackend.setFieldIfEmpty', () => {
  const FIELD = 'Custom.CustomerId';
  const item = (rev: number, value?: string) => ({ status: 200, data: { id: 612, rev, fields: value === undefined ? {} : { [FIELD]: value } } });
  const setup = () => {
    const backend = new RealAdoBackend(testConfig, credential);
    const httpClient = axios.create();
    const get = vi.spyOn(httpClient, 'get').mockResolvedValueOnce({ status: 200, data: {} }); // api-version probe
    const patch = vi.spyOn(httpClient, 'patch');
    // @ts-expect-error -- injecting the spied client
    backend.httpClient = httpClient;
    return { backend, get, patch };
  };

  it('writes the value when the field is empty, only if the item has not changed since it was read', async () => {
    const { backend, get, patch } = setup();
    get.mockResolvedValueOnce(item(7, ''));
    patch.mockResolvedValueOnce({ status: 200, data: {} });

    expect(await backend.setFieldIfEmpty(612, FIELD, '004.2-02')).toBe('filled');

    expect(patch.mock.calls[0][0]).toContain('/wit/workitems/612');
    expect(patch.mock.calls[0][1]).toEqual([
      { op: 'test', path: '/rev', value: 7 },
      { op: 'add', path: `/fields/${FIELD}`, value: '004.2-02' },
    ]);
  });

  it('treats a field the item does not carry a value for as empty', async () => {
    const { backend, get, patch } = setup();
    get.mockResolvedValueOnce(item(3));
    patch.mockResolvedValueOnce({ status: 200, data: {} });
    expect(await backend.setFieldIfEmpty(612, FIELD, 'X')).toBe('filled');
  });

  it('never overwrites a value, and writes nothing', async () => {
    const { backend, get, patch } = setup();
    get.mockResolvedValueOnce(item(7, 'X-ABC-130#'));
    expect(await backend.setFieldIfEmpty(612, FIELD, '004.2-02')).toBe('already_set');
    expect(patch).not.toHaveBeenCalled();
  });

  it('reads again when the write fails, and does not overwrite what someone filled meanwhile', async () => {
    const { backend, get, patch } = setup();
    get.mockResolvedValueOnce(item(7, '')).mockResolvedValueOnce(item(8, 'typed by someone'));
    patch.mockRejectedValueOnce(Object.assign(new Error('precondition failed'), { response: { status: 412 } }));
    expect(await backend.setFieldIfEmpty(612, FIELD, '004.2-02')).toBe('already_set');
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('tries once more when the item changed for another reason, and gives up as a conflict if it changes again', async () => {
    const { backend, get, patch } = setup();
    const fail = () => Object.assign(new Error('precondition failed'), { response: { status: 412 } });
    get.mockResolvedValueOnce(item(7, '')).mockResolvedValueOnce(item(8, '')).mockResolvedValueOnce(item(9, ''));
    patch.mockRejectedValueOnce(fail()).mockRejectedValueOnce(fail());
    expect(await backend.setFieldIfEmpty(612, FIELD, '004.2-02')).toBe('conflict');
    expect(patch).toHaveBeenCalledTimes(2);
  });

  it('raises a real failure (the item did not change, so the write was not refused for that reason)', async () => {
    const { backend, get, patch } = setup();
    get.mockResolvedValueOnce(item(7, '')).mockResolvedValueOnce(item(7, ''));
    patch.mockRejectedValueOnce(new Error('field is read only'));
    await expect(backend.setFieldIfEmpty(612, FIELD, 'X')).rejects.toThrow('field is read only');
  });
});
