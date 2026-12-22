import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import { httpClient } from './httpClient';
import { overrideDuplicate, undoDuplicateOverride, explainScore, listJobs, submitJob, confirmJob, editDiffEntry, addDiscussionEntry, removeDiscussionEntry, setDiffEntryExcluded, setProposalAccepted, setDiffEntriesReviewed, setWarningsAcknowledged, retryEnhancement, addDiffEntry, rescoreDiffEntry, getFigureFile, attachFigureToAdo, moveFigure, retryTraceLinkWrite, validateCreatedTree, previewSummary, getCachedResult, getEntrySource, chooseCustomerLink, setCustomerIdFill, getLastWrite, waitForQueuedWrite, QueuedWriteFailedError, applyReviewDecision, readExistingItems, type ReviewDecisionRequest } from './jobs';

vi.mock('./httpClient');
vi.mock('./config', () => ({ loadRuntimeConfig: vi.fn().mockResolvedValue({ apiBaseUrl: '/api' }) }));

describe('jobs api', () => {
  it('listJobs calls GET /jobs', async () => {
    (httpClient.get as any).mockResolvedValue({ data: [{ id: 'j1' }] });
    const result = await listJobs();
    expect(httpClient.get).toHaveBeenCalledWith('/jobs');
    expect(result).toEqual([{ id: 'j1' }]);
  });

  it('submitJob says how wide the duplicate check looks only when it is not the default', async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { jobId: 'job-1' } });

    await submitJob({ file: new File(['x'], 'req.docx'), areaPath: 'Project\\Area1', mode: 'baseline', dedupScope: 'project' });
    await submitJob({ file: new File(['x'], 'req.docx'), areaPath: 'Project\\Area1', mode: 'baseline', dedupScope: 'area_path' });
    await submitJob({ file: new File(['x'], 'req.docx'), areaPath: 'Project\\Area1', mode: 'baseline' });

    const [first, second, third] = post.mock.calls.map((call) => call[1] as FormData);
    expect(first.get('dedupScope')).toBe('project');
    expect(second.get('dedupScope')).toBeNull();
    expect(third.get('dedupScope')).toBeNull();
  });

  it('submitJob appends file/areaPath/mode to the form data', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { jobId: 'job-1' } });

    await submitJob({ file: new File(['x'], 'req.docx'), areaPath: 'Project\\Area1', mode: 'baseline' });
    const form = (httpClient.post as any).mock.calls[0][1] as FormData;
    expect(form.get('areaPath')).toBe('Project\\Area1');
    expect(form.get('mode')).toBe('baseline');
  });

  it('confirmJob posts with no credential -- the orchestrator resolves the PAT server-side from the vault', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { status: 'succeeded', createdCount: 3 } });
    await confirmJob('job-1', { diffVersion: 4, destinationVersion: 1 });
    // Plan S2: the write names the review versions it approves.
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/confirm', { diffVersion: 4, destinationVersion: 1 });
  });

  it('editDiffEntry PATCHes title/description to the right URL', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await editDiffEntry('job-1', 'n0', { title: 'New', description: 'New desc' });
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/diff/n0', { title: 'New', description: 'New desc' });
  });

  it('addDiscussionEntry POSTs the proposed text to the discussion sub-route', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await addDiscussionEntry('job-1', 'n0', { proposedTitle: 'P', proposedDescription: 'PD' });
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/diff/n0/discussion', { proposedTitle: 'P', proposedDescription: 'PD' });
  });

  it('removeDiscussionEntry DELETEs the entry by id', async () => {
    (httpClient.delete as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await removeDiscussionEntry('job-1', 'n0', 'e1');
    expect(httpClient.delete).toHaveBeenCalledWith('/jobs/job-1/diff/n0/discussion/e1');
  });

  it('moveFigure PATCHes the figure sub-route with the target, or null to detach', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await moveFigure('job-1', 'n0', 'f1', 'n2');
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/diff/n0/figures/f1', { targetLocalId: 'n2' });
    await moveFigure('job-1', 'n0', 'f1', null);
    expect(httpClient.patch).toHaveBeenLastCalledWith('/jobs/job-1/diff/n0/figures/f1', { targetLocalId: null });
  });

  it('setDiffEntryExcluded PATCHes the exclude sub-route', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await setDiffEntryExcluded('job-1', 'n0', true);
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/diff/n0/exclude', { excluded: true });
  });

  it('setProposalAccepted PATCHes the proposal sub-route with the accepted flag', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await setProposalAccepted('job-1', 'n0', true);
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/diff/n0/proposal', { accepted: true });
  });

  it('setDiffEntriesReviewed PATCHes the bulk reviewed route with every id in one body', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await setDiffEntriesReviewed('job-1', ['n0', 'n1'], true);
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/diff/reviewed', { localIds: ['n0', 'n1'], reviewed: true });
  });

  it('setWarningsAcknowledged PATCHes the warnings sub-route with kind and optional raws', async () => {
    (httpClient.patch as any).mockResolvedValue({ data: { warnings: [] } });
    await setWarningsAcknowledged('job-1', { kind: 'dropped_blocks', raws: ['a'], acknowledged: true });
    expect(httpClient.patch).toHaveBeenCalledWith('/jobs/job-1/warnings/acknowledged', { kind: 'dropped_blocks', raws: ['a'], acknowledged: true });
  });

  it('retryEnhancement POSTs one batch to the retry-enhancement sub-route', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { enhanced: ['n0'], failed: [], skipped: [] } });
    const result = await retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['n0'] });
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/warnings/retry-enhancement', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['n0'] });
    expect(result.enhanced).toEqual(['n0']);
  });

  it('addDiffEntry POSTs to the diff collection route', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'T', description: 'D' });
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/diff', { parentLocalId: 'n0', type: 'Requirement', title: 'T', description: 'D' });
  });

  it('rescoreDiffEntry POSTs to the rescore sub-route with no body', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await rescoreDiffEntry('job-1', 'n0');
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/diff/n0/rescore');
  });

  it("getEntrySource GETs the item's source wording with the caller's abort signal", async () => {
    (httpClient.get as any).mockResolvedValue({ data: { kind: 'text', text: 'The unit shall start.', truncated: false } });
    const signal = new AbortController().signal;

    const result = await getEntrySource('job-1', 'n4', signal);

    expect(httpClient.get).toHaveBeenCalledWith('/jobs/job-1/diff/n4/source', { signal });
    expect(result).toEqual({ kind: 'text', text: 'The unit shall start.', truncated: false });
  });

  it('getEntrySource reads an answer it does not recognise as unavailable, never as wording', async () => {
    (httpClient.get as any).mockResolvedValue({ data: { kind: 'text', text: 42 } });
    await expect(getEntrySource('job-1', 'n4')).resolves.toEqual({ kind: 'unavailable' });

    (httpClient.get as any).mockResolvedValue({ data: { kind: 'unavailable', reason: 'no_original' } });
    await expect(getEntrySource('job-1', 'n4')).resolves.toEqual({ kind: 'unavailable', reason: 'no_original' });
  });

  it('getFigureFile GETs the figure route as a blob', async () => {
    const blob = new Blob(['png bytes'], { type: 'image/png' });
    (httpClient.get as any).mockResolvedValue({ data: blob });
    const result = await getFigureFile('job-1', 'f0');
    expect(httpClient.get).toHaveBeenCalledWith('/jobs/job-1/figures/f0', { responseType: 'blob' });
    expect(result).toBe(blob);
  });

  it('getFigureFile returns null (not a throw) on a 404 -- the figure was never stored or already attached', async () => {
    const notFound = Object.assign(new Error('Request failed with status code 404'), {
      isAxiosError: true,
      response: { status: 404 },
    });
    (httpClient.get as any).mockRejectedValue(notFound);
    // Sanity-check the fixture actually satisfies axios.isAxiosError's real
    // runtime check (not just this test's own assumption about its shape).
    expect(axios.isAxiosError(notFound)).toBe(true);

    const result = await getFigureFile('job-1', 'f0');

    expect(result).toBeNull();
  });

  it('getFigureFile rethrows a non-404 error', async () => {
    const serverError = Object.assign(new Error('Request failed with status code 500'), {
      isAxiosError: true,
      response: { status: 500 },
    });
    (httpClient.get as any).mockRejectedValue(serverError);

    await expect(getFigureFile('job-1', 'f0')).rejects.toBe(serverError);
  });

  it('attachFigureToAdo POSTs to the per-figure attach sub-route with no body', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { attached: true, adoId: 555 } });
    const result = await attachFigureToAdo('job-1', 'n0', 'f0');
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/diff/n0/figures/f0/attach');
    expect(result).toEqual({ attached: true, adoId: 555 });
  });

  it('retryTraceLinkWrite POSTs to the trace-link retry sub-route with no body', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { written: true, sourceAdoId: 100, targetAdoId: 200 } });
    const result = await retryTraceLinkWrite('job-1', 'failure-1');
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/trace-links/failure-1/retry');
    expect(result).toEqual({ written: true, sourceAdoId: 100, targetAdoId: 200 });
  });

  it('validateCreatedTree GETs the validate sub-route', async () => {
    const validationResult = { valid: false, checkedCount: 2, mismatches: [{ localId: 'n0', adoWorkItemId: 42, field: 'System.Title', expected: 'T', actual: 'T2' }] };
    (httpClient.get as any).mockResolvedValue({ data: validationResult });
    const result = await validateCreatedTree('job-1');
    expect(httpClient.get).toHaveBeenCalledWith('/jobs/job-1/validate');
    expect(result).toEqual(validationResult);
  });

  // The overview the wizard made from the parsed document is submitted with the job (SURVEY only).
  it('chooseCustomerLink posts the customer code and the chosen items (empty means do not link)', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await chooseCustomerLink('job-1', 'n1', 'X-ABC-124', [500, 731]);
    expect(httpClient.post).toHaveBeenCalledWith('/jobs/job-1/diff/n1/customer-link', { code: 'X-ABC-124', adoIds: [500, 731] });
    await chooseCustomerLink('job-1', 'n1', 'X-ABC-124', []);
    expect(httpClient.post).toHaveBeenLastCalledWith('/jobs/job-1/diff/n1/customer-link', { code: 'X-ABC-124', adoIds: [] });
  });

  it('setCustomerIdFill puts the value to write, or null to take it back', async () => {
    (httpClient.put as any).mockResolvedValue({ data: { dryRunDiff: [] } });
    await setCustomerIdFill('job-1', 'n1', '004.2-02');
    expect(httpClient.put).toHaveBeenCalledWith('/jobs/job-1/diff/n1/customer-id-fill', { value: '004.2-02' });
    await setCustomerIdFill('job-1', 'n1', null);
    expect(httpClient.put).toHaveBeenLastCalledWith('/jobs/job-1/diff/n1/customer-id-fill', { value: null });
  });

  describe('previewSummary', () => {
    it('posts the prepared input (and the chosen model) and returns the summary text', async () => {
      (httpClient.post as any).mockResolvedValue({ data: { summary: 'A summary.' } });
      const controller = new AbortController();
      expect(await previewSummary({ summaryInput: 'INPUT', model: 'm1' }, controller.signal)).toBe('A summary.');
      expect(httpClient.post).toHaveBeenCalledWith('/jobs/preview/summary', { summaryInput: 'INPUT', model: 'm1' }, { signal: controller.signal });
    });

    it('is null when the server has no summary, and also when the call fails: the summary is optional', async () => {
      (httpClient.post as any).mockResolvedValue({ data: { summary: null } });
      expect(await previewSummary({ summaryInput: 'INPUT' })).toBeNull();
      (httpClient.post as any).mockRejectedValue(new Error('timeout'));
      expect(await previewSummary({ summaryInput: 'INPUT' })).toBeNull();
    });
  });

  describe('previewSummary fresh (Write it again)', () => {
    it('sends fresh only when asked', async () => {
      (httpClient.post as any).mockResolvedValue({ data: { summary: 'A summary.' } });
      await previewSummary({ summaryInput: 'INPUT', fresh: true });
      expect(httpClient.post).toHaveBeenLastCalledWith('/jobs/preview/summary', { summaryInput: 'INPUT', fresh: true }, { signal: undefined });
    });
  });

  // P5: whether a SURVEY job of this file would come from the result cache, asked once mode and model are chosen.
  describe('getCachedResult', () => {
    it('asks with the file hash, mode and model, and returns the answer', async () => {
      (httpClient.get as any).mockResolvedValue({ data: { cachedResult: true } });
      expect(await getCachedResult({ fileHash: 'abc', mode: 'survey', model: 'm1' })).toBe(true);
      expect(httpClient.get).toHaveBeenLastCalledWith('/jobs/cached-result', { params: { fileHash: 'abc', mode: 'survey', model: 'm1' }, signal: undefined });
    });

    it('is false when the call fails or the server does not know the route: the note is a courtesy', async () => {
      (httpClient.get as any).mockRejectedValue(new Error('404'));
      expect(await getCachedResult({ fileHash: 'abc', mode: 'survey' })).toBe(false);
      (httpClient.get as any).mockResolvedValue({ data: {} });
      expect(await getCachedResult({ fileHash: 'abc', mode: 'survey' })).toBe(false);
    });
  });

  describe('submitJob with documentOverview', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('appends documentOverview to the form data when provided', async () => {
      vi.mocked(httpClient.post).mockResolvedValue({ data: { jobId: 'job-1' } } as any);

      await submitJob({
        file: new File(['x'], 'doc.docx'),
        areaPath: 'Project\\Area1',
        mode: 'survey',
        documentOverview: { synopsis: 'About a backplane.', caveat: null },
      });

      const calls = vi.mocked(httpClient.post).mock.calls;
      const formData = calls[calls.length - 1][1] as FormData;
      expect(formData.get('documentOverview')).toBe(JSON.stringify({ synopsis: 'About a backplane.', caveat: null }));
    });

    it('omits documentOverview from the form data when not provided', async () => {
      vi.mocked(httpClient.post).mockResolvedValue({ data: { jobId: 'job-1' } } as any);

      await submitJob({ file: new File(['x'], 'doc.docx'), areaPath: 'Project\\Area1', mode: 'baseline' });

      const calls = vi.mocked(httpClient.post).mock.calls;
      const formData = calls[calls.length - 1][1] as FormData;
      expect(formData.get('documentOverview')).toBeNull();
    });
  });

  it('explainScore POSTs to the score-explain sub-route, with the chosen categories only when there are some', async () => {
    (httpClient.post as any).mockResolvedValue({ data: { explanations: [], basis: 'built_in', rubric: { source: 'default', version: 'v' } } });
    await explainScore('job-1', 'n0');
    expect(httpClient.post).toHaveBeenLastCalledWith('/jobs/job-1/diff/n0/score-explain', {});
    await explainScore('job-1', 'n0', ['Verifiable']);
    expect(httpClient.post).toHaveBeenLastCalledWith('/jobs/job-1/diff/n0/score-explain', { categories: ['Verifiable'] });
  });
});

