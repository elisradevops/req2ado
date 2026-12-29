import { useMemo } from 'react';
import { ListChecks } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Chip } from '../../../ui/Chip';
import { failedCategoriesOf } from '../../../utils/diffFlagging';
import { categoryLabel } from '../../../utils/qualityCategories';
import { decisionTargets, finalGroups, underneathCount, type WizardStep } from '../../../utils/reviewWizard';
import type { WarningKindGroup } from '../../../utils/warningKinds';
import type { DryRunDiffEntry } from '../../DiffTree';
import { TreeQualityCell } from '../../TreeQualityCell';
import { DecidedList, type DecidedItem } from '../DecidedList';
import { DoThisNowCard } from '../DoThisNowCard';
import { HEADINGS_HIDE, ROW_STACKS } from '../rowLayout';
import { useRowSelection } from '../useRowSelection';
import type { WizardDecision } from '../useWizardDecisions';
import { DECISION_MEANING, DECISION_VARIANT, MEANING_TONE, decidedOfItem, decisionButtonLabel, underSuffix } from '../wizardLabels';
import { DECISION_ICON, DetailsButton, TONE_CHIP } from '../wizardVisuals';

// Step "Final items review" (plan P3 U1, decision 7): a table of the items the write creates, not one at a time. Action 1 shows the items that
// need a look (a grade under 50%, an unmet condition, or a warning still open), lowest grade first; action 2 the items with no issues found.
// Approve / Exclude act on every row the action shows, or the selected ones; Select all ticks them all. No forced spot-check sample.

// Why an item needs a look, in the order the prototype reads them; '' = no issues found.
function whyOf(entry: DryRunDiffEntry, needsLook: boolean): string {
  if (!needsLook) return '';
  if (typeof entry.qualityScore === 'number' && entry.qualityScore < 50) return 'Grade under 50%';
  const unmet = failedCategoriesOf(entry);
  if (unmet.length > 0) return `Unmet: ${categoryLabel(unmet[0])}`;
  return 'A warning is still open';
}

