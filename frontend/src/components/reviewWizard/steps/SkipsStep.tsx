import { Fragment, useEffect, useMemo, useState } from 'react';
import { ChevronUp, GitCompare } from 'lucide-react';
import { readExistingItems, type ExistingItem } from '../../../api/jobs';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Chip } from '../../../ui/Chip';
import { decisionTargets, type WizardStep } from '../../../utils/reviewWizard';
import type { DryRunDiffEntry } from '../../DiffTree';
import { FieldCompare } from '../../FieldCompare';
import { DecidedList } from '../DecidedList';
import { DoThisNowCard } from '../DoThisNowCard';
import { HEADINGS_HIDE, ROW_STACKS } from '../rowLayout';
import { useRowSelection } from '../useRowSelection';
import type { WizardDecision } from '../useWizardDecisions';
import { DECISION_MEANING, DECISION_VARIANT, MEANING_TONE, decisionButtonLabel, decidedOfItem, nowCardText } from '../wizardLabels';
import { DECISION_ICON, DetailsButton } from '../wizardVisuals';

// Step "Skips to approve" (plan P3 U1, decisions 12 and 16): the items proposed to be skipped because they match an existing work item. The
// matched items are read from Azure DevOps once when the step opens, for Compare (field by field). Approve skip / Create as new act on every
// open row, or on the ticked ones.

// The existing item a skip row matches, and how alike they are (DuplicateMatchCard's rule).
function matchOf(entry: DryRunDiffEntry): { id: number | null; similarity: number | null } {
  if (entry.duplicateOf) return { id: entry.duplicateOf.existingAdoId, similarity: entry.duplicateOf.similarity };
  return { id: entry.existingAdoId ?? null, similarity: entry.similarity ?? null };
}

// An item this file wrote before is not a near-duplicate: it is the same item, with other text now.
function matchLabel(entry: DryRunDiffEntry, id: number | null): string {
  const what = entry.action === 'reuse' ? 'Already written, text changed' : 'Near-duplicate';
  if (id === null) return what;
  return entry.action === 'reuse' ? `${what}: WI-${id}` : `${what} of WI-${id}`;
}

