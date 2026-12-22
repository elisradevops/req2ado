import { cn } from '../lib/cn';
import { failedCategoriesOf, isCheckGraded, isNotCreated, isScoredType } from '../utils/diffFlagging';
import { categoryLabel } from '../utils/qualityCategories';
import { COMPLETENESS } from './ConditionMeter';
import { gradeTone } from '../utils/qualityBands';

// The grade's colour (owner, 2026-12-16: informative colour; the limits are the shared bands, 2026-12-21): below 50 red, 50-79 amber, 80 and
// above green, the same limits as the words beside a grade (utils/qualityBands). The border is amber when the item is in Check, the colour
// Check has everywhere (the flag, the "Check" filter).
type Band = 'failing' | 'partial' | 'good' | 'met';
const BAND: Record<Band, { text: string; fill: string }> = {
  failing: { text: 'text-danger-ink', fill: 'bg-danger' },
  partial: { text: 'text-warning-ink', fill: 'bg-warning' },
  good: { text: 'text-ok-ink', fill: 'bg-ok' },
  met: { text: 'text-ok-ink', fill: 'bg-ok' },
};

function names(list: string[]): string {
  const labels = list.map((name) => categoryLabel(name));
  return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * The review tree's Quality cell (owner decision 2026-12-15, approved mockup): ONLY the item's overall grade, the plain average of its graded
 * category percentages, coloured by grade (owner, 2026-12-16). An amber border when any condition is unmet (the item is in Check), "—" when nothing could be graded, and the tooltip
 * names the failing categories. The per-category grades are the item panel's. Items not graded by conditions (and Epics, Features) show
 * nothing here: their flags stay in the Flags column.
 */
export function TreeQualityCell({
  entry,
}: {
  entry: {
    type?: string;
    action?: string;
    qualityScore?: number | null;
    qualityCategoryScores?: Record<string, number> | null;
    qualityFailedCategories?: string[] | null;
    qualityChecks?: readonly unknown[] | null;
    qualityStale?: boolean;
  };
}): React.ReactElement | null {
  // An item the write will not create (a skipped duplicate, a reused one) has no grade to show: its wording is never written.
  if (!isScoredType(entry.type) || !isCheckGraded(entry) || isNotCreated(entry)) return null;
  const failed = failedCategoriesOf(entry);
  const graded = Object.keys(entry.qualityCategoryScores ?? {}).filter((name) => name !== COMPLETENESS).length;
  const stale = entry.qualityStale ? ', graded before your last edit' : '';
  if (entry.qualityScore == null) {
    return (
      <span
        role="img"
        aria-label={`Nothing graded yet${stale}`}
        title={`Nothing graded yet${stale}`}
        className="inline-flex h-[22px] min-w-[46px] items-center justify-center rounded-sm border-[1.5px] border-dashed border-field-border bg-surface px-1.5 text-xs font-bold text-ink-3"
      >
        —
      </span>
    );
  }
  const percent = Math.round(entry.qualityScore);
  const band: Band = percent >= 100 && failed.length === 0 ? 'met' : gradeTone(percent);
  const label =
    failed.length > 0
      ? `Overall quality ${percent}%, average of ${graded} graded ${graded === 1 ? 'category' : 'categories'}; ${names(failed)} ${
          failed.length === 1 ? 'has an unmet condition' : 'have unmet conditions'
        }${stale}`
      : `Overall quality ${percent}%, every judged condition met${stale}`;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-failed={failed.length > 0 ? 'true' : 'false'}
      data-band={band}
      className={cn(
        'relative inline-flex h-[22px] min-w-[46px] items-center justify-center overflow-hidden rounded-sm bg-surface px-1.5 pb-px text-xs font-bold tabular-nums',
        BAND[band].text,
        failed.length > 0 ? 'border-[1.5px] border-warning' : 'border border-ok-border',
        entry.qualityStale && 'opacity-50',
      )}
    >
      {percent}%
      <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[3px] bg-surface-sunken">
        <span data-testid="quality-cell-fill" className={cn('block h-full', BAND[band].fill)} style={{ width: `${percent}%` }} />
      </span>
    </span>
  );
}
