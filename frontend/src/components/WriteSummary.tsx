import { Button } from '../ui/Button';
import type { WritePreview } from '../api/jobs';
import type { ApprovalBreakdown } from '../utils/approvalBreakdown';
import { isFiguresOnlyWrite, remainingLinksPhrase, writeSummaryLines, type WarningCounts } from '../utils/writeSummary';

export type WriteSummaryState =
  | { status: 'loading' }
  | { status: 'error'; reason?: 'timeout' }
  | { status: 'ready'; preview: WritePreview; review: ApprovalBreakdown };

function warningSentence(counts: WarningCounts): string | null {
  const open = [
    counts.open.fix > 0 ? `${counts.open.fix.toLocaleString()} ${counts.open.fix === 1 ? 'warning' : 'warnings'} to fix` : null,
    counts.open.review > 0 ? `${counts.open.review.toLocaleString()} to check` : null,
  ].filter((part): part is string => part !== null);
  const handled = counts.handled > 0 ? `${counts.handled.toLocaleString()} marked handled` : null;
  if (open.length === 0 && !handled) return null;
  const openCount = counts.open.fix + counts.open.review;
  const openText = open.length > 0 ? `${open.join(' and ')} ${openCount === 1 ? 'is' : 'are'} still open. ${counts.open.fix > 0 ? 'Fix them before you write.' : 'You can still write.'}` : '';
  return [openText, handled ? `${handled}.` : ''].filter(Boolean).join(' ');
}

// One persistent status region (a region that is replaced is not announced): "Checking" while loading, the outcome once ready.
function statusText(state: WriteSummaryState): string {
  if (state.status === 'loading') return 'Checking what will be written…';
  if (state.status === 'error') return '';
  const total = state.preview.createdTotal;
  const remaining = total === 0 ? remainingLinksPhrase(state.preview) : null;
  if (remaining) return `Ready: nothing new to create; ${remaining}.`;
  if (isFiguresOnlyWrite(state.preview)) {
    const figures = state.preview.figuresToAttach;
    return `No new items will be created. ${figures.toLocaleString()} ${figures === 1 ? 'figure' : 'figures'} will be attached to their items in Azure DevOps.`;
  }
  return total === 0
    ? 'Ready: nothing will be created, so there is nothing to write.'
    : `Ready: ${total.toLocaleString()} ${total === 1 ? 'item' : 'items'} will be created.`;
}

interface CheckRow {
  id: string;
  text: string;
  action?: { label: string; run: () => void };
}

