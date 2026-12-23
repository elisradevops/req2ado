import { useEffect, useRef } from 'react';
import { ListChecks, Upload, X } from 'lucide-react';
import { Button } from '../ui/Button';
import { Tooltip } from '../ui/Tooltip';
import { AnimatedNumber } from '../ui/AnimatedNumber';

// DESIGN.md §5 / §11.3.6: the review's decisions, docked to the bottom edge of the review view and AFTER the tree in DOM and tab order, so a
// keyboard user meets the items before the button that writes them, and Write never scrolls out of view in a long tree. It carries the
// blocker count in text (linked to Write by aria-describedby), Reject beside Write (the counterpart decision, before it), and the one
// signal-yellow control on the page. A blocked Write stays focusable (`softDisabled`) and takes the reviewer to the first blocker.
export function WriteBar({
  blockedCount,
  blockedConflicts = 0,
  blockedConflictItems = 0,
  review,
  externalBlocker = null,
  onWrite,
  onReject,
  busy,
  canWriteToAdo,
  toCreateCount,
  skippedCount = 0,
  leftOutCount = 0,
  destination,
  parentSummary,
  topLevelCount,
  nothingToWrite = false,
  reviewedCount = 0,
  reviewableCount = 0,
}: {
  // Items still to decide before Write is available; 0 when the gate is open.
  blockedCount: number;
  // Confirmed conflicts still to acknowledge (one per conflict), and the items they cover: counted apart from the items above.
  blockedConflicts?: number;
  blockedConflictItems?: number;
  // The way into the review wizard (decision 10): "Start / Continue review · N to fix", and the next open step's title for "Next:" (owner,
  // 2026-12-23: the step, not an item). While an item or a conflict blocks the write there is no Write button: this is the way on.
  // Omitted when the review has no step (every item reused, say): no button.
  review?: { label: string; nextStepTitle: string | null; onOpen: () => void };
  // Blocker at the destination / external-parent boundary (e.g. the parent work item is not eligible or could not be read).
  externalBlocker?: { buttonLabel: string; reason: string } | null;
  onWrite: () => void;
  onReject: () => void;
  // A job-level mutation is in flight: both decisions wait for it.
  busy: boolean;
  canWriteToAdo: boolean;
  // What the write is made of, from the job as it stands: the new items it creates, the ones skipped as duplicates, the ones left out
  // (themselves or under an excluded parent), and the area path they go to. Omitted: no summary line. The button says the first number.
  toCreateCount?: number;
  skippedCount?: number;
  leftOutCount?: number;
  destination?: string;
  parentSummary?: string;
  // How many top-level items are included under the parent, when more than one: said apart from the destination so a long area path never cuts it off.
  topLevelCount?: number;
  // No new item is left to create (every one is excluded or already exists), from the diff as it stands. Said only when Write is otherwise
  // available. Write stays enabled: the Write dialog's server preview is the authority (it may still have links or figures to write).
  nothingToWrite?: boolean;
  // Review progress: the new items still in the write (reviewable) and how many are marked reviewed. Plain text, so it is read as a
  // number; not said when nothing is left to review.
  reviewedCount?: number;
  reviewableCount?: number;
}): React.ReactElement {
  const itemBlocked = blockedCount + blockedConflicts > 0;
  const blocked = itemBlocked || Boolean(externalBlocker);
  const showNothingToWrite = nothingToWrite && !blocked && canWriteToAdo;
  const showNext = itemBlocked && !externalBlocker && !!review?.nextStepTitle;
  const describedBy =
    [
      externalBlocker ? 'write-external-reason' : null,
      itemBlocked ? 'write-blocked-reason' : null,
      showNext ? 'write-next-step' : null,
      !canWriteToAdo ? 'write-ado-reason' : null,
      showNothingToWrite ? 'write-nothing-reason' : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  // Decision 10: the review button opens the wizard (a neutral outline, owner-approved 2026-12-17); Write, the one yellow control, sits beside
  // it once nothing blocks the write. A destination blocker keeps its own outline button in Write's place. Write's accessible name says where
  // the items go; the visible words stay part of it (WCAG 2.5.3).
  const reviewDescribedBy = [itemBlocked ? 'write-blocked-reason' : null, showNext ? 'write-next-step' : null].filter(Boolean).join(' ') || undefined;
  const writeLabel =
    toCreateCount === undefined ? 'Write to Azure DevOps' : `Write ${toCreateCount.toLocaleString()} ${toCreateCount === 1 ? 'item' : 'items'}`;
  const writeButton = externalBlocker ? (
    <span className="max-md:flex-1">
      <Button variant="outline" onClick={onWrite} aria-describedby={describedBy} disabled={busy} className="max-md:min-h-11 max-md:w-full">
        {externalBlocker.buttonLabel}
      </Button>
    </span>
  ) : itemBlocked ? null : (
    <span className="max-md:flex-1">
      <Button
        variant="cta"
        onClick={onWrite}
        aria-label={writeLabel === 'Write to Azure DevOps' ? undefined : `${writeLabel} to Azure DevOps`}
        aria-describedby={describedBy}
        disabled={busy || !canWriteToAdo}
        className="max-md:min-h-11 max-md:w-full"
      >
        <Upload className="h-3.5 w-3.5" />
        {writeLabel}
      </Button>
    </span>
  );
  // Its measured height, so a toast sits above it at every width (ToastProvider reads --dock-h); a toast never covers Approve or Reject.
  const dockRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty('--dock-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--dock-h');
    };
  }, []);
  return (
    // Its own panel at the end of the review (DESIGN.md §11.3.5): inset from the card above, bordered, with its own shadow. On a phone it clears the home indicator.
    // Sticky to the bottom of the screen (owner decision, 2026-11-25: the write bar ends the tree and stays in reach). Being positioned also keeps
    // its screen-reader text inside it: unpositioned, that absolute text sat at its place in the scrolled page and made the window scroll.
    <section
      ref={dockRef}
      aria-label="Review decision"
      data-dock
      className="sticky bottom-0 z-10 mx-2 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-md border border-hairline-strong bg-surface px-3.5 py-2.5 shadow-dock max-md:mx-0 max-md:mb-[env(safe-area-inset-bottom)] max-md:flex-col max-md:items-stretch md:mx-4"
    >
      {(toCreateCount !== undefined || blocked || !canWriteToAdo || showNothingToWrite) && (
        <div className="mr-auto flex min-w-0 flex-col gap-0.5 max-md:mr-0 max-md:w-full">
          {toCreateCount !== undefined && (
            <>
              <p className="text-xs font-semibold text-ink-1">
                {toCreateCount.toLocaleString()} to create
                {skippedCount > 0 ? ` · ${skippedCount.toLocaleString()} skipped` : ''}
                {leftOutCount > 0 ? ` · ${leftOutCount.toLocaleString()} left out` : ''}
                {reviewableCount > 0 && (
                  <span className="font-normal text-ink-2">{` · ${reviewedCount.toLocaleString()} of ${reviewableCount.toLocaleString()} reviewed`}</span>
                )}
              </p>
              {destination && (
                <p
                  className="flex min-w-0 gap-1 text-xs text-ink-2 max-md:flex-wrap max-md:break-words"
                  title={`${parentSummary ? `${destination} (${parentSummary})` : destination}${topLevelCount && topLevelCount > 1 ? ` · ${topLevelCount} top-level items` : ''}`}
                >
                  <span className="min-w-0 md:truncate">
                    to <bdi>{destination}</bdi>
                    {parentSummary && <span className="text-ink-3">{` · ${parentSummary}`}</span>}
                  </span>
                  {topLevelCount !== undefined && topLevelCount > 1 && (
                    <span className="flex-none whitespace-nowrap text-ink-3" data-testid="write-top-level-count">
                      {`· ${topLevelCount} top-level items`}
                    </span>
                  )}
                </p>
              )}
            </>
          )}
          {externalBlocker && (
            <p id="write-external-reason" className="text-xs text-warning-ink">
              {externalBlocker.reason}
            </p>
          )}
          {itemBlocked && (
            // The count ticks to its new value as items are decided (research #2); the sentence is the text equivalent, and number-flow
            // snaps under reduced motion.
            <p id="write-blocked-reason" className="text-xs text-danger">
              {blockedCount > 0 && (
                <>
                  <AnimatedNumber value={blockedCount} /> {blockedCount === 1 ? 'item' : 'items'} to fix
                </>
              )}
              {blockedCount > 0 && blockedConflicts > 0 && ' and '}
              {blockedConflicts > 0 && (
                <>
                  <AnimatedNumber value={blockedConflicts} /> {blockedConflicts === 1 ? 'conflict' : 'conflicts'} to acknowledge
                  {blockedConflictItems > 0 && ` (${blockedConflictItems.toLocaleString()} ${blockedConflictItems === 1 ? 'item' : 'items'})`}
                </>
              )}{' '}
              before writing
            </p>
          )}
          {showNext && (
            <p id="write-next-step" className="min-w-0 text-xs text-ink-2 max-md:break-words md:truncate" title={review?.nextStepTitle ?? undefined}>
              Next: <span className="font-medium text-ink-1">{review?.nextStepTitle}</span>
            </p>
          )}
          {!canWriteToAdo && (
            // In text, not only a hover tooltip: a phone has no hover, and the reason Write is unavailable must be readable.
            <p id="write-ado-reason" className="text-xs text-ink-2">
              Sign in with an Azure DevOps org URL and PAT to write
            </p>
          )}
          {showNothingToWrite && (
            <p id="write-nothing-reason" className="text-xs text-ink-2">
              Nothing left to write: every item is excluded or already exists.
            </p>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 max-md:w-full">
        <Button variant="dangerGhost" onClick={onReject} disabled={busy} className="max-md:min-h-11">
          <X className="h-3.5 w-3.5" />
          Reject
        </Button>
        {review && (
        <span className="max-md:flex-1">
          <Button variant="outline" onClick={review.onOpen} aria-describedby={reviewDescribedBy} className="max-md:min-h-11 max-md:w-full">
            <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
            {review.label}
          </Button>
        </span>
        )}
        {canWriteToAdo && !blocked ? <Tooltip content="Write the reviewed items to Azure DevOps">{writeButton}</Tooltip> : writeButton}
      </div>
    </section>
  );
}
