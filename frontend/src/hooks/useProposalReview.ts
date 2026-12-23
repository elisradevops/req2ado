import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { checkRewrite, type RewriteComparison, type RewriteWarning } from '../api/chat';

// An assistant's suggested rewrite and the check that judges it against the current item (DESIGN.md §11.4.6). Owned by the item dialog, not by the
// chat panel: the panel unmounts with its drawer, and a suggestion must survive that, and the reviewer stepping through the dialog.

export interface Proposal {
  proposedTitle: string | null;
  proposedDescription: string | null;
}

// The prediction is a model call and can be slow (the server stops waiting for it at 60 s). Past this limit the proposal can be applied
// without it, but the check keeps listening while the item is on screen: an answer that arrives later still updates it. The warnings do not
// wait for the prediction (they need no model), and a warning still asks for confirmation. Leaving the item ends the check (see below).
export const CHECK_TIMEOUT_MS = 75_000;
// The prediction starts only after the reviewer has stayed on the suggestion this long, so stepping quickly through items asks the model
// nothing. (Each call used to run on for up to 60 s after the reviewer had left, and a few of them used up the browser's connections, so the
// next save waited behind them.)
export const SCORE_DWELL_MS = 800;
// The scorer is a sampled model: a difference this small is noise, not a better or worse rewrite.
export const NOISE_BAND = 5;

/**
 * What is known about ONE proposal. `warnings` come back at once; `prediction` (the original and the proposal scored together)
 * takes a model call. Kept with the proposal it belongs to, so a state left over from an earlier proposal is never read for a newer one.
 */
export interface ProposalCheck {
  proposal: Proposal;
  warnings: { status: 'loading' } | { status: 'unavailable' } | { status: 'ready'; items: RewriteWarning[] };
  // `late`: the limit passed without an answer; Accept is open, the answer may still come.
  prediction: { status: 'loading' } | { status: 'late' } | { status: 'unavailable' } | { status: 'ready'; data: RewriteComparison };
}

export interface ProposalReviewOptions {
  /** How long the reviewer stays on a suggestion before its prediction is asked for. Tests pass 0. */
  scoreDwellMs?: number;
}

// The prediction that is being asked for now, on this page. A newer one stops it: one model call at a time, and the newest suggestion wins.
let runningPrediction: AbortController | undefined;

// The same texts are the same suggestion, whatever object carries them (a refreshed item hands the hook a new object with the same texts).
const sameProposal = (a: Proposal | null | undefined, b: Proposal | null | undefined): boolean =>
  !!a && !!b && a.proposedTitle === b.proposedTitle && a.proposedDescription === b.proposedDescription;

export interface ProposalReviewState {
  proposal: Proposal | null;
  setProposal: (proposal: Proposal | null) => void;
  // Only a Requirement's description is scored: for anything else (and a title-only proposal) there is no check.
  checking: boolean;
  check: ProposalCheck | null;
  // The warnings or the prediction are still on their way.
  loading: boolean;
  warningItems: RewriteWarning[];
  comparison: RewriteComparison | null;
  // Nothing could be checked at all ("unchecked" is not "fine").
  notChecked: boolean;
  predictingSeconds: number;
  // Applying asks first when the check predicts a lower score, found something that probably lost content, or could not check at all.
  needsConfirmation: boolean;
}

/**
 * @param checkedKind whether the item is a Requirement (an Epic or a Feature has no score, so nothing to predict).
 * The proposal is cleared when the job or the item changes, so a suggestion can never be applied onto another item.
 */
