import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import axios from 'axios';
import { useProposalReview, SCORE_DWELL_MS, type Proposal } from './useProposalReview';
import * as chatApi from '../api/chat';

vi.mock('../api/chat');

// The check of an assistant's suggestion: the warnings come at once, the scored prediction is a model call. Leaving the item must stop it
// (the calls used to run on for up to 60 s each and used up the browser's connections, so the next save waited behind them).

interface Call {
  warningsOnly: boolean;
  proposal: Pick<Proposal, 'proposedTitle' | 'proposedDescription'>;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
}
let calls: Call[];

const scored = () => calls.filter((c) => !c.warningsOnly);
const text = (description: string, title: string | null = null): Proposal => ({ proposedTitle: title, proposedDescription: description });

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  vi.mocked(chatApi.checkRewrite).mockImplementation(((_job: string, _node: string, proposal: { warningsOnly?: boolean; proposedTitle: string | null; proposedDescription: string }, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      calls.push({ warningsOnly: proposal.warningsOnly === true, proposal, signal, resolve });
      // What axios does when its request is aborted.
      signal?.addEventListener('abort', () => reject(new axios.CanceledError()));
    })) as never);
});
afterEach(() => vi.useRealTimers());

describe('useProposalReview: when the checks run', () => {
  it('asks for the warnings at once and for the scored prediction only after a short pause', () => {
    const { result } = renderHook(() => useProposalReview('job-1', 'n0', true));
    act(() => result.current.setProposal(text('New text.')));

    expect(calls.map((c) => c.warningsOnly)).toEqual([true]);
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS - 1));
    expect(scored()).toHaveLength(0);
    act(() => void vi.advanceTimersByTime(1));
    expect(scored()).toHaveLength(1);
    expect(scored()[0].signal).toBeInstanceOf(AbortSignal);
    expect(result.current.loading).toBe(true); // Accept stays closed while the prediction is on its way, pause included
  });

  it('starts the prediction at once when no pause is asked for', () => {
    const { result } = renderHook(() => useProposalReview('job-1', 'n0', true, { scoreDwellMs: 0 }));
    act(() => result.current.setProposal(text('New text.')));
    expect(scored()).toHaveLength(1);
  });

  it('sends no prediction when the reviewer moves on inside the pause', () => {
    const { result, rerender } = renderHook(({ id }) => useProposalReview('job-1', id, true), { initialProps: { id: 'n0' } });
    act(() => result.current.setProposal(text('New text.')));
    act(() => void vi.advanceTimersByTime(300));
    rerender({ id: 'n1' });
    act(() => void vi.advanceTimersByTime(5_000));
    expect(scored()).toHaveLength(0);
  });
});

describe('useProposalReview: leaving the item stops the check', () => {
  it('aborts a prediction that is running when the item changes', () => {
    const { result, rerender } = renderHook(({ id }) => useProposalReview('job-1', id, true), { initialProps: { id: 'n0' } });
    act(() => result.current.setProposal(text('New text.')));
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    expect(scored()[0].signal?.aborted).toBe(false);

    rerender({ id: 'n1' });
    expect(scored()[0].signal?.aborted).toBe(true);
    expect(calls[0].signal?.aborted).toBe(true); // the warnings call too
  });

  it('aborts a prediction that is running when the dialog goes away', () => {
    const { result, unmount } = renderHook(() => useProposalReview('job-1', 'n0', true));
    act(() => result.current.setProposal(text('New text.')));
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    unmount();
    expect(scored()[0].signal?.aborted).toBe(true);
  });

  it('writes no state for a call that was aborted (a stopped check is not "could not be checked")', async () => {
    const { result, rerender } = renderHook(({ id }) => useProposalReview('job-1', id, true), { initialProps: { id: 'n0' } });
    act(() => result.current.setProposal(text('New text.')));
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    rerender({ id: 'n1' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(result.current.proposal).toBeNull();
    expect(result.current.notChecked).toBe(false);
  });
});

describe('useProposalReview: one check per suggestion', () => {
  it('does not start another check for a new proposal object with the same texts', () => {
    const { result } = renderHook(() => useProposalReview('job-1', 'n0', true));
    act(() => result.current.setProposal(text('New text.', 'T')));
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    expect(calls).toHaveLength(2);

    act(() => result.current.setProposal(text('New text.', 'T')));
    act(() => void vi.advanceTimersByTime(5_000));
    expect(calls).toHaveLength(2);
    expect(scored()[0].signal?.aborted).toBe(false);
    expect(result.current.loading).toBe(true); // the check still belongs to the proposal on screen
  });

  it('answers for the proposal on screen even when its object was replaced meanwhile', async () => {
    const { result } = renderHook(() => useProposalReview('job-1', 'n0', true, { scoreDwellMs: 0 }));
    act(() => result.current.setProposal(text('New text.')));
    act(() => result.current.setProposal(text('New text.')));
    await act(async () => {
      calls[0].resolve({ before: { score: null }, after: { score: null }, delta: null, categoryDeltas: {}, warnings: [{ code: 'dropped_numbers', severity: 'high', detail: '5' }] });
      calls[1].resolve({ before: { score: 64 }, after: { score: 71 }, delta: 7, categoryDeltas: {}, warnings: [] });
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.comparison?.delta).toBe(7);
  });

  it('replaces the check of an earlier suggestion: the old prediction is aborted, the new one starts after the pause', () => {
    const { result } = renderHook(() => useProposalReview('job-1', 'n0', true));
    act(() => result.current.setProposal(text('First text.')));
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    act(() => result.current.setProposal(text('Second text.')));
    expect(scored()[0].signal?.aborted).toBe(true);
    expect(scored()).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(SCORE_DWELL_MS));
    expect(scored()).toHaveLength(2);
    expect(scored()[1].proposal.proposedDescription).toBe('Second text.');
  });
});

describe('useProposalReview: one prediction at a time on the page', () => {
  it('stops the prediction another review was running when a newer one starts', () => {
    const first = renderHook(() => useProposalReview('job-1', 'n0', true, { scoreDwellMs: 0 }));
    act(() => first.result.current.setProposal(text('First text.')));
    expect(scored()[0].signal?.aborted).toBe(false);

    const second = renderHook(() => useProposalReview('job-1', 'n1', true, { scoreDwellMs: 0 }));
    act(() => second.result.current.setProposal(text('Second text.')));
    expect(scored()[0].signal?.aborted).toBe(true);
    expect(scored()[1].signal?.aborted).toBe(false);
  });

  it('shows the stopped check as not checked, never as loading for ever', async () => {
    const first = renderHook(() => useProposalReview('job-1', 'n0', true, { scoreDwellMs: 0 }));
    act(() => first.result.current.setProposal(text('First text.')));
    const second = renderHook(() => useProposalReview('job-1', 'n1', true, { scoreDwellMs: 0 }));
    act(() => second.result.current.setProposal(text('Second text.')));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(first.result.current.check?.prediction.status).toBe('unavailable');
  });
});