export function FinalReviewStep({
  step,
  entries,
  kindGroups,
  leftOutIds,
  busy,
  decide,
  onOpenDetails,
}: {
  step: WizardStep;
  entries: ReadonlyMap<string, DryRunDiffEntry>;
  kindGroups: ReadonlyArray<WarningKindGroup>;
  leftOutIds: ReadonlySet<string>;
  busy: boolean;
  decide: (request: WizardDecision) => Promise<boolean>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  const { needsLook, noIssues } = useMemo(() => {
    const open = step.rows.filter((row) => row.status === 'open').flatMap((row) => entries.get(row.id) ?? []);
    return finalGroups(open, kindGroups);
  }, [step.rows, entries, kindGroups]);

  const action = needsLook.length > 0 ? 1 : noIssues.length > 0 ? 2 : 0;
  const visible = action === 1 ? needsLook : noIssues;
  const visibleIds = useMemo(() => visible.map((entry) => entry.localId), [visible]);
  const selection = useRowSelection(visibleIds, onOpenDetails);
  const targets = decisionTargets(visibleIds, selection.selected);
  const selectedCount = selection.selected.size;

  const run = (request: WizardDecision) => {
    void decide(request).then((ok) => {
      if (ok) selection.clear();
    });
  };

  const decided: DecidedItem[] = step.rows
    .filter((row) => row.status !== 'open')
    .flatMap((row): DecidedItem[] => {
      const entry = entries.get(row.id);
      if (!entry) return [];
      const result = decidedOfItem('final', entry, leftOutIds.has(row.id));
      const undo = result.undo;
      return [
        {
          id: row.id,
          title: entry.title,
          label: result.label,
          tone: MEANING_TONE[DECISION_MEANING[result.kind]],
          earlier: row.status === 'earlier',
          onUndo: undo ? () => void decide({ decision: undo, localIds: [row.id] }) : undefined,
        },
      ];
    });

  const n = visible.length;
  const card =
    action === 1
      ? {
          eyebrow: 'Action 1 of 2',
          title: `Look at the ${n} ${n === 1 ? 'item that needs' : 'items that need'} a look`,
          hint: 'Lowest grade first. Use Details to read an item and its grade per category. To decide only some, click their rows first.',
        }
      : {
          eyebrow: 'Action 2 of 2',
          title: `Approve the ${n} ${n === 1 ? 'item' : 'items'} with no issues found`,
          hint: 'No open warning, no unmet quality condition, grade 50% or higher. Use Details to check any item. To decide only some, click their rows first.',
        };
  const showing =
    action === 1
      ? `Showing the ${n} items that need a look, lowest grade first.${noIssues.length ? ` ${noIssues.length} with no issues found wait for the next action.` : ''}`
      : action === 2
        ? `Showing the ${n} items with no issues found: no open warning, no unmet quality condition, grade 50% or higher.`
        : '';

  const ApproveIcon = DECISION_ICON.approveFinal;
  const ExcludeIcon = DECISION_ICON.excludeFinal;

  return (
    <div className="flex flex-col gap-3">
      {action > 0 && (
        <DoThisNowCard eyebrow={card.eyebrow} title={card.title} hint={card.hint}>
          <Button size="sm" variant={DECISION_VARIANT.approveFinal} disabled={busy} onClick={() => run({ decision: 'reviewed', localIds: targets })}>
            <ApproveIcon className="h-4 w-4" aria-hidden="true" />
            {decisionButtonLabel('approveFinal', targets.length, selectedCount)}
          </Button>
          <Button size="sm" variant={DECISION_VARIANT.excludeFinal} disabled={busy} onClick={() => run({ decision: 'exclude', localIds: targets })}>
            <ExcludeIcon className="h-4 w-4" aria-hidden="true" />
            {decisionButtonLabel('excludeFinal', targets.length, selectedCount)}
            {underSuffix(underneathCount(targets, entries, leftOutIds), targets.length)}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => selection.setSelected(visibleIds)}>
            <ListChecks className="h-4 w-4" aria-hidden="true" />
            {`Select all ${n}`}
          </Button>
        </DoThisNowCard>
      )}

      {showing && <p className="px-5 text-meta text-ink-3">{showing}</p>}

      {action > 0 && (
        <div role="grid" aria-label="Items to review" aria-multiselectable="true" className="flex flex-col">
          <div role="row" className={cn('flex items-center gap-3 px-5 pb-1.5 text-meta font-semibold text-ink-3', HEADINGS_HIDE)}>
            <span role="columnheader" className="w-[15px]">
              <span className="sr-only">Selected</span>
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              Item
            </span>
            <span role="columnheader" className="w-[64px]">
              Grade
            </span>
            <span role="columnheader" className="w-[200px]">
              Why it is here
            </span>
            <span role="columnheader" className="w-[96px]">
              <span className="sr-only">Actions</span>
            </span>
          </div>
          {visible.map((entry) => {
            const id = entry.localId;
            const rowProps = selection.rowProps(id);
            const why = whyOf(entry, action === 1);
            return (
              <div
                key={id}
                role="row"
                data-testid={`wizard-row-${id}`}
                {...rowProps}
                className={cn(
                  'hoverable-row flex cursor-pointer items-center gap-3 border-t border-hairline px-5 py-2 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
                  ROW_STACKS,
                  rowProps['aria-selected'] && 'bg-accent-soft',
                )}
              >
                <span role="gridcell">
                  <Checkbox checked={rowProps['aria-selected']} onCheckedChange={() => selection.toggle(id)} ariaLabel={`Select ${entry.title}`} tabIndex={-1} />
                </span>
                <span role="gridcell" className="min-w-0 flex-1 break-words font-semibold text-ink-1">
                  {entry.title}
                </span>
                <span role="gridcell" className="w-[64px]">
                  <TreeQualityCell entry={entry} />
                </span>
                <span role="gridcell" className="w-[200px]">
                  <Chip className={cn('max-w-full whitespace-normal break-words rounded-md text-left', TONE_CHIP[why ? 'warning' : 'ok'])}>{why || 'No issues found'}</Chip>
                </span>
                <span role="gridcell" className="flex w-[96px] flex-none justify-end">
                  <DetailsButton title={entry.title} onOpen={() => onOpenDetails(id)} />
                </span>
              </div>
            );
          })}
        </div>
      )}

      <DecidedList items={decided} busy={busy} />
    </div>
  );
}
