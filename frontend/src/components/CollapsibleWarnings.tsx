import { BELOW_MD, useMediaQuery } from '../hooks/useMediaQuery';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react';
import { cn } from '../lib/cn';
import { buildWorkItemUrl } from '../utils/adoLinks';
import type { WarningRecord } from '../utils/warnings';
import {
  GROUP_META,
  GROUP_ORDER,
  SEVERITY_LABEL,
  buildKindGroups,
  kindGroupCount,
  kindProgress,
  retryableEnhancementBatches,
  warningRecordText,
  kbConflictLines,
  type RetryablePass,
  type WarningGroup,
  type WarningKindGroup,
} from '../utils/warningKinds';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '../ui/Accordion';
import { Button } from '../ui/Button';
import { ProgressBar } from '../ui/ProgressBar';
import { AnimatedNumber } from '../ui/AnimatedNumber';
import { DoneChip } from '../ui/DoneChip';

const GROUP_HEAD_CLASS: Record<WarningGroup, string> = {
  fix: 'bg-danger-soft text-danger-ink',
  review: 'bg-warning-soft text-warning-ink',
  info: 'bg-surface-sunken text-ink-2',
};

// A kind with this many affected items or fewer lists them inside its
// details (so each can be opened, and linked to Azure DevOps when it already
// exists there). Larger sets are worked through in the tree instead -- a
// list of 275 buttons was the problem this panel was redesigned to remove.
const INLINE_ITEM_LIMIT = 5;
const RAW_PREVIEW_LIMIT = 3;
const REVIEW_LABEL_MAX_CHARS = 40;

function truncateForLabel(text: string): string {
  return text.length > REVIEW_LABEL_MAX_CHARS ? `${text.slice(0, REVIEW_LABEL_MAX_CHARS - 1)}…` : text;
}

