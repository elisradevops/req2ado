import { describe, it, expect } from 'vitest';
import { describeFailureCause, describeStoredFailure, failureAuditMessage } from './failureCause';

describe('failureAuditMessage', () => {
  it('takes the newest "Pipeline failed:" audit line and strips the prefix', () => {
    const entries = [
      { message: 'Job submitted: a.docx' },
      { message: 'Pipeline failed: first attempt' },
      { message: 'Pipeline failed: terminated (UND_ERR_SOCKET: other side closed)' },
    ];
    expect(failureAuditMessage(entries)).toBe('terminated (UND_ERR_SOCKET: other side closed)');
  });

  it('is null when no audit line reports a failure', () => {
    expect(failureAuditMessage([{ message: 'Job submitted: a.docx' }])).toBeNull();
    expect(failureAuditMessage([])).toBeNull();
  });
});

describe('describeFailureCause', () => {
  it('names a cut connection in plain words and keeps the raw text for those who want it', () => {
    const cause = describeFailureCause('terminated (UND_ERR_SOCKET: other side closed)');
    expect(cause.summary).toBe('The connection was cut during the run.');
    expect(cause.detail).toBe('terminated (UND_ERR_SOCKET: other side closed)');
  });

  it('names a timeout', () => {
    expect(describeFailureCause('fetch failed [UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error]').summary).toBe('A step took too long to answer.');
    expect(describeFailureCause('ETIMEDOUT').summary).toBe('A step took too long to answer.');
  });

  it('names a refused request', () => {
    expect(describeFailureCause('Request failed with status code 401').summary).toBe('A request was refused: a sign-in or permission problem.');
  });

  it('names an unreadable answer', () => {
    expect(describeFailureCause('Unexpected token < in JSON at position 0').summary).toBe('A response could not be read.');
  });

  it('does not invent a cause for an error it does not recognise: it says so and shows the raw text', () => {
    const cause = describeFailureCause('something odd happened');
    expect(cause.summary).toBe('The run stopped with an error.');
    expect(cause.detail).toBe('something odd happened');
  });

  it('handles an empty message', () => {
    expect(describeFailureCause('').summary).toBe('The run stopped with an error.');
    expect(describeFailureCause('').detail).toBe('');
  });
  it('does not blame the model for what the text does not show, and does not read a number as a status code', () => {
    // A bare 403 or 401 inside other text (an item number, a count) is not a refusal.
    expect(describeFailureCause('Updated item 403 of 500').summary).toBe('The run stopped with an error.');
    expect(describeFailureCause('Section 401 produced no output').summary).toBe('The run stopped with an error.');
    // The summaries say "a step" or "a request", never "the model": the failing call may be Azure DevOps or SharePoint.
    for (const raw of ['ETIMEDOUT', 'UND_ERR_SOCKET', 'status code 403', 'Unexpected token < in JSON']) {
      expect(describeFailureCause(raw).summary).not.toMatch(/model/i);
    }
  });
});

describe('a used-up token budget', () => {
  const SUMMARY = 'The token budget for this account is used up, so the run was stopped. Run it again once the budget is available.';

  it('is named from the stored class', () => {
    const cause = describeStoredFailure({ failureClass: 'budget_exhausted', failureMessage: 'LLM_BUDGET_EXCEEDED: Budget has been exceeded!' });
    expect(cause?.summary).toBe(SUMMARY);
    expect(cause?.detail).toBe('LLM_BUDGET_EXCEEDED: Budget has been exceeded!');
  });

  it('is named from the audit text of a job that failed before the class was stored', () => {
    expect(describeFailureCause('Ingestion /level request failed: LLM_BUDGET_EXCEEDED: Budget has been exceeded!').summary).toBe(SUMMARY);
  });
});

describe('describeStoredFailure', () => {
  it('names the cause from the stored class and keeps the stored message as the detail', () => {
    const cause = describeStoredFailure({ failureClass: 'timeout', failureMessage: 'ETIMEDOUT', failedStage: 'score' });
    expect(cause?.summary).toBe('A step took too long to answer.');
    expect(cause?.detail).toBe('ETIMEDOUT');
  });

  it('says the run stopped with an error when the class is unknown, still showing the message', () => {
    const cause = describeStoredFailure({ failureClass: 'unknown', failureMessage: 'boom', failedStage: null });
    expect(cause?.summary).toBe('The run stopped with an error.');
    expect(cause?.detail).toBe('boom');
  });

  it('shows an internal error in plain words only: the exception text means nothing to the reader', () => {
    const cause = describeStoredFailure({ failureClass: 'internal_error', failureMessage: "Ingestion /level request failed: 't1'", failedStage: 'level' });
    expect(cause?.summary).toBe('The run stopped because of an unexpected error in req2ado, not in your file. Retry; if it fails again, report this job to your administrator.');
    expect(cause?.detail).toBe('');
  });

  it('names every stored class in its own words, never the generic line (finding 2026-12-14: a structure stop said "stopped with an error")', () => {
    for (const failureClass of ['structure_read_failed', 'structure_part_too_slow', 'structure_overlap_unresolved', 'start_failed', 'destination_changed']) {
      const cause = describeStoredFailure({ failureClass, failureMessage: 'The model placed the same text twice in part 1, even when asked again.' });
      expect(cause?.summary).not.toBe('The run stopped with an error.');
    }
    expect(describeStoredFailure({ failureClass: 'structure_overlap_unresolved', failureMessage: 'x' })?.summary).toBe(
      'The model placed the same text in two places, even when asked again. Retry reading, or choose another model.',
    );
  });

  it('is null for a job that failed before the cause was stored, so the audit text is used', () => {
    expect(describeStoredFailure({ failureClass: null, failureMessage: null, failedStage: null })).toBeNull();
    expect(describeStoredFailure({})).toBeNull();
  });
});
