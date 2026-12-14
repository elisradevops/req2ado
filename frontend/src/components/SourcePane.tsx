import { useEffect, useState } from 'react';
import { getEntrySource, type EntrySource } from '../api/jobs';
import { LABEL_MICRO } from '../utils/labelMicro';
import { cn } from '../lib/cn';
import type { DryRunDiffEntry } from './DiffTree';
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
  const key = jobId && entry.sourceRef ? `${jobId}\u0000${entry.localId}` : null;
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
// A long quote is clamped to ten lines with a button while the columns are stacked; in two columns it runs on and scrolls with the page.
export function SourcePane({ entry }: { entry: DryRunDiffEntry; jobId?: string }): React.ReactElement {
  // Where the item is in the file: the file, the section and the pages. The quote is not repeated here (owner decision, 2026-12-13: it
  // overloaded the dialog); the Proposed text beside it is what lands in Azure DevOps.
  return (
    <section aria-labelledby={`source-${entry.localId}`} className="flex min-w-0 flex-col gap-2 @4xl:border-s @4xl:border-hairline @4xl:ps-6">
      <h3 id={`source-${entry.localId}`} className={cn(LABEL_MICRO, 'text-ink-2')}>
        Source
      </h3>
      {entry.sourceRef ? (
        <SourceProvenance sourceRef={entry.sourceRef} showScoringNote={false} />
      ) : (
        <p className="text-xs text-ink-3">No source location recorded.</p>
      )}
    </section>
  );
}