describe('duplicate override calls', () => {
  it('overrideDuplicate posts the reviewer\'s two choices to the entry', async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { dryRunDiff: [] } });

    const result = await overrideDuplicate('job-1', 'n1', { linkTree: false, relateToExisting: true });

    expect(post).toHaveBeenCalledWith('/jobs/job-1/diff/n1/duplicate-override', { linkTree: false, relateToExisting: true });
    expect(result).toEqual({ dryRunDiff: [] });
  });

  it('undoDuplicateOverride deletes it', async () => {
    const del = vi.mocked(httpClient.delete).mockResolvedValue({ data: { dryRunDiff: [] } });

    await undoDuplicateOverride('job-1', 'n1');

    expect(del).toHaveBeenCalledWith('/jobs/job-1/diff/n1/duplicate-override');
  });

  describe('queued write', () => {
    it('getLastWrite reads GET /jobs/:id/last-write', async () => {
      vi.mocked(httpClient.get).mockResolvedValue({ data: { outcome: 'succeeded', at: 't', createdCount: 2 } });
      await expect(getLastWrite('j1')).resolves.toEqual({ outcome: 'succeeded', at: 't', createdCount: 2 });
      expect(httpClient.get).toHaveBeenCalledWith('/jobs/j1/last-write');
    });

    it('waitForQueuedWrite keeps reading the job while it is writing, then returns the last write', async () => {
      const get = vi.mocked(httpClient.get);
      get.mockReset();
      get
        .mockResolvedValueOnce({ data: { id: 'j1', status: 'writing' } })
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce({ data: { id: 'j1', status: 'succeeded' } })
        .mockResolvedValueOnce({ data: { outcome: 'succeeded', at: 't', createdCount: 5, linkedInsteadCount: 1 } });
      await expect(waitForQueuedWrite('j1', () => false, 0)).resolves.toEqual({
        status: 'succeeded', createdCount: 5, linkedInsteadCount: 1, startStateNotes: undefined,
      });
      expect(get).toHaveBeenCalledTimes(4);
    });

    it('waitForQueuedWrite throws the reason when the write failed', async () => {
      const get = vi.mocked(httpClient.get);
      get.mockReset();
      get
        .mockResolvedValueOnce({ data: { id: 'j1', status: 'diff_ready' } })
        .mockResolvedValueOnce({ data: { outcome: 'failed', at: 't', reason: 'Azure DevOps refused.' } });
      const failure = await waitForQueuedWrite('j1', () => false, 0).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(QueuedWriteFailedError);
      expect((failure as QueuedWriteFailedError).reason).toBe('Azure DevOps refused.');
    });

    it('waitForQueuedWrite stops when the page went away', async () => {
      const get = vi.mocked(httpClient.get);
      get.mockReset();
      await expect(waitForQueuedWrite('j1', () => true, 0)).resolves.toBeNull();
      expect(get).not.toHaveBeenCalled();
    });
  });
});