export function useProposalReview(jobId: string, localId: string, checkedKind: boolean, options: ProposalReviewOptions = {}): ProposalReviewState {
  const scoreDwellMs = options.scoreDwellMs ?? SCORE_DWELL_MS;
  const [proposal, setProposalState] = useState<Proposal | null>(null);
  const [checkState, setCheckState] = useState<ProposalCheck | null>(null);
  const [predictingSeconds, setPredictingSeconds] = useState(0);
  const checkRequestRef = useRef(0);

  const setProposal = useCallback((next: Proposal | null) => setProposalState(next), []);

  useEffect(() => {
    setProposalState(null);
  }, [jobId, localId]);

  // The check starts when the suggestion (its texts) or the item changes, not when a new object carries the same texts.
  const proposalRef = useRef(proposal);
  proposalRef.current = proposal;
  const checkKey = checkedKind && proposal?.proposedDescription ? [jobId, localId, proposal.proposedTitle ?? '', proposal.proposedDescription].join('\u0000') : null;

  // A proposal with a description is checked before it can be applied: the warnings come back at once (no model), the predicted score
  // (the original and the proposal scored together) when the model has answered, asked for only after the reviewer has stayed on the
  // suggestion for SCORE_DWELL_MS. Leaving the suggestion or the item (or a newer prediction starting) ends the calls, so a model call
  // nobody is waiting for does not keep a connection or the model busy. A result for a check that was replaced is discarded.
  useEffect(() => {
    const request = ++checkRequestRef.current;
    const current = proposalRef.current;
    if (checkKey === null || !current?.proposedDescription) {
      setCheckState(null);
      return;
    }
    const target = { proposedTitle: current.proposedTitle, proposedDescription: current.proposedDescription };
    const controller = new AbortController();
    let left = false;
    const fresh = () => request === checkRequestRef.current && !controller.signal.aborted;
    const update = (patch: Partial<Pick<ProposalCheck, 'warnings' | 'prediction'>>) =>
      setCheckState((prev) => (prev && sameProposal(prev.proposal, current) ? { ...prev, ...patch } : prev));
    setCheckState({ proposal: current, warnings: { status: 'loading' }, prediction: { status: 'loading' } });

    checkRewrite(jobId, localId, { ...target, warningsOnly: true }, controller.signal)
      .then((data) => {
        if (fresh()) update(data && Array.isArray(data.warnings) ? { warnings: { status: 'ready', items: data.warnings } } : { warnings: { status: 'unavailable' } });
      })
      .catch((error) => {
        if (axios.isCancel(error)) return; // stopped on purpose
        if (fresh()) update({ warnings: { status: 'unavailable' } });
      });

    // Past the limit Accept opens up (`late`), but the request is kept while the item is on screen: an answer that comes later still updates the check.
    let ticker: ReturnType<typeof setInterval> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearInterval(ticker);
      clearTimeout(limit);
      if (runningPrediction === controller) runningPrediction = undefined;
    };
    const startPrediction = () => {
      runningPrediction?.abort(); // one at a time: the newest suggestion wins
      runningPrediction = controller;
      setPredictingSeconds(0);
      const startedAt = Date.now();
      ticker = setInterval(() => setPredictingSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
      limit = setTimeout(
        () => setCheckState((prev) => (prev && sameProposal(prev.proposal, current) && prev.prediction.status === 'loading' ? { ...prev, prediction: { status: 'late' } } : prev)),
        CHECK_TIMEOUT_MS,
      );
      checkRewrite(jobId, localId, target, controller.signal)
        .then((data) => {
          if (!fresh()) return;
          if (data && Array.isArray(data.warnings)) update({ prediction: { status: 'ready', data }, warnings: { status: 'ready', items: data.warnings } });
          else update({ prediction: { status: 'unavailable' } });
        })
        .catch((error) => {
          // Stopped by a newer prediction while this item is still on screen: nothing was predicted, and it must not stay "loading".
          if (axios.isCancel(error)) {
            if (!left && request === checkRequestRef.current) update({ prediction: { status: 'unavailable' } });
            return;
          }
          if (fresh()) update({ prediction: { status: 'unavailable' } });
        })
        .finally(settle);
    };
    const dwell = scoreDwellMs > 0 ? setTimeout(startPrediction, scoreDwellMs) : undefined;
    if (dwell === undefined) startPrediction();

    return () => {
      left = true;
      clearTimeout(dwell);
      controller.abort();
      settle();
    };
  }, [checkKey, jobId, localId, scoreDwellMs]);

  // Only the state that belongs to the proposal on screen counts (the render before the effect runs would otherwise see the last one's).
  const check = checkState && sameProposal(checkState.proposal, proposal) ? checkState : null;
  const checking = checkedKind && !!proposal?.proposedDescription;
  const loading = checking && (!check || check.warnings.status === 'loading' || check.prediction.status === 'loading');
  const warningItems = check?.warnings.status === 'ready' ? check.warnings.items : [];
  const comparison = check?.prediction.status === 'ready' ? check.prediction.data : null;
  const notChecked = checking && check?.warnings.status === 'unavailable';
  const needsConfirmation =
    !loading && (notChecked || warningItems.some((w) => w.severity === 'high') || (comparison?.delta != null && comparison.delta < -NOISE_BAND));

  return { proposal, setProposal, checking, check, loading, warningItems, comparison, notChecked, predictingSeconds, needsConfirmation };
}
