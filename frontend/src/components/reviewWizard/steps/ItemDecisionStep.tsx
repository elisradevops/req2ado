import { useMemo, useState } from 'react';
import { Pencil, Split } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { decisionTargets, underneathCount, type WizardStep } from '../../../utils/reviewWizard';
import { warningRecordText, type WarningKindGroup } from '../../../utils/warningKinds';
import type { DryRunDiffEntry } from '../../DiffTree';
import { SplitDialog } from '../SplitDialog';
import { DecidedList, type DecidedItem } from '../DecidedList';
import { DoThisNowCard } from '../DoThisNowCard';
import { HEADINGS_HIDE, ROW_STACKS } from '../rowLayout';
import { useRowSelection } from '../useRowSelection';
import type { WizardDecision } from '../useWizardDecisions';
import {
  DECISION_MEANING,
  decisionVariant,
  MEANING_TONE,
  decidedLabel,
  decidedOfItem,
  decidedOfRecord,
  decisionButtonLabel,
  decisionsOf,
  nowCardText,
  underSuffix,
  type DecisionKind,
} from '../wizardLabels';
import { DECISION_ICON, DetailsButton } from '../wizardVisuals';

// The item steps (plan P3 U1): "Imported before, not matched", "Not checked by Customer ID", every other Fix kind (Exclude / Mark reviewed
// to create) and every Warning kind (Keep / Exclude). Most kinds are decided item by item. A kind cleared only on purpose, or one that names
// no items, is decided finding by finding: the approving decision acknowledges the findings, Exclude leaves out the items they name. The
// buttons act on every open row, or on the ticked ones (decision 16).

