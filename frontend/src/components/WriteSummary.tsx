import { Briefcase, Image, Info, Link2, ListChecks, Pencil, Plus, TriangleAlert, Upload } from 'lucide-react';
import { Button } from '../ui/Button';
import { StatTile } from '../ui/StatTile';
import type { WritePreview } from '../api/jobs';
import type { ApprovalBreakdown } from '../utils/approvalBreakdown';
import { isAffects, isFiguresOnlyWrite, remainingLinksPhrase, writeSummaryLines, writeTiles, type WarningCounts } from '../utils/writeSummary';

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

// The glyph of each number (DESIGN.md §10.1): Plus is "will be created", Link2 a relationship, Pencil an edit of what already exists, Image a figure.
const TILE_ICON = { created: Plus, links: Link2, changed: Pencil, figures: Image } as const;

interface CheckRow {
  id: string;
  text: string;
  action?: { label: string; run: () => void };
}

// The final summary inside the write confirmation (P17d), laid out in the order a reviewer reads it (owner decision 2026-12-17): where the
// items land; three numbers (created, links added, existing items changed), each said once; the existing items that change, in their own
// block, because that is the part nobody expects; the remaining facts, quietly; and a short list of what to check first, each beside its
// action (finding 2026-12-14). The numbers are the server's (the write's own rules); this only shows them. Reading it never blocks the write.
export function WriteSummary({
  state,
  warnings,
  noticeCount,
  destination,
  generatedFeatures = 0,
  onReviewUnreviewed,
  onShowWarnings,
  onShowExcluded,
  missing = [],
}: {
  state: WriteSummaryState;
  warnings: WarningCounts;
  // Directly excluded items that were left out by default as a document notice (worded apart from the reviewer's own exclusions).
  noticeCount?: number;
  // Where the items land: one row each, so a long area path and the parent's title stay readable.
  destination?: { areaPath: string | null; parent: { id: number; title?: string | null; linkedRoots?: number; existingRoots?: number } | null };
  // Features the hierarchy needed that are not sections of the document (marked Generated in the tree).
  generatedFeatures?: number;
  // Shortcuts that take the reviewer to the thing to deal with first; each shows only when it applies and its callback is given.
  onReviewUnreviewed?: () => void;
  onShowWarnings?: () => void;
  onShowExcluded?: () => void;
  // What may be missing from the items (the findings' own words): listed first, to check before writing.
  missing?: ReadonlyArray<string>;
}): React.ReactElement {
  const warningText = warningSentence(warnings);
  const ready = state.status === 'ready' ? state : null;
  // The numbers are the tiles' and the existing-items sentence is its own block, so the list keeps only what neither says: the create
  // line when nothing is created (a retry, figures only), the figures advice, review, and the like. (Figures are the figures tile's.)
  const allLines = ready ? writeSummaryLines(ready.preview, ready.review, noticeCount, true) : [];
  const existingLine = allLines.find((line) => line.id === 'existing');
  const existingChanges = ready?.preview.existingChanges ?? [];
  const tiles = ready ? writeTiles(ready.preview) : [];
  const summaryLines = allLines.filter(
    (line) =>
      line.id !== 'existing' && line.id !== 'parent-links' && line.id !== 'trace-links' && line.id !== 'figures' && (line.id !== 'create' || (ready?.preview.createdTotal ?? 0) === 0),
  );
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
    ...missing.map((text, i) => ({ id: `missing-${i}`, text })),
    unreviewed > 0
      ? {
          id: 'review',
          text: `${unreviewed.toLocaleString()} not reviewed`,
          action: onReviewUnreviewed ? { label: 'Go to Final review', run: onReviewUnreviewed } : undefined,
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
  // Each part of the summary is a labelled region with its own heading, set off from the one above by a divider line, so a reviewer reads
  // it as separate things: where it lands, what will be written, what changes in existing items, notes, what to check.
  const part = 'flex flex-col gap-2 border-t border-hairline pt-4';
  const heading = 'flex items-center gap-1.5 text-xs font-semibold text-ink-2';
  return (
    <div className="flex flex-col gap-4 text-sm">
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
      <div className="grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2" data-testid="write-columns">
        <div className="flex min-w-0 flex-col gap-4" data-testid="write-column-main">
      {destination && (
        <section aria-labelledby="write-landing-heading" className="flex flex-col gap-2">
          <h3 id="write-landing-heading" className={heading}>
            <Briefcase className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            Where it lands
          </h3>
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
                  {(destination.parent.linkedRoots ?? 0) > 1 || (destination.parent.existingRoots ?? 0) > 0 ? (
                    <span className="block text-xs text-ink-2" data-testid="write-linked-roots">
                      {(destination.parent.linkedRoots ?? 0) > 0
                        ? `${destination.parent.linkedRoots} new top-level ${destination.parent.linkedRoots === 1 ? 'item is' : 'items are'} linked under it`
                        : 'No new top-level item is linked under it'}
                      {(destination.parent.existingRoots ?? 0) > 0
                        ? `. ${destination.parent.existingRoots} existing top-level ${destination.parent.existingRoots === 1 ? 'item stays' : 'items stay'} where ${destination.parent.existingRoots === 1 ? 'it is' : 'they are'}, not moved.`
                        : ''}
                    </span>
                  ) : null}
                </>
              ) : (
                <span className="text-ink-2">None: the top items are created at the top of the area path</span>
              )}
            </dd>
          </dl>
        </section>
      )}
      {ready && (
        <section aria-labelledby="write-tiles-heading" className={part}>
          <h3 id="write-tiles-heading" className={heading}>
            <Upload className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            What will be written
          </h3>
          <div className={`grid gap-2 max-sm:grid-cols-1 ${tiles.length > 3 ? 'grid-cols-2' : 'grid-cols-3'}`} data-testid="write-tiles">
            {tiles.map((tile) => (
              <div key={tile.id} data-testid={`write-tile-${tile.id}`} className="min-w-0 [&>*]:h-full">
                <StatTile
                  value={tile.value.toLocaleString()}
                  icon={TILE_ICON[tile.id]}
                  label={tile.label}
                  caption={tile.caption}
                  tone={tile.tone === 'notice' ? 'warning' : tile.id === 'changed' && tile.value === 0 ? 'dim' : 'default'}
                />
              </div>
            ))}
          </div>
        </section>
      )}
      {ready && (
        <section aria-labelledby="write-notes-heading" className={part}>
          <h3 id="write-notes-heading" className={heading}>
            <Info className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            Notes
          </h3>
          <ul className="flex flex-col gap-1 text-xs" data-testid="write-breakdown">
            {summaryLines.map((line) => (
              <li key={line.id} className={line.tone === 'notice' ? 'text-warning-ink' : 'text-ink-2'}>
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
        </section>
      )}
        </div>
        <div className="flex min-w-0 flex-col gap-4" data-testid="write-column-changes">
      {(existingLine || existingChanges.length > 0) && (
        <section
          aria-labelledby="write-existing-heading"
          className="flex flex-col gap-2 rounded-md border border-warning-border bg-warning-soft p-3 text-warning-ink"
          data-testid="write-existing"
        >
          <h3 id="write-existing-heading" className="flex items-center gap-1.5 text-xs font-semibold">
            <TriangleAlert className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            Existing items that change
          </h3>
          {existingLine && <p>{existingLine.text}</p>}
          {existingChanges.length > 0 && (
            <ul className="flex flex-col divide-y divide-warning-border">
              {existingChanges.map((change) => (
                <li key={change.adoId} data-testid={`write-existing-${change.adoId}`} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 py-2 first:pt-0 last:pb-0">
                  <span className="font-mono text-xs">#{change.adoId}</span>
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    {change.title && <p className="font-semibold text-ink-1">{change.title}</p>}
                    {/* One row per change, each with the glyph of what it is (a link, an edit) and a line above it, so none runs into the next. */}
                    <ul className="mt-1 flex flex-col">
                      {change.links.map((link) => (
                        <li key={link.fromLocalId + link.referenceName} className="flex gap-2 border-t border-warning-border/60 py-1.5 first:border-t-0 first:pt-0">
                          <Link2 className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden="true" />
                          <span className="min-w-0">
                            New &ldquo;{isAffects(link.referenceName) ? 'Affected by' : 'Linked'}&rdquo; link from {link.fromTitle}
                          </span>
                        </li>
                      ))}
                      {change.fillCustomerId && (
                        <li className="flex gap-2 border-t border-warning-border/60 py-1.5 first:border-t-0 first:pt-0">
                          <Pencil className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden="true" />
                          <span className="min-w-0">
                            Customer ID filled with <span className="font-mono text-xs">{change.fillCustomerId}</span> (empty now)
                          </span>
                        </li>
                      )}
                    </ul>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {/* Before the review state is known, the warnings still say what is open (they are counted from the page, not the preview). */}
      {checks.length > 0 && (
        <section aria-labelledby="write-checks-heading" className={part} data-testid="write-checks">
          <h3 id="write-checks-heading" className={heading}>
            <ListChecks className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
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
      </div>
    </div>
  );
}
