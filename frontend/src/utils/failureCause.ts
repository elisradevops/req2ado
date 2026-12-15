// A failed run's cause in plain words (DESIGN.md §11.3.6b). The server records only a line of text ("Pipeline failed: <error>") in the audit
// trail until a structured failure is stored (plan S3), so the cause is read from that text. Only causes the text clearly shows are named;
// anything else says the run stopped with an error and shows the raw text: a guess would send the reader the wrong way.
const FAILED_PREFIX = 'Pipeline failed: ';

export function failureAuditMessage(entries: ReadonlyArray<{ message: string }>): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const message = entries[index].message;
    if (message.startsWith(FAILED_PREFIX)) return message.slice(FAILED_PREFIX.length);
  }
  return null;
}

// The summaries say "a step" or "a request", never "the model": the call that failed may be the model, Azure DevOps or SharePoint, and the
// text rarely says which. A bare number (an item 403, a count 401) is not a status code, so a refusal needs the words around it.
// One wording per cause, shared by the text reader below and by the class the server stores (describeStoredFailure), so they cannot drift.
const SUMMARY = {
  budget_exhausted: 'The token budget for this account is used up, so the run was stopped. Run it again once the budget is available.',
  connection_reset: 'The connection was cut during the run.',
  timeout: 'A step took too long to answer.',
  refused: 'A request was refused: a sign-in or permission problem.',
  unreadable_response: 'A response could not be read.',
  internal_error: 'The run stopped because of an unexpected error in req2ado, not in your file. Retry; if it fails again, report this job to your administrator.',
  // The structure reading's own stops (orchestrator failure-reason.ts): the stored message already says which part and why, in plain words.
  structure_read_failed: 'The model could not read the file’s sections and requirements. Retry reading, or choose another model.',
  structure_part_too_slow: 'A part of the file took the model too long to read. Retry reading, or choose a faster model.',
  structure_overlap_unresolved: 'The model placed the same text in two places, even when asked again. Retry reading, or choose another model.',
  start_failed: 'The job could not start. Retry, or upload the file again.',
  destination_changed: 'Where the items land changed while the duplicate check ran. Retry runs the analysis for the new destination.',
  unknown: 'The run stopped with an error.',
} as const;

// Classes whose raw text is an internal exception (KeyError 't1'): it means nothing to the reader, so only the summary is shown. The text is kept
// in the job record, its audit trail and the server log for whoever investigates.
const SUMMARY_ONLY = new Set(['internal_error']);

const CAUSES: Array<{ test: RegExp; summary: string }> = [
  { test: /LLM_BUDGET_EXCEEDED/, summary: SUMMARY.budget_exhausted },
  { test: /UND_ERR_SOCKET|ECONNRESET|other side closed|socket hang up/i, summary: SUMMARY.connection_reset },
  { test: /timeout|timed out|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i, summary: SUMMARY.timeout },
  { test: /status code 40[13]\b|HTTP 40[13]\b|unauthori[sz]ed|forbidden/i, summary: SUMMARY.refused },
  { test: /unexpected token|unexpected end of JSON|JSON\.parse|invalid JSON|could not be parsed|schema validation/i, summary: SUMMARY.unreadable_response },
];

export function describeFailureCause(raw: string): { summary: string; detail: string } {
  const detail = raw.trim();
  const match = CAUSES.find((cause) => cause.test.test(detail));
  return { summary: match?.summary ?? SUMMARY.unknown, detail };
}

// The server stores the class of a failure (orchestrator failure-reason.ts); a stored class is trusted over a guess from text.
export function describeStoredFailure(job: {
  failureClass?: string | null;
  failureMessage?: string | null;
  failedStage?: string | null;
}): { summary: string; detail: string } | null {
  if (!job.failureClass && !job.failureMessage) return null;
  const summary = (job.failureClass && (SUMMARY as Record<string, string>)[job.failureClass]) || SUMMARY.unknown;
  return { summary, detail: job.failureClass && SUMMARY_ONLY.has(job.failureClass) ? '' : (job.failureMessage ?? '').trim() };
}