export function ItemDecisionStep({
  step,
  entries,
  kindGroup,
  holdsOthers,
  reviewedIds,
  leftOutIds,
  busy,
  decide,
  unacknowledge,
  onOpenDetails,
}: {
  step: WizardStep;
  entries: ReadonlyMap<string, DryRunDiffEntry>;
  kindGroup: WarningKindGroup | undefined;
  // The codes each item holds, for Split: the merged step has no kind of its own.
  holdsOthers?: WarningKindGroup;
  reviewedIds: ReadonlySet<string>;
  leftOutIds: ReadonlySet<string>;
  busy: boolean;
  decide: (request: WizardDecision) => Promise<boolean>;
  unacknowledge: (raws: string[]) => Promise<boolean>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  const byFinding = step.rows.some((row) => row.target === 'record');
  const kind = kindGroup?.kind ?? step.kind ?? '';
  const records = useMemo(() => new Map((kindGroup?.records ?? []).map((record) => [record.raw, record] as const)), [kindGroup]);
  // The item being split, on the steps about requirements read together.
  const [splitting, setSplitting] = useState<string | null>(null);
  const canSplit = step.id === 'readWrong' || step.id === 'fix:requirement_holds_others' || step.id === 'warn:oversized_requirement';
  const splitEntry = splitting ? entries.get(splitting) : undefined;
  const heldCodes = useMemo(() => {
    const byItem = (holdsOthers?.records[0]?.detail?.byItem ?? {}) as Record<string, string[]>;
    return (splitting && byItem[splitting]) || [];
  }, [holdsOthers, splitting]);
  const openIds = useMemo(() => step.rows.filter((row) => row.status === 'open').map((row) => row.id), [step.rows]);
  // Enter on a finding row opens its first item, if it names one.
  const openRow = (id: string) => {
    const localId = byFinding ? records.get(id)?.nodeIds[0] : id;
    if (localId) onOpenDetails(localId);
  };
  const selection = useRowSelection(openIds, openRow);

  const targets = decisionTargets(openIds, selection.selected);
  const selectedCount = selection.selected.size;
  const now = nowCardText(step.id, openIds.length, selectedCount, step.asks);
  // The items a decision on these findings leaves out, each once, in the order the findings name them.
  const itemsOf = (raws: string[]) => [...new Set(raws.flatMap((raw) => records.get(raw)?.nodeIds ?? []))];

  const requestOf = (decision: DecisionKind): WizardDecision | null => {
    if (decision === 'exclude') {
      const localIds = byFinding ? itemsOf(targets) : targets;
      return localIds.length > 0 ? { decision: 'exclude', localIds } : null;
    }
    return byFinding ? { decision: 'acknowledge', kind, raws: targets } : { decision: 'reviewed', localIds: targets };
  };

  const run = (request: WizardDecision) => {
    void decide(request).then((ok) => {
      if (ok) selection.clear();
    });
  };

  const excludedIds = useMemo(() => new Set([...entries.values()].filter((entry) => entry.excluded === true).map((entry) => entry.localId)), [entries]);
  const allRaws = (kindGroup?.records ?? []).map((record) => record.raw);

  const decided: DecidedItem[] = step.rows
    .filter((row) => row.status !== 'open')
    .flatMap((row): DecidedItem[] => {
      const earlier = row.status === 'earlier';
      if (row.target === 'record') {
        const record = records.get(row.id);
        if (!record) return [];
        const result = decidedOfRecord(step.id, record, leftOutIds, excludedIds);
        const undo = result.undo;
        return [
          {
            id: row.id,
            title: warningRecordText(record),
            label: result.label,
            tone: MEANING_TONE[DECISION_MEANING[result.kind]],
            earlier,
            onUndo: !undo
              ? undefined
              : 'unacknowledge' in undo
                ? () => void unacknowledge(undo.unacknowledge)
                : () => void decide({ decision: 'include', localIds: undo.include }),
          },
        ];
      }
      const entry = entries.get(row.id);
      if (!entry) return [];
      const leftOut = leftOutIds.has(row.id);
      // Decided neither by its own review nor by leaving it out: the whole kind was accepted at once, so Undo takes the acceptance back.
      if (!leftOut && !reviewedIds.has(row.id) && !entry.splitUndo) {
        const approving = decisionsOf(step.id, step.asks).find((k) => k !== 'exclude') ?? 'reviewed';
        return [
          {
            id: row.id,
            title: entry.title,
            label: decidedLabel(approving),
            tone: MEANING_TONE[DECISION_MEANING[approving]],
            earlier,
            onUndo: allRaws.length > 0 ? () => void unacknowledge(allRaws) : undefined,
          },
        ];
      }
      const result = decidedOfItem(step.id, entry, leftOut);
      const undo = result.undo;
      return [
        {
          id: row.id,
          title: entry.title,
          label: result.label,
          tone: MEANING_TONE[DECISION_MEANING[result.kind]],
          earlier,
          onUndo: undo ? () => void decide({ decision: undo, localIds: [row.id] }) : undefined,
        },
      ];
    });

  const parentTitle = (entry: DryRunDiffEntry) => (entry.parentLocalId ? (entries.get(entry.parentLocalId)?.title ?? null) : null);
  // Why an item is here: concise per-item reason when a job-wide summary lists many codes,
  // otherwise the first finding of the kind that names this item.
  const whyOf = (localId: string) => {
    const reasons = step.reasons?.[localId];
    // A merged step's item has several reasons: one per line, never one run-on sentence.
    if (reasons && reasons.length > 1) {
      return (
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      );
    }
    if (reasons) return reasons[0];
    const entry = entries.get(localId);
    if (kind === 'customer_requirement_not_found' && entry?.customerId) {
      return `No item in Azure DevOps carries ${entry.customerId} — will be created without an Affects link.`;
    }
    const record = kindGroup?.records.find((r) => r.nodeIds.includes(localId));
    return record ? warningRecordText(record) : '';
  };

  return (
    <div className="flex flex-col gap-3">
      {openIds.length > 0 && (
        <DoThisNowCard title={now.title} hint={now.hint}>
          {step.id === 'fix:missing_source_reference' && targets.length === 1 && (
            <Button size="sm" variant="outline" onClick={() => onOpenDetails(targets[0])}>
              <Pencil className="h-4 w-4" aria-hidden="true" />
              Enter an ID
            </Button>
          )}
          {decisionsOf(step.id, step.asks).map((decision) => {
            const Icon = DECISION_ICON[decision];
            const request = requestOf(decision);
            return (
              <Button size="sm" key={decision} variant={decisionVariant(step.id, decision)} disabled={busy || !request} onClick={() => request && run(request)}>
                <Icon className="h-4 w-4" aria-hidden="true" />
                {decisionButtonLabel(decision, targets.length, selectedCount, step.asks)}
                {decision === 'exclude' && request?.decision === 'exclude' && underSuffix(underneathCount(request.localIds, entries, leftOutIds), request.localIds.length)}
              </Button>
            );
          })}
        </DoThisNowCard>
      )}

      {openIds.length > 0 && (
        <div role="grid" aria-label={step.title} aria-multiselectable="true" className="flex flex-col">
          <div role="row" className={cn('flex items-center gap-3 px-5 pb-1.5 text-meta font-semibold text-ink-3', HEADINGS_HIDE)}>
            <span role="columnheader" className="w-[15px]">
              <span className="sr-only">Selected</span>
            </span>
            <span role="columnheader" className="min-w-0 flex-[1.1]">
              {byFinding ? 'Finding' : 'Item'}
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              {byFinding ? 'Items it names' : 'Why it is here'}
            </span>
            <span role="columnheader" className="w-[96px]">
              <span className="sr-only">Actions</span>
            </span>
          </div>
          {openIds.map((id) => {
            const rowProps = selection.rowProps(id);
            const record = byFinding ? records.get(id) : undefined;
            const entry = byFinding ? undefined : entries.get(id);
            if (byFinding ? !record : !entry) return null;
            const named = record ? record.nodeIds.map((localId) => entries.get(localId)).filter((x): x is DryRunDiffEntry => !!x) : [];
            const title = record ? warningRecordText(record) : entry!.title;
            const firstItem = record ? named[0] : entry;
            return (
              <div
                key={id}
                role="row"
                data-testid={`wizard-row-${id}`}
                {...rowProps}
                className={cn(
                  'hoverable-row flex cursor-pointer items-start gap-3 border-t border-hairline px-5 py-2.5 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
                  ROW_STACKS,
                  rowProps['aria-selected'] && 'bg-accent-soft',
                )}
              >
                <span role="gridcell" className="pt-0.5">
                  <Checkbox checked={rowProps['aria-selected']} onCheckedChange={() => selection.toggle(id)} ariaLabel={`Select ${title}`} tabIndex={-1} />
                </span>
                {entry ? (
                  <span role="gridcell" className="flex min-w-0 flex-[1.1] flex-col">
                    <span className="font-semibold text-ink-1">{entry.title}</span>
                    <span className="text-meta text-ink-3">{[entry.customerId ?? 'no Customer ID', parentTitle(entry)].filter(Boolean).join(' · ')}</span>
                  </span>
                ) : (
                  <span role="gridcell" className="min-w-0 flex-[1.1] text-ink-1">
                    {title}
                  </span>
                )}
                <span role="gridcell" className="min-w-0 flex-1 text-meta text-ink-2">
                  {entry ? whyOf(id) : named.length > 0 ? named.map((item) => item.title).join(' · ') : 'No item'}
                </span>
                <span role="gridcell" className={cn('flex flex-none justify-end gap-1', canSplit ? 'w-[200px]' : step.asks === 'change' ? 'w-[116px]' : 'w-[96px]')}>
                  {canSplit && entry && entry.type === 'Requirement' && entry.action === 'create' && !entry.splitUndo && (
                    <Button size="sm" variant="outline" aria-label={`Split ${entry.title}`} onClick={() => setSplitting(id)}>
                      <Split className="h-3.5 w-3.5" aria-hidden="true" />
                      Split
                    </Button>
                  )}
                  {firstItem && (
                    <DetailsButton title={firstItem.title} label={step.asks === 'change' ? 'Open item' : undefined} onOpen={() => onOpenDetails(firstItem.localId)} />
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <DecidedList items={decided} busy={busy} />

      {splitting && splitEntry && (
        <SplitDialog
          title={splitEntry.title}
          text={splitEntry.description ?? ''}
          codes={heldCodes}
          busy={busy}
          onClose={() => setSplitting(null)}
          onSplit={(at, customerId) =>
            void decide({ decision: 'split', localIds: [splitting], params: { at, customerId } }).then((ok) => {
              if (ok) setSplitting(null);
            })
          }
        />
      )}
    </div>
  );
}
