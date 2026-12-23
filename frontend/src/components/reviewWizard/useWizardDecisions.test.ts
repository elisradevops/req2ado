import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { useWizardDecisions } from './useWizardDecisions';
import { applyReviewDecision, setWarningsAcknowledged } from '../../api/jobs';

vi.mock('../../api/jobs', () => ({ applyReviewDecision: vi.fn(), setWarningsAcknowledged: vi.fn() }));

type Entry = { localId: string; reviewed?: boolean };

function setup(diff: Entry[] = [{ localId: 'a' }, { localId: 'b' }, { localId: 'c' }]) {
  let current = diff;
  const setDiff = vi.fn((update: (prev: Entry[]) => Entry[]) => {
    current = update(current);
  });
  const setWarnings = vi.fn();
  const recordApprovalMethod = vi.fn();
  const hook = renderHook(() => useWizardDecisions<Entry>({ jobId: 'job-1', setDiff, setWarnings, recordApprovalMethod }));
  return { hook, setDiff, setWarnings, recordApprovalMethod, diff: () => current };
}

function refusal(status: number, message: string): AxiosError {
  const error = new AxiosError('Request failed', 'ERR_BAD_REQUEST');
  error.response = { status, data: { message }, statusText: '', headers: {}, config: { headers: new AxiosHeaders() } };
  return error;
}

describe('useWizardDecisions', () => {
  beforeEach(() => {
    vi.mocked(applyReviewDecision).mockReset();
    vi.mocked(setWarningsAcknowledged).mockReset();
  });

  it('sends one request for a decision on many items, with expectedCount = distinct targets, and merges only the changed entries', async () => {
    vi.mocked(applyReviewDecision).mockResolvedValue({ decision: 'reviewed', applied: 2, entries: [{ localId: 'b', reviewed: true }, { localId: 'a', reviewed: true }] });
    const { hook, diff } = setup();
    await act(() => hook.result.current.decide('imported', { decision: 'reviewed', localIds: ['a', 'b', 'a'] }));
    expect(applyReviewDecision).toHaveBeenCalledTimes(1);
    expect(applyReviewDecision).toHaveBeenCalledWith('job-1', { decision: 'reviewed', localIds: ['a', 'b', 'a'], expectedCount: 2 });
    expect(diff()).toEqual([{ localId: 'a', reviewed: true }, { localId: 'b', reviewed: true }, { localId: 'c' }]);
  });

  it('counts targets per request shape (items, assetIds, raws)', async () => {
    vi.mocked(applyReviewDecision).mockResolvedValue({ decision: 'attach_asset', applied: 1, entries: [], warnings: ['w'] });
    const { hook, setWarnings } = setup();
    await act(() => hook.result.current.decide('figures', { decision: 'attach_asset', items: [{ assetId: 'f1', targetLocalId: 'a' }, { assetId: 'f2', targetLocalId: 'a' }] }));
    expect(vi.mocked(applyReviewDecision).mock.calls[0][1]).toMatchObject({ expectedCount: 2 });
    expect(setWarnings).toHaveBeenCalledWith(['w']);
    await act(() => hook.result.current.decide('fix:k', { decision: 'acknowledge', kind: 'k', raws: ['r1', 'r1', 'r2'] }));
    expect(vi.mocked(applyReviewDecision).mock.calls[1][1]).toMatchObject({ expectedCount: 2 });
  });

  it('does not touch the warnings when the response carries none', async () => {
    vi.mocked(applyReviewDecision).mockResolvedValue({ decision: 'exclude', applied: 1, entries: [] });
    const { hook, setWarnings } = setup();
    await act(() => hook.result.current.decide('imported', { decision: 'exclude', localIds: ['a'] }));
    expect(setWarnings).not.toHaveBeenCalled();
  });

  it("records the wizard's approvals as 'group', and clears them on unreviewed", async () => {
    vi.mocked(applyReviewDecision).mockResolvedValue({ decision: 'reviewed', applied: 1, entries: [] });
    const { hook, recordApprovalMethod } = setup();
    await act(() => hook.result.current.decide('final', { decision: 'reviewed', localIds: ['a'] }));
    expect(recordApprovalMethod).toHaveBeenLastCalledWith(['a'], 'group');
    await act(() => hook.result.current.decide('final', { decision: 'unreviewed', localIds: ['a'] }));
    expect(recordApprovalMethod).toHaveBeenLastCalledWith(['a'], null);
    await act(() => hook.result.current.decide('final', { decision: 'exclude', localIds: ['a'] }));
    expect(recordApprovalMethod).toHaveBeenCalledTimes(2);
  });

  it('is busy for its step while the request runs, and ignores a second decision in that step', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof applyReviewDecision>>) => void;
    vi.mocked(applyReviewDecision).mockReturnValue(new Promise((r) => (resolve = r)));
    const { hook } = setup();
    let first!: Promise<boolean>;
    act(() => {
      first = hook.result.current.decide('imported', { decision: 'exclude', localIds: ['a'] });
    });
    expect(hook.result.current.busyStep).toBe('imported');
    await act(async () => {
      expect(await hook.result.current.decide('imported', { decision: 'exclude', localIds: ['b'] })).toBe(false);
    });
    expect(applyReviewDecision).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve({ decision: 'exclude', applied: 1, entries: [] });
      expect(await first).toBe(true);
    });
    expect(hook.result.current.busyStep).toBeNull();
  });

  it("shows a refusal's server message for its step, changes nothing, and clears it on the next decision", async () => {
    vi.mocked(applyReviewDecision).mockRejectedValueOnce(refusal(409, 'The item changed meanwhile. Reload and try again.'));
    const { hook, setDiff } = setup();
    await act(async () => {
      expect(await hook.result.current.decide('skips', { decision: 'approve_skip', localIds: ['a'] })).toBe(false);
    });
    expect(hook.result.current.error).toEqual({ stepId: 'skips', message: 'The item changed meanwhile. Reload and try again.' });
    expect(setDiff).not.toHaveBeenCalled();
    expect(hook.result.current.busyStep).toBeNull();
    vi.mocked(applyReviewDecision).mockResolvedValue({ decision: 'approve_skip', applied: 1, entries: [] });
    await act(() => hook.result.current.decide('skips', { decision: 'approve_skip', localIds: ['a'] }));
    expect(hook.result.current.error).toBeNull();
  });

  it('falls back to a plain sentence when the server sent no message', async () => {
    vi.mocked(applyReviewDecision).mockRejectedValueOnce(new Error('network'));
    const { hook } = setup();
    await act(() => hook.result.current.decide('skips', { decision: 'approve_skip', localIds: ['a'] }));
    expect(hook.result.current.error?.message).toBe('The decision was not saved. Nothing changed. Try again.');
  });

  it('takes back an acknowledgement with one call to the existing acknowledgement route', async () => {
    vi.mocked(setWarningsAcknowledged).mockResolvedValue({ warnings: ['w2'] });
    const { hook, setWarnings } = setup();
    await act(() => hook.result.current.unacknowledge('warn:k', 'k', ['r1']));
    expect(setWarningsAcknowledged).toHaveBeenCalledTimes(1);
    expect(setWarningsAcknowledged).toHaveBeenCalledWith('job-1', { kind: 'k', raws: ['r1'], acknowledged: false });
    expect(applyReviewDecision).not.toHaveBeenCalled();
    expect(setWarnings).toHaveBeenCalledWith(['w2']);
  });
});