describe('review decision calls (one decision for many items)', () => {
  const refused = (status: number, message: string) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, data: { statusCode: status, message } } });

  it('applyReviewDecision posts the decision as given, expectedCount included, and returns the changed entries', async () => {
    const result = { decision: 'reviewed', applied: 2, entries: [{ localId: 'r1' }, { localId: 'r2' }] };
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: result });

    await expect(applyReviewDecision('job-1', { decision: 'reviewed', localIds: ['r1', 'r2'], expectedCount: 2 })).resolves.toEqual(result);

    expect(post).toHaveBeenCalledWith('/jobs/job-1/review-decisions', { decision: 'reviewed', localIds: ['r1', 'r2'], expectedCount: 2 });
  });

  it('applyReviewDecision sends each request shape unchanged', async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { decision: 'x', applied: 1, entries: [] } });
    const requests: ReviewDecisionRequest[] = [
      { decision: 'create_as_new', localIds: ['s1'], params: { linkTree: true, relateToExisting: false }, expectedCount: 1 },
      { decision: 'customer_link', items: [{ localId: 'r1', code: 'CR-1', adoIds: [] }], expectedCount: 1 },
      { decision: 'attach_asset', items: [{ assetId: 'f1', targetLocalId: 'r1' }], expectedCount: 1 },
      { decision: 'asset_undo', assetIds: ['f1', 't2'], expectedCount: 2 },
      { decision: 'acknowledge', kind: 'customer_code_missing', raws: ['3 requirements have no customer code'], expectedCount: 1 },
    ];

    const before = post.mock.calls.length; // the mock is shared with the tests above
    for (const request of requests) await applyReviewDecision('job-1', request);

    expect(post.mock.calls.slice(before).map((call) => call[1])).toEqual(requests);
  });

  it('applyReviewDecision keeps a refused decision as the server sent it (status and message), so the caller can show why', async () => {
    for (const [status, message] of [
      [400, 'expectedCount 3 does not match the 2 distinct items named'],
      [404, 'Diff entry r9 not found'],
      [409, "Job job-1's review tree was changed by another request while this edit was being applied -- please retry."],
    ] as const) {
      const error = refused(status, message);
      vi.mocked(httpClient.post).mockRejectedValueOnce(error);

      const caught = await applyReviewDecision('job-1', { decision: 'exclude', localIds: ['r1'], expectedCount: 1 }).catch((e: unknown) => e);

      expect(caught).toBe(error);
      expect(axios.isAxiosError(caught) && caught.response?.status).toBe(status);
      expect(axios.isAxiosError(caught) && (caught.response?.data as { message: string }).message).toBe(message);
    }
  });

  it('readExistingItems posts the ids and returns the items and the ids Azure DevOps did not return', async () => {
    const data = {
      items: [{ id: 4537, title: 'Pump', description: null, customerId: 'CR-1', type: 'Requirement', areaPath: 'P\\A', parentId: 10, parentTitle: 'Water' }],
      missing: [4999],
    };
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data });

    await expect(readExistingItems('job-1', [4537, 4999])).resolves.toEqual(data);

    expect(post).toHaveBeenCalledWith('/jobs/job-1/existing-items/read', { adoIds: [4537, 4999] });
  });

  it('readExistingItems keeps a refused read as the server sent it', async () => {
    const error = refused(400, 'adoIds must be at most 200 positive integers');
    vi.mocked(httpClient.post).mockRejectedValueOnce(error);

    await expect(readExistingItems('job-1', [0])).rejects.toBe(error);
  });
});