function pluralize(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

// SURVEY's integrity warnings can run into the dozens (and one kind can
// cover hundreds of items). Grouped by what the reviewer has to DO about
// them -- fix / review / for your information -- with one compact row per
// kind. Affected items are worked through in the tree (onFocusKind filters
// it), not listed here; see DESIGN.md §11.3.3.
export function CollapsibleWarnings({
  warnings,
  onFocusKind,
  focusedKind,
  reviewedIds,
  leftOutIds,
  onAcknowledge,
  onRetryEnhancement,
  onCancelRetry,
  retryProgress,
  onJumpToNode,
  adoIdByLocalId,
  titleByLocalId,
  orgUrl,
  project,
  gateCount,
  fixGroupTitle,
  readOnly,
  foldable,
  openRequest,
}: {
  warnings: WarningRecord[];
  // Filters the proposed tree to a kind's affected items. Omitted: rows
  // show no tree button.
  onFocusKind?: (kind: string, nodeIds: string[], label: string) => void;
  focusedKind?: string | null;
  // localIds the reviewer has marked reviewed -- drives each kind's
  // progress ("28 of 80 reviewed") and its Done state.
  reviewedIds?: ReadonlySet<string>;
  // Items left out of the write: what decides a confirmed conflict besides its acknowledgement (see kindProgress).
  leftOutIds?: ReadonlySet<string>;
  // Marks a kind's warnings handled -- all its records, or only those whose
  // raw text is in `raws`. Omitted (job no longer awaiting review): no
  // marking controls are shown, progress stays visible.
  onAcknowledge?: (kind: string, raws: string[] | undefined, acknowledged: boolean) => void;
  // Re-runs a failed enhancement pass for just the affected items. The
  // caller owns the batching and the loop. Omitted (job no longer awaiting
  // review): no Retry button.
  onRetryEnhancement?: (kind: string, batches: { pass: RetryablePass; localIds: string[] }[]) => void;
  onCancelRetry?: () => void;
  // Set while a retry is running: which kind, and how many of its items are done.
  retryProgress?: { kind: string; done: number; total: number } | null;
  // Opens one item's details dialog. Used for the small inline item list.
  onJumpToNode?: (localId: string) => void;
  // localId -> existing Azure DevOps id (dedup_skip/reuse entries only).
  // A warning's nodeIds are internal to THIS run and mean nothing outside
  // the app, so an item that already exists in ADO gets a real deep link.
  adoIdByLocalId?: Record<string, number>;
  titleByLocalId?: Record<string, string>;
  orgUrl?: string | null;
  project?: string | null;
  // How many warning types still need the reviewer before approving. Shown as the card's own first line, so the gate is said once, here,
  // rather than in a banner above a card that says it again.
  gateCount?: number;
  // Replaces the fix group's heading when nothing is left to fix before confirming (a finished job).
  fixGroupTitle?: string;
  // The job is no longer awaiting review: a record of what was flagged at write time. No review counters, no Done chip, "Show in tree".
  readOnly?: boolean;
  // The card folds to its header line (the gate sentence and the summary), closed to begin with, so the proposed items come first (DESIGN.md §11.3.5).
  foldable?: boolean;
  // Programmatically opens the foldable card (e.g. when clicking a blocked Write button jumps directly to #integrity-warnings).
  openRequest?: number;
}): React.ReactElement | null {
  const kindGroups = useMemo(() => buildKindGroups(warnings), [warnings]);
  const hasActionable = kindGroups.some((entry) => entry.group !== 'info');
  const [openKind, setOpenKind] = useState('');
  const [cardOpen, setCardOpen] = useState(false);
  useEffect(() => {
    if (openRequest && openRequest > 0) setCardOpen(true);
  }, [openRequest]);
  // Below md the card starts folded to its group headings, so a phone reaches the diff tree without scrolling past every row; each heading shows
  // its count and opens its rows. At md and up "Fix before confirming" and "Review" start open as before. For your information always starts
  // collapsed: there is nothing to do there, so even when it is all there is it must not push the work down.
  const narrow = useMediaQuery(BELOW_MD);
  // Only what the reader has toggled is stored; every other group's default is derived here, so warnings that arrive after mount and a
  // breakpoint change both get the right default.
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  // Informational warnings have nothing to do, with one exception: a failed enhancement the reviewer can retry. That action must not
  // sit hidden inside a closed group, so such a group starts open.
  const infoHasRetry =
    !!onRetryEnhancement && kindGroups.some((entry) => entry.group === 'info' && retryableEnhancementBatches(entry).length > 0);
  const isGroupOpen = (group: string): boolean => openGroups[group] ?? (group === 'info' ? infoHasRetry : !narrow);

  if (kindGroups.length === 0) return null;

  // What is still open: a fix or review kind the reviewer has finished (every item reviewed or excluded, or the kind accepted) is not
  // counted, so the line agrees with the rows, the chips and the Write gate. Information kinds are never "open", so they all count.
  const summary = GROUP_ORDER.map((group) => ({
    group,
    count: kindGroups.filter((entry) => entry.group === group && (group === 'info' || !kindProgress(entry, reviewedIds, leftOutIds).complete)).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ group, count }) =>
      group === 'fix' ? `${count} to fix` : group === 'review' ? `${count} to review` : `${count} for your information`,
    )
    .join(', ');

  return (
    <section aria-label="Integrity warnings" className="overflow-hidden rounded-sm border border-hairline bg-surface">
      {foldable ? (
        <button
          type="button"
          onClick={() => setCardOpen((open) => !open)}
          aria-expanded={cardOpen}
          className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3.5 py-2 text-left"
        >
          {cardOpen ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 flex-none self-center" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 flex-none self-center" />}
          <h2 className="text-sm font-semibold text-ink-1">Integrity warnings</h2>
          {gateCount != null && gateCount > 0 && (
            <span data-testid="approval-gate" role="status" className="flex items-center gap-1.5 text-sm font-medium text-warning-ink">
              <TriangleAlert aria-hidden="true" className="h-3.5 w-3.5 flex-none" />
              <span><AnimatedNumber value={gateCount} /> warning{gateCount === 1 ? '' : 's'} need{gateCount === 1 ? 's' : ''} your attention before you write.</span>
            </span>
          )}
          <span className="ml-auto text-xs text-ink-3">{summary}</span>
        </button>
      ) : (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-hairline px-3.5 py-2">
        <h2 className="text-sm font-semibold text-ink-1">Integrity warnings</h2>
        {gateCount != null && gateCount > 0 && (
          <p data-testid="approval-gate" role="status" className="flex items-center gap-1.5 text-sm font-medium text-warning-ink">
            <TriangleAlert aria-hidden="true" className="h-3.5 w-3.5 flex-none" />
            <span><AnimatedNumber value={gateCount} /> warning{gateCount === 1 ? '' : 's'} need{gateCount === 1 ? 's' : ''} your attention before you write.</span>
          </p>
        )}
        <span className="ml-auto text-xs text-ink-3">{summary}</span>
      </div>
      )}
      {(!foldable || cardOpen) && (
      <Accordion value={openKind} onValueChange={setOpenKind}>
        {GROUP_ORDER.map((group) => {
          const entries = kindGroups.filter((entry) => entry.group === group);
          if (entries.length === 0) return null;
          // The heading counts what is still open, as the summary line and the Write footer do; finished kinds stay listed as Done.
          const openCount =
            group === 'info' ? entries.length : entries.filter((entry) => !kindProgress(entry, reviewedIds, leftOutIds).complete).length;
          const doneCount = entries.length - openCount;
          const headCount = doneCount > 0 ? `${openCount} open, ${doneCount} done` : `${openCount}`;
          const { line } = GROUP_META[group];
          const title = group === 'fix' && fixGroupTitle ? fixGroupTitle : GROUP_META[group].title;
          const collapsible = group === 'info' || narrow;
          const open = !collapsible || isGroupOpen(group);
          return (
            <div key={group} className="border-b border-hairline last:border-b-0">
              {collapsible ? (
                <button
                  type="button"
                  onClick={() => setOpenGroups((prev) => ({ ...prev, [group]: !isGroupOpen(group) }))}
                  aria-expanded={open}
                  className={cn('flex w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3.5 py-2 text-left text-xs', GROUP_HEAD_CLASS[group])}
                >
                  {open ? <ChevronDown className="h-3.5 w-3.5 flex-none" /> : <ChevronRight className="h-3.5 w-3.5 flex-none" />}
                  <span className="font-semibold">
                    {title} ({headCount})
                  </span>
                  <span className="opacity-85">{line}</span>
                </button>
              ) : (
                <div className={cn('flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 px-3.5 py-2 text-xs', GROUP_HEAD_CLASS[group])}>
                  <span className="font-semibold">
                    {title} ({headCount})
                  </span>
                  <span className="opacity-85">{line}</span>
                </div>
              )}
              {open &&
                entries.map((entry) => (
                  <KindRow
                    key={entry.kind}
                    entry={entry}
                    focused={focusedKind === entry.kind}
                    reviewedIds={reviewedIds}
                    leftOutIds={leftOutIds}
                    onAcknowledge={onAcknowledge}
                    onRetryEnhancement={onRetryEnhancement}
                    onCancelRetry={onCancelRetry}
                    retryProgress={retryProgress}
                    onFocusKind={onFocusKind}
                    onJumpToNode={onJumpToNode}
                    adoIdByLocalId={adoIdByLocalId}
                    titleByLocalId={titleByLocalId}
                    orgUrl={orgUrl}
                    project={project}
                    readOnly={readOnly}
                  />
                ))}
            </div>
          );
        })}
      </Accordion>
      )}
    </section>
  );
}

function KindRow({
  entry,
  focused,
  reviewedIds,
  leftOutIds,
  onAcknowledge,
  onRetryEnhancement,
  onCancelRetry,
  retryProgress,
  onFocusKind,
  onJumpToNode,
  adoIdByLocalId,
  titleByLocalId,
  orgUrl,
  project,
  readOnly,
}: {
  entry: WarningKindGroup;
  focused: boolean;
  reviewedIds?: ReadonlySet<string>;
  // Items left out of the write: what decides a confirmed conflict besides its acknowledgement (see kindProgress).
  leftOutIds?: ReadonlySet<string>;
  onAcknowledge?: (kind: string, raws: string[] | undefined, acknowledged: boolean) => void;
  onRetryEnhancement?: (kind: string, batches: { pass: RetryablePass; localIds: string[] }[]) => void;
  onCancelRetry?: () => void;
  retryProgress?: { kind: string; done: number; total: number } | null;
  onFocusKind?: (kind: string, nodeIds: string[], label: string) => void;
  onJumpToNode?: (localId: string) => void;
  adoIdByLocalId?: Record<string, number>;
  titleByLocalId?: Record<string, string>;
  orgUrl?: string | null;
  project?: string | null;
  readOnly?: boolean;
}): React.ReactElement {
  const { meta } = entry;
  const { count, label } = kindGroupCount(entry);
  const canFocus = !!onFocusKind && entry.nodeIds.length > 0;
  const progress = kindProgress(entry, reviewedIds, leftOutIds);
  // A kind that is Done has nothing left to fix or review: the button only shows where its items are.
  const actionLabel = readOnly || progress.complete ? 'Show in tree' : (meta.actionLabel ?? GROUP_META[entry.group].actionLabel);
  const showProgress = !readOnly && progress.trackable && progress.total > 1 && !progress.complete;
  const retryBatches = onRetryEnhancement ? retryableEnhancementBatches(entry) : [];
  const retrying = retryProgress?.kind === entry.kind ? retryProgress : null;

  return (
    <AccordionItem value={entry.kind} className="hoverable-row grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3.5 py-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
      <AccordionTrigger>
        <span className={cn('block font-semibold', progress.complete ? 'text-ink-3' : 'text-ink-1')}>
          {meta.title}
          {progress.complete && !readOnly && <DoneChip className="ml-2" />}
        </span>
        <span className="text-xs text-ink-3">{meta.short}</span>
        {retrying && (
          <span className="mt-1.5 flex items-center gap-2 text-xs text-ink-3">
            <span className="w-20 flex-none">
              <ProgressBar value={(retrying.done / retrying.total) * 100} label={`Retry progress: ${meta.title}`} />
            </span>
            <span className="tabular-nums" role="status">
              Retrying: <AnimatedNumber value={retrying.done} /> of {retrying.total.toLocaleString()}
            </span>
          </span>
        )}
        {showProgress && (
          <span className="ml-3 inline-flex items-center gap-2 align-middle text-xs text-ink-3">
            <span className="w-20 flex-none">
              <ProgressBar value={(progress.reviewed / progress.total) * 100} label={`Review progress: ${meta.title}`} />
            </span>
            <span className="tabular-nums">
              <AnimatedNumber value={progress.reviewed} /> of {progress.total.toLocaleString()} reviewed
            </span>
          </span>
        )}
      </AccordionTrigger>
      <span className="text-right text-xs tabular-nums text-ink-2">
        {count.toLocaleString()} {label}
      </span>
      {(canFocus || retryBatches.length > 0) && (
        <span className="col-span-2 flex flex-wrap items-center gap-2 justify-self-start sm:col-span-1 sm:justify-self-end">
          {retryBatches.length > 0 &&
            (retrying ? (
              <Button size="sm" variant="ghost" onClick={onCancelRetry}>
                Stop
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={!!retryProgress}
                onClick={() => onRetryEnhancement?.(entry.kind, retryBatches)}
              >
                Retry enhancement
              </Button>
            ))}
          {canFocus && (
            <Button
              size="sm"
              variant="outline"
              aria-pressed={focused}
              onClick={() => onFocusKind(entry.kind, entry.nodeIds, meta.title)}
            >
              {actionLabel}
            </Button>
          )}
        </span>
      )}
      {!canFocus && progress.trackable && onAcknowledge && (
        // No tree to work through: the reviewer just says it's handled.
        // Offered for a completed kind only to undo an acknowledgement that
        // was actually made (not one completed through item reviews).
        <>
          {/* A Fix kind with several notices is decided notice by notice (the per-notice control in the details): one click for
              all of them would be the bulk approval §11.3.6 rules out. A single notice, and every other group, keeps it. */}
          {!progress.complete && !(entry.group === 'fix' && entry.records.length > 1) && (
            <Button
              size="sm"
              variant="outline"
              className="col-span-2 justify-self-start sm:col-span-1"
              onClick={() => onAcknowledge(entry.kind, undefined, true)}
            >
              Mark handled
            </Button>
          )}
          {progress.complete && progress.allAcknowledged && (
            <Button
              size="sm"
              variant="ghost"
              className="col-span-2 justify-self-start sm:col-span-1"
              onClick={() => onAcknowledge(entry.kind, undefined, false)}
            >
              Undo
            </Button>
          )}
        </>
      )}
      {entry.group === 'fix' && meta.ackPolicy === 'acknowledge' && meta.countedAckLabel && progress.trackable && onAcknowledge && (
        // A confirmed conflict is cleared on purpose: the reviewer acknowledges the open findings, counted, and both items are written as
        // they are; or leaves one item out. Marking items reviewed does not clear it. On the audit trail; can be taken back.
        <span className="col-span-2 justify-self-start sm:col-span-1">
          {progress.allAcknowledged ? (
            <Button size="sm" variant="ghost" onClick={() => onAcknowledge(entry.kind, undefined, false)}>
              Undo acknowledgement
            </Button>
          ) : !progress.complete ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onAcknowledge(entry.kind, entry.records.filter((record) => record.acknowledged !== true).map((record) => record.raw), true)}
            >
              Acknowledge {(progress.total - progress.reviewed).toLocaleString()} {(progress.total - progress.reviewed) === 1 ? meta.unit[0] : meta.unit[1]}, {meta.countedAckLabel}
            </Button>
          ) : null}
        </span>
      )}
      {entry.group === 'fix' && meta.ackPolicy === 'kind_counted' && meta.countedAckLabel && progress.trackable && onAcknowledge && (
        // The value is missing from the source (nothing to correct): one counted acknowledgement of the whole kind, never a per-item
        // approval. Written to the audit trail by the server's acknowledge route; can be taken back.
        <span className="col-span-2 justify-self-start sm:col-span-1">
          {progress.complete && progress.allAcknowledged ? (
            <Button size="sm" variant="ghost" onClick={() => onAcknowledge(entry.kind, undefined, false)}>
              Undo acceptance
            </Button>
          ) : !progress.complete ? (
            <Button size="sm" variant="outline" onClick={() => onAcknowledge(entry.kind, undefined, true)}>
              Accept {(progress.total - progress.reviewed).toLocaleString()} {meta.countedAckLabel}
            </Button>
          ) : null}
        </span>
      )}
      <AccordionContent className="col-span-full">
        <KindDetails
          entry={entry}
          onAcknowledge={onAcknowledge}
          onJumpToNode={onJumpToNode}
          adoIdByLocalId={adoIdByLocalId}
          titleByLocalId={titleByLocalId}
          orgUrl={orgUrl}
          project={project}
        />
      </AccordionContent>
    </AccordionItem>
  );
}

