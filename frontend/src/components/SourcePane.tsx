import { useEffect, useState } from 'react';
import { getEntrySource, type EntrySource } from '../api/jobs';
import { LABEL_MICRO } from '../utils/labelMicro';
import { cn } from '../lib/cn';
import type { DryRunDiffEntry } from './DiffTree';
import { Skeleton, useSkeletonCrossfade } from '../ui/Skeleton';
import { SourceProvenance } from './SourceProvenance';

export const SOURCE_KIND_LABEL: Record<'text' | 'table' | 'section', string> = {
  text: 'Source wording',
  table: 'From a table in the source',
  // A SURVEY item is written from its section, not copied from one sentence of it.
  section: 'Written from this part of the source',
};

// The item's original wording, fetched when the dialog shows the item. undefined while loading, null when there is none to show
// (unavailable, or the request failed). Keyed by job and item: when J/K moves on before an answer arrives, the late answer is
// dropped twice over (the effect's cleanup flag, and the key check), so item A's words never appear under item B.
export function useEntrySource(jobId: string | undefined, entry: DryRunDiffEntry): Extract<EntrySource, { text: string }> | null | undefined {
  // A spreadsheet item names its sheet and row, which is where to look: quoting its row (or the whole table) added nothing (owner, 2026-12-29).
  const key = jobId && entry.sourceRef && entry.sourceRef.row == null ? `${jobId}\u0000${entry.localId}` : null;
  const [answer, setAnswer] = useState<{ key: string; source: Extract<EntrySource, { text: string }> | null } | null>(null);
  useEffect(() => {
    if (!key || !jobId) return;
    const controller = new AbortController();
    let current = true;
    // Through a resolved promise, so even a synchronous throw lands in the failure branch and never breaks the dialog.
    Promise.resolve()
      .then(() => getEntrySource(jobId, entry.localId, controller.signal))
      .then(
        (source) => {
          if (current) setAnswer({ key, source: source && source.kind !== 'unavailable' ? source : null });
        },
        () => {
          if (current) setAnswer({ key, source: null });
        },
      );
    return () => {
      current = false;
      controller.abort();
    };
  }, [key, jobId, entry.localId]);
  if (!key) return null;
  return answer && answer.key === key ? answer.source : undefined;
}

// Letters and digits only, so "the same words" survives whitespace, punctuation and markdown marks, and nothing weaker passes.
const lettersOf = (text: string): string => text.replace(/<[^>]*>/g, ' ').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

// Whether the item's text is the source wording itself (BASELINE copies it, a table row included): the quote is then redundant, so one line says so.
export function isSameAsSource(description: string, source: { kind: string; text: string; truncated?: boolean }): boolean {
  if (source.truncated) return false;
  const wanted = lettersOf(description);
  if (wanted.length === 0) return false;
  if (source.kind === 'text') return lettersOf(source.text) === wanted;
  // A table row is quoted with its other cells (the ID, the parameter name); the item is the same as the source when one cell is its text.
  if (source.kind === 'table') return source.text.split('|').some((cell) => lettersOf(cell) === wanted);
  return false;
}

// The Source column of the item dialog (DESIGN.md §11.6): where the item came from and the original wording, beside the proposed text.
// Chosen from `entry.sourceRef`, which is known at once, never from the fetched quote, so the layout does not jump when J/K steps on.
// The wording is back in the column (owner decision, 2026-12-21, reversing 2026-12-13): the review queue tells the reviewer to check an item
// against its source, so the words are here, not only a page number. A long quote scrolls in its own box (no line clamp: WCAG 1.4.12).
export function SourcePane({ entry, jobId }: { entry: DryRunDiffEntry; jobId?: string }): React.ReactElement {
  const source = useEntrySource(jobId, entry);
  const fade = useSkeletonCrossfade(source === undefined);
  let wording: React.ReactNode = null;
  if (entry.sourceRef && source === undefined) {
    // Two text lines' worth of space, drawn only after the shared skeleton delay: a fast answer shows nothing, then the quote.
    wording = (
      <div data-testid="source-wording-loading" role="status" aria-busy="true" className="flex max-w-[68ch] flex-col gap-1.5 py-0.5">
        <span className="sr-only">Loading the source wording…</span>
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    );
  } else if (entry.sourceRef && source) {
    wording = isSameAsSource(entry.description ?? '', source) ? (
      <p data-testid="source-same-as-proposed" className="text-xs text-ink-3">
        The proposed text is the source wording.
      </p>
    ) : (
      <figure className={cn('flex flex-col gap-1', fade)}>
        <figcaption className="text-xs text-ink-3">{SOURCE_KIND_LABEL[source.kind]}</figcaption>
        <blockquote
          dir="auto"
          tabIndex={0}
          aria-label={SOURCE_KIND_LABEL[source.kind]}
          className="max-h-64 max-w-[68ch] overflow-y-auto whitespace-pre-line border-s-2 border-hairline ps-3 text-sm text-ink-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          {source.text}
        </blockquote>
        {source.truncated && <p className="text-xs text-ink-3">Shortened.</p>}
      </figure>
    );
  } else if (entry.sourceRef) {
    // No kept original, no span of its own, or a failed read: say where the words are instead of implying a quote.
    wording = <p className="text-xs text-ink-3">The original wording is in the source file, at the location above.</p>;
  }
  return (
    <section aria-labelledby={`source-${entry.localId}`} className="flex min-w-0 flex-col gap-2 @4xl:border-s @4xl:border-hairline @4xl:ps-6">
      <h3 id={`source-${entry.localId}`} className={cn(LABEL_MICRO, 'text-ink-2')}>
        Source
      </h3>
      {entry.sourceRef ? (
        <>
          <SourceProvenance sourceRef={entry.sourceRef} showScoringNote={false} />
          {wording}
        </>
      ) : (
        <p className="text-xs text-ink-3">No source location recorded.</p>
      )}
    </section>
  );
}
