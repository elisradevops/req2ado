import { useCallback, useRef, useState } from 'react';
import { applyReviewDecision, setWarningsAcknowledged, type ReviewDecisionRequest } from '../../api/jobs';
import { getServerMessage } from '../../lib/errorDetails';
import type { ApprovalMethod } from '../../utils/approvalBreakdown';
import { mergeChangedEntries, type WizardStepId } from '../../utils/reviewWizard';
import type { WarningRecord } from '../../utils/warnings';

// The review wizard's decisions (plan P3 U1): one request per decision however many rows it covers (review-decisions, all or none), merged
// into the diff by the entries it changed. Each step is busy on its own while its request runs. A refusal leaves everything as it was and
// shows the server's own message in that step. Approvals made here count as 'group' in the write summary.

// The request without its count: the hook counts the distinct targets, so the count always matches what is sent.
export type WizardDecision = ReviewDecisionRequest extends infer R ? (R extends unknown ? Omit<R, 'expectedCount'> : never) : never;

export interface WizardDecisionError {
  stepId: WizardStepId;
  message: string;
}

const FALLBACK = 'The decision was not saved. Nothing changed. Try again.';

function distinctTargets(request: WizardDecision): number {
  if ('localIds' in request) return new Set(request.localIds).size;
  if ('assetIds' in request) return new Set(request.assetIds).size;
  if ('raws' in request) return new Set(request.raws).size;
  if (request.decision === 'attach_asset') return new Set(request.items.map((item) => item.assetId)).size;
  return new Set(request.items.map((item) => item.localId)).size;
}

export function useWizardDecisions<T extends { localId: string }>({
  jobId,
  setDiff,
  setWarnings,
  recordApprovalMethod,
}: {
  jobId: string;
  setDiff: (update: (prev: T[]) => T[]) => void;
  setWarnings: (warnings: Array<WarningRecord | string>) => void;
  recordApprovalMethod: (localIds: string[], method: ApprovalMethod | null) => void;
}): {
  busyStep: WizardStepId | null;
  error: WizardDecisionError | null;
  decide: (stepId: WizardStepId, request: WizardDecision) => Promise<boolean>;
  unacknowledge: (stepId: WizardStepId, kind: string, raws: string[]) => Promise<boolean>;
} {
  const [busyStep, setBusyStep] = useState<WizardStepId | null>(null);
  const [error, setError] = useState<WizardDecisionError | null>(null);
  // The steps with a request running, read synchronously so a second click before the next render is ignored.
  const busy = useRef(new Set<WizardStepId>());

  const run = useCallback(async (stepId: WizardStepId, call: () => Promise<void>): Promise<boolean> => {
    if (busy.current.has(stepId)) return false;
    busy.current.add(stepId);
    setBusyStep(stepId);
    setError(null);
    try {
      await call();
      return true;
    } catch (err) {
      setError({ stepId, message: getServerMessage(err) ?? FALLBACK });
      return false;
    } finally {
      busy.current.delete(stepId);
      setBusyStep((current) => (current === stepId ? null : current));
    }
  }, []);

  const decide = useCallback(
    (stepId: WizardStepId, request: WizardDecision) =>
      run(stepId, async () => {
        const result = await applyReviewDecision(jobId, { ...request, expectedCount: distinctTargets(request) } as ReviewDecisionRequest);
        setDiff((prev) => mergeChangedEntries(prev, result.entries as unknown as T[], result.removedLocalIds));
        if (result.warnings) setWarnings(result.warnings);
        if (request.decision === 'reviewed') recordApprovalMethod(request.localIds, 'group');
        if (request.decision === 'unreviewed') recordApprovalMethod(request.localIds, null);
      }),
    [jobId, run, setDiff, setWarnings, recordApprovalMethod],
  );

  // The bulk route only acknowledges; taking one back uses the acknowledgement route the page already uses.
  const unacknowledge = useCallback(
    (stepId: WizardStepId, kind: string, raws: string[]) =>
      run(stepId, async () => {
        const result = await setWarningsAcknowledged(jobId, { kind, raws, acknowledged: false });
        setWarnings(result.warnings as Array<WarningRecord | string>);
      }),
    [jobId, run, setWarnings],
  );

  return { busyStep, error, decide, unacknowledge };
}