export function SkipsStep({
  jobId,
  step,
  entries,
  areaPath,
  leftOutIds,
  busy,
  decide,
  onOpenDetails,
}: {
  jobId: string;
  step: WizardStep;
  entries: ReadonlyMap<string, DryRunDiffEntry>;
  // The job's destination area path: where a proposed item would go.
  areaPath: string | null;
  leftOutIds: ReadonlySet<string>;
  busy: boolean;
  decide: (request: WizardDecision) => Promise<boolean>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  const openIds = useMemo(() => step.rows.filter((row) => row.status === 'open').map((row) => row.id), [step.rows]);
  const selection = useRowSelection(openIds, onOpenDetails);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [linkTree, setLinkTree] = useState(true);
  const [relate, setRelate] = useState(false);
  const [existing, setExisting] = useState<ReadonlyMap<number, ExistingItem>>(new Map());

  // Read once per step open: the open rows' matches, for Compare (≤ 200 ids, the route's limit). Decided rows have no Compare.
  const matchIds = useMemo(
    () => [...new Set(openIds.map((id) => entries.get(id)).flatMap((entry) => (entry ? [matchOf(entry).id] : [])).filter((id): id is number => id !== null))].slice(0, 200),
    // The ids a step shows are fixed while it is open; re-read only when the step itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [step.id, jobId],
  );
  useEffect(() => {
    if (matchIds.length === 0) return;
    let cancelled = false;
    readExistingItems(jobId, matchIds)
      .then(({ items }) => {
        if (!cancelled) setExisting(new Map(items.map((item) => [item.id, item] as const)));
      })
      // Not read: Compare shows "not read" for every field, never a guess.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [jobId, matchIds]);

  const targets = decisionTargets(openIds, selection.selected);
  const selectedCount = selection.selected.size;
  const now = nowCardText('skips', openIds.length, selectedCount);
  const run = (request: WizardDecision) => {
    void decide(request).then((ok) => {
      if (ok) selection.clear();
    });
  };

  const decided = step.rows
    .filter((row) => row.status !== 'open')
    .flatMap((row) => {
      const entry = entries.get(row.id);
      if (!entry) return [];
      const result = decidedOfItem('skips', entry, leftOutIds.has(row.id));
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

  const parentTitle = (entry: DryRunDiffEntry) => (entry.parentLocalId ? (entries.get(entry.parentLocalId)?.title ?? null) : null);

  return (
    <div className="flex flex-col gap-3">
      {openIds.length > 0 && (
        <DoThisNowCard
          title={now.title}
          hint={now.hint}
          extra={
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="font-semibold">If created as new:</span>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={linkTree} onCheckedChange={setLinkTree} ariaLabel="Join this job's tree" />
                Join this job's tree
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={relate} onCheckedChange={setRelate} ariaLabel="Related link to the existing item" />
                Related link to the existing item
              </label>
            </div>
          }
        >
          {(['approve', 'create'] as const).map((kind) => {
            const Icon = DECISION_ICON[kind];
            return (
              <Button size="sm"
                key={kind}
                variant={DECISION_VARIANT[kind]}
                disabled={busy || targets.length === 0}
                onClick={() =>
                  run(
                    kind === 'approve'
                      ? { decision: 'approve_skip', localIds: targets }
                      : { decision: 'create_as_new', localIds: targets, params: { linkTree, relateToExisting: relate } },
                  )
                }
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
                {decisionButtonLabel(kind, targets.length, selectedCount)}
              </Button>
            );
          })}
        </DoThisNowCard>
      )}

      {openIds.length > 0 && (
        <div role="grid" aria-label="Skips to approve" aria-multiselectable="true" className="flex flex-col">
          <div role="row" className={cn('flex items-center gap-3 px-5 pb-1.5 text-meta font-semibold text-ink-3', HEADINGS_HIDE)}>
            <span role="columnheader" className="w-[15px]">
              <span className="sr-only">Selected</span>
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              Proposed item
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              Matches in Azure DevOps
            </span>
            <span role="columnheader" className="w-[200px]">
              <span className="sr-only">Actions</span>
            </span>
          </div>
          {openIds.map((id) => {
            const entry = entries.get(id);
            if (!entry) return null;
            const match = matchOf(entry);
            const read = match.id !== null ? (existing.get(match.id) ?? null) : null;
            const open = expanded === id;
            const rowProps = selection.rowProps(id);
            return (
              <Fragment key={id}>
                <div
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
                    <Checkbox checked={rowProps['aria-selected']} onCheckedChange={() => selection.toggle(id)} ariaLabel={`Select ${entry.title}`} tabIndex={-1} />
                  </span>
                  <span role="gridcell" className="flex min-w-0 flex-1 flex-col">
                    <span className="font-semibold text-ink-1">{entry.title}</span>
                    <span className="text-meta text-ink-3">{[entry.customerId ?? 'no Customer ID', parentTitle(entry)].filter(Boolean).join(' · ')}</span>
                  </span>
                  <span role="gridcell" className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-ink-1">{matchLabel(entry, match.id)}</span>
                      {match.similarity !== null && <Chip className="bg-surface-alt text-ink-2">{Math.round(match.similarity * 100)}% similar</Chip>}
                    </span>
                    {read?.title && <span className="text-meta text-ink-3">{read.title}</span>}
                  </span>
                  <span role="gridcell" className="flex w-[200px] flex-none justify-end gap-1">
                    <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setExpanded(open ? null : id)}>
                      {open ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /> : <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />}
                      {open ? 'Hide' : 'Compare'}
                    </Button>
                    <DetailsButton title={entry.title} onOpen={() => onOpenDetails(id)} />
                  </span>
                </div>
                {open && (
                  <div className="border-t border-hairline bg-surface-alt px-5 py-3">
                    <FieldCompare
                      proposed={{
                        title: entry.title,
                        description: entry.description,
                        customerId: entry.customerId,
                        type: entry.type,
                        areaPath,
                        parent: parentTitle(entry),
                      }}
                      proposedLabel={`Proposed · ${entry.customerId ?? 'no Customer ID'}`}
                      existing={read}
                      existingId={match.id ?? undefined}
                      similarity={match.similarity}
                    />
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>
      )}

      <DecidedList items={decided} busy={busy} />
    </div>
  );
}
