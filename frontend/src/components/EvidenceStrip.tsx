import { categoryLabel, weakestCategory } from '../utils/qualityCategories';
import { failedCategoriesOf, isCheckGraded, isNotCreated, isScoredType } from '../utils/diffFlagging';
import type { DryRunDiffEntry } from './DiffTree';
import { SourceProvenance } from './SourceProvenance';
import { Disclosure } from '../ui/Disclosure';
import { clampScore } from './QualityGauge';
import { QualityRow } from './QualityRow';
import { COMPLETENESS } from './ConditionMeter';
import type { KbCitation } from './KbCitationChips';
import { SOURCE_KIND_LABEL, useEntrySource } from './SourcePane';
import { Skeleton, useSkeletonCrossfade } from '../ui/Skeleton';
import { cn } from '../lib/cn';

// What a reviewer needs to judge an item without leaving the dialog: where it came from, which
// KB documents informed its score, and where it scored worst. Shown for every item, clean ones
// included. Whether an item is scored, or its scores are stale, is the details pane's to say, so
// the strip stays silent about both in its own text. The wording-only scoring note describes a score,
// so it needs a fresh one: a SURVEY "create" Requirement with a score that is not stale, with or without
// a source location (the weakest-area row likewise needs fresh category scores). Only offsets are stored with an item, so with a jobId the
// strip asks the server to read the wording again from the job's kept upload and quotes it; when there is none (no kept original, no span of
// its own, a failed read) it says where the original wording is instead of implying an excerpt. Every free-text block carries dir="auto" and
// inline names sit in <bdi>, so Hebrew content does not reorder the surrounding English.
export function EvidenceStrip({
  entry,
  jobId,
  jobMode,
  kbCitations,
  collapsible = false,
  quality,
  sourceInPane = false,
  actions,
  openQualityRequest = 0,
}: {
  entry: DryRunDiffEntry;
  // The item's job: with it, the strip quotes the item's original wording (GET /jobs/:id/diff/:localId/source). Without it, the plain line.
  jobId?: string;
  jobMode?: 'baseline' | 'survey' | null;
  kbCitations?: KbCitation[];
  // The item dialog: the file, the location and the source line stay in view; the weakest area, the scoring note and the KB references
  // fold into one closed "How this was scored" disclosure (one level, nothing nested), so they do not push the requirement text down.
  collapsible?: boolean;
  // The item's Quality panel (gauge, score explanation, grounding line), folded into the same disclosure after the weakest area. Its
  // actions that change state (Re-check quality, Score this item) are the caller's to keep outside, in view.
  quality?: React.ReactNode;
  // The dialog shows the location in its own Source column (SourcePane), so the collapsible strip keeps only the quality row.
  sourceInPane?: boolean;
  // The item dialog's score actions (Not scored yet / Score this item, Re-check, Try again), drawn on the quality row.
  actions?: React.ReactNode;
  // The issue list's "Show" (a counter): opens the quality details.
  openQualityRequest?: number;
}): React.ReactElement | null {
  // Only Requirements are scored: an Epic or Feature never names a weakest area, whatever its stored data holds.
  // Every criterion at its maximum has no weakest area (owner finding 2026-12-13: "Weakest area: …, 100 of 100" read as a problem).
  // Graded by KB conditions, the item names the categories that fail instead (owner rules 2026-12-15: every category a percentage).
  const checkGraded = isCheckGraded(entry);
  const failed = failedCategoriesOf(entry).map((name) => categoryLabel(name));
  const graded = Math.max(failed.length, Object.keys(entry.qualityCategoryScores ?? {}).filter((key) => key !== COMPLETENESS).length);
  const weakest =
    entry.qualityStale || !isScoredType(entry.type) || checkGraded ? null : weakestCategory(entry.qualityCategoryScores, entry.qualityCategoryChecklist, 100);
  // Knowledge-base references explain a score, so an unscored Epic or Feature has none to show.
  const hasCitations = isScoredType(entry.type) && !!kbCitations && kbCitations.length > 0;
  const noteApplies = jobMode === 'survey' && entry.type === 'Requirement' && entry.action === 'create' &&
    entry.qualityScore != null &&
    !entry.qualityStale;

  const weakestRow = weakest ? (
    <div className="flex flex-col gap-0.5">
      <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-ink-2">
        <span className="font-semibold">Weakest area</span>
        {/* The punctuation is for screen readers only: without it the row is read as loose words and a number. */}
        <span className="sr-only">: </span>
        <span dir="auto" className="font-medium text-ink-1">{categoryLabel(weakest.key)}</span>
        <span className="sr-only">, </span>
        <span className="tabular-nums text-ink-1">
          {weakest.score} <span className="text-ink-3">of 100</span>
        </span>
      </p>
      {weakest.checklistText && (
        <p dir="auto" className="max-w-[68ch] text-xs text-ink-2">
          {'“'}
          {weakest.checklistText}
          {'”'}
        </p>
      )}
    </div>
  ) : null;

  // The Source column fetches the wording itself; fetching it here too would send every request twice.
  // A Requirement in the dialog shows its quote in the Source column (owner decision, 2026-12-21, reversing 2026-12-13), which fetches it; the strip
  // does not fetch it a second time.
  const source = useEntrySource(sourceInPane || (collapsible && isScoredType(entry.type)) ? undefined : jobId, entry);
  const sourceFade = useSkeletonCrossfade(source === undefined);
  let sourceLine: React.ReactNode = null;
  if (entry.sourceRef && source === undefined) {
    // Two text lines' worth of space, drawn only after the shared skeleton delay: a fast answer shows nothing, then the quote.
    sourceLine = (
      <div data-testid="source-wording-loading" role="status" aria-busy="true" className="flex max-w-[68ch] flex-col gap-1.5 py-0.5">
        <span className="sr-only">Loading the source wording…</span>
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    );
  } else if (entry.sourceRef && source) {
    sourceLine = (
      <figure className={cn('flex flex-col gap-1', sourceFade)}>
        <figcaption className="text-xs text-ink-3">{SOURCE_KIND_LABEL[source.kind]}</figcaption>
        <blockquote dir="auto" className="max-w-[68ch] whitespace-pre-line border-s-2 border-hairline ps-3 text-sm text-ink-1">
          {source.text}
        </blockquote>
        {source.truncated && <p className="text-xs text-ink-3">Shortened.</p>}
      </figure>
    );
  } else if (entry.sourceRef) {
    sourceLine = <p className="text-xs text-ink-3">The original wording is in the source file, at the location above.</p>;
  }

  // A Requirement in the item dialog: its quality is one row with the score, its band and the weakest area, and Details for the rest
  // (owner decision, 2026-12-13). The location stays above it when the dialog has no Source column for it.
  if (collapsible && isScoredType(entry.type)) {
    const why = (noteApplies || hasCitations || weakest?.checklistText || quality) && (
      <>
        {weakest?.checklistText && (
          <p dir="auto" className="max-w-[68ch] text-xs text-ink-2">
            <span className="font-semibold">Weakest area: </span>
            {'“'}
            {weakest.checklistText}
            {'”'}
          </p>
        )}
        {quality}
        {(noteApplies || hasCitations) && <SourceProvenance sourceRef={null} showScoringNote={noteApplies} kbCitations={kbCitations} />}
      </>
    );
    const row = (
      <QualityRow
        itemKey={entry.localId}
        score={entry.qualityScore}
        stale={!!entry.qualityStale}
        weakest={weakest ? { label: categoryLabel(weakest.key).replace(/[.。]$/, ''), score: weakest.score } : null}
        conditions={checkGraded ? { failed, graded } : null}
        actions={actions}
        details={why || undefined}
        openRequest={openQualityRequest}
      />
    );
    // An item the write will not create (a skipped duplicate, a reused one) shows no quality: its wording is never written.
    const shownRow = isNotCreated(entry) ? null : row;
    if (sourceInPane) return shownRow;
    return (
      <>
        <section aria-label="Evidence" className="flex flex-col gap-2 text-sm">
          {entry.sourceRef ? <SourceProvenance sourceRef={entry.sourceRef} showScoringNote={false} /> : <p className="text-xs text-ink-3">No source location recorded.</p>}
        </section>
        {shownRow}
      </>
    );
  }

  if (collapsible) {
    const hasWhy = !!weakest || hasCitations || noteApplies || !!quality;
    // The closed line is the item's quality summary, read without opening it: the score (marked when it predates an edit) and the weakest
    // area. It is the score alone: warnings stay in the issues list and the reviewed state in the footer, each said once, apart.
    const summaryParts: string[] = [];
    if (quality && entry.qualityScore != null) {
      const value = checkGraded ? `${Math.round(clampScore(entry.qualityScore))}%` : `${clampScore(entry.qualityScore)}/100`;
      summaryParts.push(`Quality ${value}${entry.qualityStale ? ', scored before your last edit' : ''}`);
    }
    if (checkGraded && failed.length > 0) summaryParts.push(`Fails: ${failed.join(', ')}`);
    if (weakest) summaryParts.push(`Weakest area: ${categoryLabel(weakest.key).replace(/[.。]$/, '')}, ${weakest.score}/100`);
    if (sourceInPane && !hasWhy) return null;
    return (
      <section aria-label="Evidence" className="flex flex-col gap-2 rounded-sm border border-hairline bg-surface-alt p-3 text-sm">
        {!sourceInPane && entry.sourceRef && <SourceProvenance sourceRef={entry.sourceRef} showScoringNote={false} />}
        {!sourceInPane && !entry.sourceRef && <p className="text-xs text-ink-3">No source location recorded.</p>}
        {/* An Epic or Feature is written from a whole section, so its quote can be pages long: it is there to open, not to read first. */}
        {!sourceInPane && sourceLine && (isScoredType(entry.type) ? sourceLine : <Disclosure title="Section text" className="bg-surface"><div className="p-2.5">{sourceLine}</div></Disclosure>)}
        {hasWhy && (
          <Disclosure
            title="How this was scored"
            summary={summaryParts.length > 0 ? <span dir="auto">{summaryParts.join(' · ')}</span> : undefined}
            className="bg-surface"
          >
            {(noteApplies || hasCitations) && <SourceProvenance sourceRef={null} showScoringNote={noteApplies} kbCitations={kbCitations} />}
            {weakestRow}
            {quality}
          </Disclosure>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Evidence" className="flex flex-col gap-2 border-b border-hairline bg-surface-alt px-5 py-3 text-sm">
      {(entry.sourceRef || hasCitations || noteApplies) && (
        <SourceProvenance sourceRef={entry.sourceRef} showScoringNote={noteApplies} kbCitations={kbCitations} />
      )}
      {!entry.sourceRef && <p className="text-xs text-ink-3">No source location recorded.</p>}
      {weakestRow}
      {sourceLine}
    </section>
  );
}