// The final summary inside the write confirmation (P17d): where the items land, what will be created and linked (once), and a short
// list of what to check first, each beside its action (finding 2026-12-14). The numbers are the server's (the write's own rules); this
// only shows them. Reading it never blocks the write.
export function WriteSummary({
  state,
  warnings,
  noticeCount,
  destination,
  generatedFeatures = 0,
  onReviewUnreviewed,
  onShowWarnings,
  onShowExcluded,
}: {
  state: WriteSummaryState;
  warnings: WarningCounts;
  // Directly excluded items that were left out by default as a document notice (worded apart from the reviewer's own exclusions).
  noticeCount?: number;
  // Where the items land: one row each, so a long area path and the parent's title stay readable.
  destination?: { areaPath: string | null; parent: { id: number; title?: string | null } | null };
  // Features the hierarchy needed that are not sections of the document (marked Generated in the tree).
  generatedFeatures?: number;
  // Shortcuts that take the reviewer to the thing to deal with first; each shows only when it applies and its callback is given.
  onReviewUnreviewed?: () => void;
  onShowWarnings?: () => void;
  onShowExcluded?: () => void;
}): React.ReactElement {
  const warningText = warningSentence(warnings);
  const ready = state.status === 'ready' ? state : null;
  const unreviewed = ready ? ready.review.notReviewed : 0;
  const excludedDirect = ready ? ready.preview.excluded.direct : 0;
  const excludedVia = ready ? ready.preview.excluded.viaAncestor : 0;
  const excluded = excludedDirect + excludedVia;
  const skippedTrace = ready ? ready.preview.traceLinks.skipped : 0;
  const fixCount = warnings.open.fix;
  const notices = Math.min(noticeCount ?? 0, excludedDirect);
  const excludedWhy = [
    notices > 0 ? `${notices.toLocaleString()} left out as a notice` : null,
    excludedDirect - notices > 0 ? `${(excludedDirect - notices).toLocaleString()} by you` : null,
    excludedVia > 0 ? `${excludedVia.toLocaleString()} under an excluded parent` : null,
  ].filter((part): part is string => part !== null);
  const checks: CheckRow[] = [
    unreviewed > 0
      ? {
          id: 'review',
          text: `${unreviewed.toLocaleString()} not reviewed`,
          action: onReviewUnreviewed ? { label: 'Review unreviewed items', run: onReviewUnreviewed } : undefined,
        }
      : null,
    warnings.open.fix + warnings.open.review > 0 && warningText
      ? {
          id: 'warnings',
          text: warningText,
          action: fixCount > 0 && onShowWarnings ? { label: `Go to ${fixCount === 1 ? 'the warning' : 'the warnings'} to fix`, run: onShowWarnings } : undefined,
        }
      : null,
    ready && generatedFeatures > 0
      ? {
          id: 'generated',
          text: `${generatedFeatures.toLocaleString()} generated ${generatedFeatures === 1 ? 'Feature' : 'Features'}: not ${generatedFeatures === 1 ? 'a section' : 'sections'} of the document (marked Generated in the tree)`,
        }
      : null,
    excluded > 0
      ? {
          id: 'excluded',
          text: `${excluded.toLocaleString()} excluded${excludedWhy.length ? ` (${excludedWhy.join(', ')})` : ''}`,
          action: onShowExcluded ? { label: 'Show excluded items', run: onShowExcluded } : undefined,
        }
      : null,
    skippedTrace > 0
      ? {
          id: 'trace-skipped',
          text: `${skippedTrace.toLocaleString()} trace ${skippedTrace === 1 ? 'link' : 'links'} skipped: the linked item is excluded, not written or not resolved`,
        }
      : null,
  ].filter((row): row is CheckRow => row !== null);
  return (
    <div className="flex flex-col gap-3 text-sm">
      {destination && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-hairline p-2.5" data-testid="write-destination">
          <dt className="text-ink-2">Area Path</dt>
          <dd className="min-w-0 font-medium text-ink-1 [overflow-wrap:anywhere]">
            <bdi>{destination.areaPath ?? 'The configured area path'}</bdi>
          </dd>
          <dt className="text-ink-2">Parent</dt>
          <dd className="min-w-0 text-ink-1 [overflow-wrap:anywhere]">
            {destination.parent ? (
              <>
                {destination.parent.title ? <span className="font-medium">{destination.parent.title}</span> : null}
                <span className={destination.parent.title ? 'ml-1.5 font-mono text-ink-2' : 'font-mono font-medium'}>#{destination.parent.id}</span>
              </>
            ) : (
              <span className="text-ink-2">None: the top items are created at the top of the area path</span>
            )}
          </dd>
        </dl>
      )}
      <p role="status" className={state.status === 'loading' ? 'text-ink-2' : 'sr-only'}>
        {statusText(state)}
      </p>
      {state.status === 'error' && (
        <p role="alert" className="text-warning-ink">
          {state.reason === 'timeout'
            ? 'The check took too long. You can still write, or close this and try again.'
            : "Couldn't check what will be written. You can still write."}
        </p>
      )}
      {ready && (
        <ul className="flex flex-col gap-1.5 rounded-md border border-hairline bg-surface-alt p-2.5" data-testid="write-breakdown">
          {writeSummaryLines(ready.preview, ready.review, noticeCount, true).map((line) => (
            <li key={line.id} className={line.tone === 'notice' ? 'text-warning-ink' : 'text-ink-1'}>
              {line.text}
            </li>
          ))}
          {/* Handled warnings are a record, not something to check: said here, plainly, when none is still open. */}
          {warnings.handled > 0 && warnings.open.fix + warnings.open.review === 0 && (
            <li className="text-ink-2">
              {warnings.handled.toLocaleString()} {warnings.handled === 1 ? 'warning' : 'warnings'} marked handled.
            </li>
          )}
          {/* Every written item carries this notice (orchestrator description-html.ts, owner decision 2026-12-14): said before writing. */}
          <li className="text-ink-2" data-testid="write-ai-label">
            Each item&rsquo;s description ends with &ldquo;AI-generated content may be incorrect&rdquo;.
          </li>
        </ul>
      )}
      {/* Before the review state is known, the warnings still say what is open (they are counted from the page, not the preview). */}
      {checks.length > 0 && (
        <section aria-labelledby="write-checks-heading" className="flex flex-col gap-1.5" data-testid="write-checks">
          <h3 id="write-checks-heading" className="text-xs font-semibold text-ink-2">
            Check before writing
          </h3>
          <ul className="flex flex-col gap-1.5">
            {checks.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1" data-testid={`write-check-${row.id}`}>
                <span className="min-w-0 text-warning-ink [overflow-wrap:anywhere]">{row.text}</span>
                {row.action && (
                  <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={row.action.run}>
                    {row.action.label}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
