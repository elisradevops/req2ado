import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '../ui/Button';
import { InfoTip } from '../ui/Tooltip';
import { cn } from '../lib/cn';
import { clampScore } from './QualityGauge';
import { gradeTone, scoreBand } from '../utils/qualityBands';

// A Requirement's quality in the item dialog: one row under its text (owner decision, 2026-12-13: the boxed "How this was scored" disclosure and
// the separate score line read as two things). The row says the score, its band in words (so it never rests on colour alone), and the weakest
// area; the state that changes something (Score this item, Re-check, Try again) sits on the same row. Details opens the breakdown directly under
// it, with no box around it. The bar is decoration: the numbers are in the text.
// The grade's colour, on the number only (owner, 2026-12-16): the shared bands (utils/qualityBands), the same limits as the word beside it:
// below 50 red, 50-74 amber, 75 and above green. The number itself says the grade.
function gradeInk(value: number): string {
  const tone = gradeTone(value);
  return tone === 'good' ? 'text-ok-ink' : tone === 'failing' ? 'text-danger-ink' : 'text-warning-ink';
}

export function QualityRow({
  itemKey,
  score,
  stale,
  weakest,
  conditions,
  actions,
  details,
  openRequest = 0,
}: {
  // Details closes when the dialog steps to another item.
  itemKey: string;
  score: number | null | undefined;
  stale?: boolean;
  weakest?: { label: string; score: number } | null;
  // Graded by KB conditions: the score is the plain average of the category percentages, said in percent, with the categories that fail
  // (a category fails on any unmet condition) instead of a weakest area.
  conditions?: { failed: string[]; graded: number } | null;
  // Not scored yet / Score this item, Re-check, Try again: built by the caller, which owns the request.
  actions?: React.ReactNode;
  // The breakdown, the score explanation, the source-wording match and the knowledge-base references. Absent: no Details button.
  details?: React.ReactNode;
  // Raised by the issue list's "Show" (a counter): opens the details and brings them into view.
  openRequest?: number;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => setOpen(false), [itemKey]);
  useEffect(() => {
    if (openRequest > 0) {
      setOpen(true);
      sectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    }
  }, [openRequest]);
  const regionId = useId();
  const value = score != null ? Math.round(clampScore(score)) : null;
  const band = value != null ? scoreBand(value) : null;
  return (
    <section ref={sectionRef} aria-label="Quality" data-testid="quality-row" className="flex flex-col gap-2.5 border-y border-hairline py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="flex items-center gap-1">
          <span className="text-sm font-semibold text-ink-1">Quality</span>
          <InfoTip
            content={
              conditions
                ? "The plain average of this requirement's category grades; each category is the share of its knowledge-base conditions met. Not an Azure DevOps field and not part of the work item."
                : "req2ado's own read on this requirement's wording, from a single AI-model judgment (0-100). Not an Azure DevOps field and not part of the work item."
            }
          />
        </span>
        {value != null && band && (
          <span className={cn('flex items-center gap-2', stale && 'opacity-60')} data-testid="quality-summary">
            <span className={cn('font-mono text-sm tabular-nums', conditions ? gradeInk(value) : 'text-ink-1')}>{conditions ? `${value}%` : `${value}/100`}</span>
            <span aria-hidden="true" className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-sunken">
              <span className="block h-full rounded-full" style={{ width: `${value}%`, background: band.color }} />
            </span>
            {conditions ? (
              <span className="text-xs text-ink-2">
                {conditions.failed.length > 0
                  ? `${conditions.failed.length} of ${conditions.graded} ${conditions.graded === 1 ? 'category' : 'categories'} ${conditions.failed.length === 1 ? 'needs' : 'need'} work`
                  : 'Meets every condition'}
              </span>
            ) : (
              <span className="text-xs text-ink-2">{band.label}</span>
            )}
          </span>
        )}
        {value != null && stale && <span className="text-xs text-ink-3">Scored before your last edit</span>}
        {value != null && !stale && weakest && !conditions && (
          <span className="text-xs text-ink-2">
            Weakest: <span dir="auto">{weakest.label}</span> <span className="font-mono tabular-nums">{weakest.score}/100</span>
          </span>
        )}
        {actions && <div className="flex min-w-0 flex-1 items-center">{actions}</div>}
        {details && (
          <Button
            variant="ghost"
            size="sm"
            className={cn('flex-none', !actions && 'ms-auto')}
            aria-expanded={open}
            aria-controls={open ? regionId : undefined}
            onClick={() => setOpen((current) => !current)}
          >
            Details
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform duration-fast ease-out', open && 'rotate-180')} aria-hidden="true" />
          </Button>
        )}
      </div>
      {open && details && (
        // Capped width: category bars across a wide dialog read as more than they say.
        <div id={regionId} role="region" aria-label="Quality details" className="flex max-w-3xl animate-[fadeIn_var(--motion-reveal)_var(--ease-out)_backwards] flex-col gap-3">
          {details}
        </div>
      )}
    </section>
  );
}