function KindDetails({
  entry,
  onAcknowledge,
  onJumpToNode,
  adoIdByLocalId,
  titleByLocalId,
  orgUrl,
  project,
}: {
  entry: WarningKindGroup;
  onAcknowledge?: (kind: string, raws: string[] | undefined, acknowledged: boolean) => void;
  onJumpToNode?: (localId: string) => void;
  adoIdByLocalId?: Record<string, number>;
  titleByLocalId?: Record<string, string>;
  orgUrl?: string | null;
  project?: string | null;
}): React.ReactElement {
  const { meta, records, nodeIds, severities } = entry;
  // Per-record marking: only for a trackable kind that tracks its own
  // records (no tree items) and has more than one to tell apart.
  const canAckRecords = !!onAcknowledge && entry.group !== 'info' && nodeIds.length === 0 && records.length > 1;
  const [showAllRaw, setShowAllRaw] = useState(false);
  const shownRecords = showAllRaw ? records : records.slice(0, RAW_PREVIEW_LIMIT);
  const hiddenCount = records.length - shownRecords.length;
  const inlineItems = nodeIds.length > 0 && nodeIds.length <= INLINE_ITEM_LIMIT ? nodeIds : [];

  return (
    <div className="flex flex-col gap-3 pb-1 pl-5.5 pt-2 text-sm">
      <dl className="grid max-w-[74ch] grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-[110px_minmax(0,1fr)]">
        <dt className="text-xs leading-5 text-ink-3">What it means</dt>
        <dd className="mb-1.5 sm:mb-0">{meta.means}</dd>
        <dt className="text-xs leading-5 text-ink-3">What to do</dt>
        <dd className="mb-1.5 sm:mb-0">{meta.todo}</dd>
        <dt className="text-xs leading-5 text-ink-3">Reported as</dt>
        <dd>{severities.map((severity) => SEVERITY_LABEL[severity]).join(', ')}</dd>
      </dl>

      <ul className="flex max-w-[74ch] flex-col gap-1.5">
        {shownRecords.map((record, index) => (
          <li key={index} className="flex items-start gap-2 border-l-2 border-hairline pl-2.5 text-ink-2">
            <span className={cn('min-w-0 flex-1', record.acknowledged && 'text-ink-3 line-through decoration-hairline-strong')}>
              {kbConflictLines(record).length > 0 ? (
                <>
                  {record.raw}
                  <ul aria-label="Overridden entries" className="mt-1 flex list-disc flex-col gap-0.5 pl-4">
                    {kbConflictLines(record).map((line) => (
                      <li key={line} dir="auto">
                        {line}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                warningRecordText(record)
              )}
              {record.legacy && <span className="ml-1.5 text-xs opacity-60">(from an older run)</span>}
            </span>
            {canAckRecords && (
              <Button
                size="sm"
                variant={record.acknowledged ? 'ghost' : 'outline'}
                className="flex-none"
                onClick={() => onAcknowledge(entry.kind, [record.raw], !record.acknowledged)}
              >
                {record.acknowledged ? 'Undo' : 'Fine as is'}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {records.length > RAW_PREVIEW_LIMIT && (
        <button
          type="button"
          onClick={() => setShowAllRaw((prev) => !prev)}
          className="w-fit text-xs font-medium text-accent hover:underline"
        >
          {showAllRaw ? 'Show fewer' : `Show ${hiddenCount} more ${pluralize(hiddenCount, 'notice')}`}
        </button>
      )}

      {inlineItems.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {inlineItems.map((localId, index) => {
            const adoId = adoIdByLocalId?.[localId];
            const itemTitle = titleByLocalId?.[localId];
            return (
              <li key={localId} className="flex flex-wrap items-center gap-2">
                {onJumpToNode && (
                  <Button size="sm" variant="outline" onClick={() => onJumpToNode(localId)}>
                    Open {itemTitle ? `"${truncateForLabel(itemTitle)}"` : `item ${index + 1}`}
                  </Button>
                )}
                {adoId != null && orgUrl && (
                  <a
                    href={buildWorkItemUrl(orgUrl, project, adoId)}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono text-xs text-accent hover:underline"
                  >
                    View work item #{adoId} in Azure DevOps ↗
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {entry.kind === 'external_reference' && (
        <Link
          to="/knowledge-base"
          className="w-fit rounded-sm border border-field-border bg-surface px-2.5 py-1 text-xs font-medium text-ink-1 hover:border-accent"
        >
          Add to knowledge base →
        </Link>
      )}
    </div>
  );
}
