import { useId } from 'react';
import { Columns3, Info } from 'lucide-react';
import type { CustomerCodeColumn, CustomerCodeRule, CustomerCodeStudy } from '../api/jobs';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { Skeleton } from '../ui/Skeleton';
import { InfoTip } from '../ui/Tooltip';
import { SEVERITY_ICON } from '../ui/severityIcons';
import { columnOf, rowFigures, noLinkSentence } from '../utils/customerCode';
import { plural } from '../utils/plural';

// "Customer requirements" on the new-job page (the approved mockup, 2026-12-17): one switch, and the column the customer's code is read from. A row
// that names a customer requirement gets an Affects link to it once the job runs; nothing is written until the diff is approved. The section is
// absent when the file has no column a code could be read from, and says why when it cannot be used.

interface Props {
  status: 'idle' | 'loading' | 'ready' | 'error';
  study: CustomerCodeStudy | null;
  /** The user's choice: the column and its shape, on or off. Null: none chosen yet. */
  rule: CustomerCodeRule | null;
  /** Whether this Azure DevOps has the Affects link type; null when it could not be read (the page then claims neither). */
  affects: boolean | null;
  onToggle: (enabled: boolean) => void;
  onChangeColumn: () => void;
}

const LABEL = 'Link rows to the customer requirement they name';
const TIP = 'An Affects link joins a requirement to the customer requirement it was derived from.';

/** The cell with the matched code set apart in mono. */
function Sample({ sample }: { sample: CustomerCodeColumn['samples'][number] }): React.ReactElement {
  return (
    <p dir="auto" className="[overflow-wrap:anywhere] rounded-sm border border-hairline bg-canvas px-2 py-1 font-mono text-xs text-ink-2">
      {sample.text.slice(0, sample.start)}
      <span className="rounded-sm bg-accent-soft px-0.5 font-semibold text-ink-1">{sample.text.slice(sample.start, sample.end)}</span>
      {sample.text.slice(sample.end)}
    </p>
  );
}

export function CustomerCodeSection({ status, study, rule, affects, onToggle, onChangeColumn }: Props): React.ReactElement | null {
  const headingId = useId();
  if (status === 'idle') return null;
  if (status === 'ready' && (!study || study.details.columns.length === 0)) return null;

  const heading = (
    <div className="flex items-center gap-1.5">
      <h2 id={headingId} className="text-title">
        Customer requirements
      </h2>
      <InfoTip content={TIP} label="About customer requirements" />
    </div>
  );
  const box = (checked: boolean, disabled: boolean): React.ReactElement => (
    <label className={`flex items-center gap-2 text-sm font-medium ${disabled ? 'text-ink-3' : 'text-ink-1'}`}>
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={onToggle} ariaLabel={LABEL} />
      <span>{LABEL}</span>
    </label>
  );

  if (status === 'loading') {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2.5">
        {heading}
        {box(false, true)}
        <div data-testid="customer-code-skeleton" aria-busy="true" className="flex flex-col gap-2 rounded-md border border-hairline bg-surface px-3.5 py-3">
          <Skeleton className="h-4 w-56" />
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-3 w-40" />
        </div>
      </section>
    );
  }
  if (status === 'error' || !study) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2.5">
        {heading}
        <p role="note" className="flex items-start gap-2 text-sm text-ink-2">
          <Info className="mt-0.5 h-4 w-4 flex-none text-ink-3" aria-hidden="true" />
          <span>Could not check the file for customer codes. Rows are created without links to customer requirements.</span>
        </p>
      </section>
    );
  }

  const Warn = SEVERITY_ICON.warning;
  if (affects === false) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2.5">
        {heading}
        {box(false, true)}
        <p role="note" className="flex items-start gap-2 rounded-md border border-warning-border bg-warning-soft px-3.5 py-2.5 text-sm text-warning-ink">
          <Warn className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" />
          <span>This project has no Affects link type, so rows cannot be linked. Affects comes with CMMI-based processes. Choose another project, or ask your administrator.</span>
        </p>
      </section>
    );
  }

  const on = rule?.enabled === true;
  const column = on ? columnOf(study, rule) : null;
  const figures = rowFigures(study, rule);
  const sample = column?.samples[0];
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2.5">
      {heading}
      {box(on, false)}
      {on && column && figures && (
        <div data-testid="customer-code-card" className="flex items-start gap-3 rounded-md border border-hairline bg-surface px-3.5 py-3">
          <span className="grid h-8 w-8 flex-none place-items-center rounded-sm bg-accent-soft text-accent-ink" aria-hidden="true">
            <Columns3 className="h-[18px] w-[18px]" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
              <span dir="auto" className="font-semibold text-ink-1">
                {column.label}
              </span>
              <span className="tabular-nums text-ink-3">
                {figures.withCode} of {plural(column.rows, 'row')} have a code
              </span>
            </p>
            {sample && <Sample sample={sample} />}
            {figures.withoutCode > 0 && <p className="text-xs text-ink-3">{noLinkSentence(figures.withoutCode)}</p>}
          </div>
          <Button size="sm" variant="outline" onClick={onChangeColumn}>
            Change column
          </Button>
        </div>
      )}
      {!on && !rule && (
        <p role="note" className="flex items-start gap-2 text-sm text-ink-2">
          <Info className="mt-0.5 h-4 w-4 flex-none text-ink-3" aria-hidden="true" />
          <span>No column holds a code in at least half its rows, so none is proposed. Tick the box to choose a column yourself.</span>
        </p>
      )}
    </section>
  );
}
