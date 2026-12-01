import { useMemo } from 'react';
import { diffSideBySide, type DiffToken } from '../../lib/lcsDiff';
import type { ComparePayload } from '../../api/liveTypes';
import { compareSideLabel } from '../../utils/liveCopy';

// The two sides use one highlight for "this word differs": two requirements that
// disagree have no side that is the original. Colour is paired with bold and an
// underline, so it is never the only signal (DESIGN.md section 13). Text is
// rendered as React text, never as HTML.
function Side({
  tokens, label, name, where, title,
}: {
  tokens: DiffToken[];
  label: string;
  name: string;
  /** The headings above this item, when the outline knows them. */
  where?: string;
  /** The item's own title; null when it was not recorded (said so, never guessed). */
  title?: string | null;
}): React.ReactElement {
  return (
    <div role='group' aria-label={name} className='min-w-0 flex-1 rounded-md border border-hairline bg-surface p-3'>
      <div className='mb-1'>
        <p className='truncate text-meta text-ink-3' title={label}>
          {label}
        </p>
        {where && (
          <p className='truncate text-meta text-ink-3' title={where} data-testid='compare-where'>
            In: {where}
          </p>
        )}
        {title !== undefined && (
          <p className='truncate text-meta text-ink-2' title={title ?? undefined} data-testid='compare-title'>
            Title: {title ?? <span className='italic text-ink-3'>not recorded with the match</span>}
          </p>
        )}
      </div>
      <p className='whitespace-pre-wrap break-words text-xs text-ink-1'>
        {tokens.map((token, index) =>
          token.op === 'same' ? (
            <span key={index}>{token.text}</span>
          ) : (
            <mark
              key={index}
              className='rounded-sm bg-warning-soft px-0.5 font-semibold text-warning-ink underline decoration-warning underline-offset-2'
            >
              {token.text}
            </mark>
          ),
        )}
      </p>
    </div>
  );
}

const HEADLINE: Record<ComparePayload['kind'], string> = {
  conflict: 'These two statements may disagree',
  duplicate: 'This proposed item matches an existing work item',
};

// Which check produced the pair: the two are different findings with different consequences, never one "similarity" result.
const CHECK: Record<ComparePayload['kind'], string> = {
  conflict: 'Conflict check: two items of this document',
  duplicate: 'Duplicate check: against existing work items',
};

/** The share of identical words (or lines) in the two texts shown, as the side-by-side diff counted it. */
function overlapText(diff: ReturnType<typeof diffSideBySide>): string {
  if (diff.mode === 'plain') return 'not counted (text too long)';
  const percent = `${Math.round(diff.similarity * 100)}%`;
  return diff.mode === 'lines' ? `${percent} of lines` : percent;
}

export function ComparePair({
  compare,
  titleByRef,
  pathByRef,
}: {
  compare: ComparePayload;
  /** Headings from the document map, to name each side. */
  titleByRef?: ReadonlyMap<string, string>;
  /** The headings above each map item (see lib/outlinePaths), to say where each side sits. */
  pathByRef?: ReadonlyMap<string, string>;
}): React.ReactElement {
  const diff = useMemo(() => diffSideBySide(compare.a.text, compare.b.text), [compare.a.text, compare.b.text]);
  const differing = diff.left.filter((t) => t.op !== 'same').length + diff.right.filter((t) => t.op !== 'same').length;
  const left = compareSideLabel(compare.kind, 'a', compare.a.ref, titleByRef);
  const right = compareSideLabel(compare.kind, 'b', compare.b.ref, titleByRef);
  return (
    <section
      aria-label={HEADLINE[compare.kind]}
      className='flex flex-col gap-2 rounded-md border border-hairline-strong bg-surface-alt p-3.5'
      data-testid='compare-pair'
    >
      <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1'>
        <p className='text-sm font-semibold text-ink-1'>{HEADLINE[compare.kind]}</p>
        <p className='text-meta text-ink-3' data-testid='compare-check'>{CHECK[compare.kind]}</p>
      </div>
      <dl className='flex flex-wrap gap-x-5 gap-y-1 text-meta' data-testid='compare-metrics'>
        <div className='flex gap-1.5'>
          <dt className='text-ink-3'>Meaning similarity</dt>
          <dd className='font-mono tabular-nums text-ink-2'>{Math.round(compare.similarity * 100)}%</dd>
        </div>
        <div className='flex gap-1.5'>
          <dt className='text-ink-3'>Word overlap</dt>
          <dd className='font-mono tabular-nums text-ink-2' data-testid='compare-overlap'>{overlapText(diff)}</dd>
        </div>
      </dl>
      <p className='text-meta text-ink-3'>
        Meaning similarity compares {compare.kind === 'duplicate' ? 'title and text together' : 'the two items'} by meaning; it is not the
        share of identical words. Word overlap is the share of identical words in the texts below.
        {diff.mode === 'words' && differing > 0 && <> Highlighted: differing words are underlined on both sides.</>}
        {diff.mode === 'words' && differing === 0 && <> The texts are identical word for word.</>}
        {diff.mode !== 'words' && <> The text is long, so it is shown without highlighting.</>}
      </p>
      <div className='flex flex-col gap-2 md:flex-row'>
        <Side tokens={diff.left} label={left.label} name={left.name} where={pathByRef?.get(compare.a.ref)} title={compare.a.title} />
        <Side tokens={diff.right} label={right.label} name={right.name} where={pathByRef?.get(compare.b.ref)} title={compare.b.title} />
      </div>
    </section>
  );
}
