import { useMemo, useState } from 'react';
import type { CustomerCandidate } from '../../../api/jobs';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Select } from '../../../ui/Select';
import { decisionTargets, type WizardStep } from '../../../utils/reviewWizard';
import type { DryRunDiffEntry } from '../../DiffTree';
import { DecidedList, type DecidedItem } from '../DecidedList';
import { DoThisNowCard } from '../DoThisNowCard';
import { HEADINGS_HIDE, ROW_STACKS } from '../rowLayout';
import { useRowSelection } from '../useRowSelection';
import type { WizardDecision } from '../useWizardDecisions';
import { DECISION_MEANING, DECISION_VARIANT, MEANING_TONE, decidedLabel, decidedOfItem, decisionButtonLabel } from '../wizardLabels';
import { DECISION_ICON, DetailsButton } from '../wizardVisuals';

// Step "Choose the customer requirement to link" (plan P3 U1, decision 5): one row per item whose customer code several existing items
// carry, each with its own "Links to" picker over the whole project. Action 1 fills every row that has exactly one item in a chosen area
// path; action 2 links the rows it filled; action 3 is the rest, chosen by hand, or Don't link. Nothing is saved until Link or Don't link.
// A choice cannot go back to "no choice" (the server only sets one), so a decided row offers Change, which brings its picker back.

interface CustomerTraceLink {
  origin?: string;
  targetCustomerId?: string;
  resolvedAdoId?: number;
  resolutionStatus: string;
  candidates?: CustomerCandidate[];
}

interface LinkRow {
  id: string;
  entry: DryRunDiffEntry;
  code: string;
  candidates: CustomerCandidate[];
  // Several customer codes on one item: still one row, deciding them one at a time; which one this is ("Code 1 of N").
  codeIndex: number;
  codeCount: number;
}

function customerLinks(entry: DryRunDiffEntry): CustomerTraceLink[] {
  return ((entry.traceLinks ?? []) as CustomerTraceLink[]).filter((link) => link.origin === 'customer_code' && (link.candidates?.length ?? 0) > 0);
}

// The code a row decides: its open choice first, else the one already made.
function linkRowOf(entry: DryRunDiffEntry): LinkRow | null {
  const links = customerLinks(entry);
  const link = links.find((l) => l.resolutionStatus === 'needs_choice') ?? links[0];
  if (!link?.targetCustomerId) return null;
  const codes = [...new Set(links.flatMap((l) => (l.targetCustomerId ? [l.targetCustomerId] : [])))];
  return { id: entry.localId, entry, code: link.targetCustomerId, candidates: link.candidates ?? [], codeIndex: codes.indexOf(link.targetCustomerId) + 1, codeCount: codes.length };
}

const inArea = (row: LinkRow, area: string) => row.candidates.filter((candidate) => candidate.areaPath === area);
const optionLabel = (candidate: CustomerCandidate) => `WI-${candidate.adoId} · ${candidate.areaPath} · ${candidate.title.replace(/^Customer:\s*/, '')}`;

export function CustomerLinkStep({
  step,
  entries,
  leftOutIds,
  busy,
  decide,
  onOpenDetails,
}: {
  step: WizardStep;
  entries: ReadonlyMap<string, DryRunDiffEntry>;
  leftOutIds: ReadonlySet<string>;
  busy: boolean;
  decide: (request: WizardDecision) => Promise<boolean>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  const [area, setArea] = useState('');
  // The item each row links to, as picked here (adoId as text; '' = nothing yet).
  const [linkTo, setLinkTo] = useState<Record<string, string>>({});
  const [areaFilled, setAreaFilled] = useState<ReadonlySet<string>>(new Set());
  // Decided rows brought back by Change.
  const [reopened, setReopened] = useState<ReadonlySet<string>>(new Set());

  const rows = useMemo(
    () =>
      step.rows
        .filter((row) => row.status === 'open' || (row.status === 'here' && reopened.has(row.id)))
        .flatMap((row) => {
          const entry = entries.get(row.id);
          const linkRow = entry ? linkRowOf(entry) : null;
          return linkRow ? [linkRow] : [];
        }),
    [step.rows, entries, reopened],
  );

  const byArea = rows.filter((row) => areaFilled.has(row.id));
  const action = rows.length === 0 ? 0 : !area && reopened.size === 0 ? 1 : byArea.length > 0 ? 2 : 3;
  const visible = action === 2 ? byArea : rows;
  const visibleIds = useMemo(() => visible.map((row) => row.id), [visible]);
  const selection = useRowSelection(visibleIds, onOpenDetails);
  const targets = decisionTargets(visibleIds, selection.selected);
  const selectedCount = selection.selected.size;

  const chosenOf = (row: LinkRow) => row.candidates.find((candidate) => String(candidate.adoId) === linkTo[row.id]) ?? null;
  const rowById = new Map(rows.map((row) => [row.id, row] as const));
  const withChoice = targets.flatMap((id) => {
    const row = rowById.get(id);
    const chosen = row ? chosenOf(row) : null;
    return row && chosen ? [{ localId: id, code: row.code, adoIds: [chosen.adoId] }] : [];
  });

  const areaOptions = useMemo(() => {
    const areas = [...new Set(rows.flatMap((row) => row.candidates.map((candidate) => candidate.areaPath)))];
    return areas
      .map((path) => ({ path, fills: rows.filter((row) => inArea(row, path).length === 1).length }))
      .sort((x, y) => y.fills - x.fills);
  }, [rows]);

  const fillFromArea = (path: string) => {
    const next = { ...linkTo };
    const filled = new Set<string>();
    for (const row of rows) {
      const here = inArea(row, path);
      if (here.length === 1) {
        next[row.id] = String(here[0].adoId);
        filled.add(row.id);
      }
    }
    setArea(path);
    setLinkTo(next);
    setAreaFilled(filled);
    selection.clear();
  };

  const run = (request: WizardDecision, ids: string[]) => {
    void decide(request).then((ok) => {
      if (!ok) return;
      selection.clear();
      setAreaFilled(new Set());
      setReopened((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
    });
  };

  const change = (row: LinkRow) => {
    const resolved = customerLinks(row.entry).filter((link) => link.targetCustomerId === row.code && link.resolutionStatus === 'resolved');
    setLinkTo((prev) => ({ ...prev, [row.id]: resolved.length === 1 ? String(resolved[0].resolvedAdoId) : '' }));
    setReopened((prev) => new Set([...prev, row.id]));
  };

  const decided: DecidedItem[] = step.rows
    .filter((row) => row.status !== 'open' && !reopened.has(row.id))
    .flatMap((row): DecidedItem[] => {
      const entry = entries.get(row.id);
      if (!entry) return [];
      const earlier = row.status === 'earlier';
      if (leftOutIds.has(row.id)) {
        const result = decidedOfItem('customerLinks', entry, true);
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
      }
      const linkRow = linkRowOf(entry);
      const mine = linkRow ? customerLinks(entry).filter((link) => link.targetCustomerId === linkRow.code) : [];
      const ids = mine.filter((link) => link.resolutionStatus === 'resolved' && link.resolvedAdoId != null).map((link) => `WI-${link.resolvedAdoId}`);
      const kind = ids.length > 0 ? 'link' : 'nolink';
      return [
        {
          id: row.id,
          title: entry.title,
          label: ids.length > 0 ? `Linked to ${ids.join(', ')}` : decidedLabel('nolink'),
          tone: MEANING_TONE[DECISION_MEANING[kind]],
          earlier,
          onChange: linkRow ? () => change(linkRow) : undefined,
        },
      ];
    });

  const card =
    action === 1
      ? { eyebrow: 'Action 1 of 3', title: 'Choose where your customer requirements live', hint: 'Every row that has exactly one item in that area path is filled. Nothing is saved yet.' }
      : action === 2
        ? {
            eyebrow: 'Action 2 of 3',
            title: `Link the ${byArea.length} filled ${byArea.length === 1 ? 'row' : 'rows'}`,
            hint: 'Each goes to the item shown in its row. Click rows first to link only some.',
          }
        : {
            eyebrow: 'Action 3 of 3',
            title: `Choose for the last ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`,
            hint: 'Choose an item in each row, then link. Rows without a choice stay. To decide only some, click their rows first.',
          };
  const showing =
    action === 2
      ? `Showing the ${byArea.length} rows the area path filled.${rows.length - byArea.length > 0 ? ` ${rows.length - byArea.length} more wait for the next action.` : ''}`
      : action === 3
        ? `Showing the ${rows.length} rows that still need a choice.`
        : '';

  const LinkIcon = DECISION_ICON.link;
  const NoLinkIcon = DECISION_ICON.nolink;

  return (
    <div className="flex flex-col gap-3">
      {action > 0 && (
        <DoThisNowCard
          eyebrow={card.eyebrow}
          title={card.title}
          hint={card.hint}
          extra={
            action === 1 ? (
              <div className="w-[360px] max-w-full">
                <Select aria-label="Area path where the customer requirements live" value={area} onChange={(event) => fillFromArea(event.target.value)} fullWidth wrap>
                  <option value="">Choose an area path…</option>
                  {areaOptions.map((option) => (
                    <option key={option.path} value={option.path}>
                      {`${option.path} (fills ${option.fills} of ${rows.length})`}
                    </option>
                  ))}
                </Select>
              </div>
            ) : undefined
          }
        >
          {action >= 2 && (
            <Button size="sm"
              variant={DECISION_VARIANT.link}
              disabled={busy || withChoice.length === 0}
              onClick={() => run({ decision: 'customer_link', items: withChoice }, withChoice.map((item) => item.localId))}
            >
              <LinkIcon className="h-4 w-4" aria-hidden="true" />
              {withChoice.length === 0 ? 'Link' : decisionButtonLabel('link', withChoice.length, selectedCount > 0 ? withChoice.length : 0)}
            </Button>
          )}
          {action === 3 && (
            <Button size="sm"
              variant={DECISION_VARIANT.nolink}
              disabled={busy || targets.length === 0}
              onClick={() => run({ decision: 'customer_link', items: targets.map((id) => ({ localId: id, code: rowById.get(id)!.code, adoIds: [] })) }, targets)}
            >
              <NoLinkIcon className="h-4 w-4" aria-hidden="true" />
              {decisionButtonLabel('nolink', targets.length, selectedCount)}
            </Button>
          )}
        </DoThisNowCard>
      )}

      {showing && <p className="px-5 text-meta text-ink-3">{showing}</p>}

      {action > 0 && (
        <div role="grid" aria-label="Customer links" aria-multiselectable="true" className="flex flex-col">
          <div role="row" className={cn('flex items-center gap-3 px-5 pb-1.5 text-meta font-semibold text-ink-3', HEADINGS_HIDE)}>
            <span role="columnheader" className="w-[15px]">
              <span className="sr-only">Selected</span>
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              Item
            </span>
            <span role="columnheader" className="w-[96px]">
              Customer ID
            </span>
            <span role="columnheader" className="min-w-0 flex-[1.3]">
              Links to
            </span>
            <span role="columnheader" className="w-[96px]">
              <span className="sr-only">Actions</span>
            </span>
          </div>
          {visible.map((row) => {
            const rowProps = selection.rowProps(row.id);
            const chosen = chosenOf(row);
            const here = area ? inArea(row, area).length : -1;
            const note = chosen
              ? `Customer ID ${chosen.customerId} · Parent ${chosen.parentId != null ? `WI-${chosen.parentId}` : 'none'}`
              : !area
                ? ''
                : here === 0
                  ? `No item in ${area}: choose another`
                  : here > 1
                    ? `${here} items in ${area}: choose one`
                    : 'Choose one, or fill from an area path above';
            return (
              <div
                key={row.id}
                role="row"
                data-testid={`wizard-row-${row.id}`}
                {...rowProps}
                className={cn(
                  'hoverable-row flex cursor-pointer items-start gap-3 border-t border-hairline px-5 py-2 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
                  ROW_STACKS,
                  rowProps['aria-selected'] && 'bg-accent-soft',
                )}
              >
                <span role="gridcell" className="pt-1.5">
                  <Checkbox checked={rowProps['aria-selected']} onCheckedChange={() => selection.toggle(row.id)} ariaLabel={`Select ${row.entry.title}`} tabIndex={-1} />
                </span>
                <span role="gridcell" className="min-w-0 flex-1 pt-1 font-semibold text-ink-1">
                  {row.entry.title}
                </span>
                <span role="gridcell" className="flex w-[96px] flex-col gap-0.5 pt-1">
                  <span className="font-mono text-meta text-ink-2">{row.code}</span>
                  {row.codeCount > 1 && <span className="text-meta text-ink-3">{`Code ${row.codeIndex} of ${row.codeCount}`}</span>}
                </span>
                <span role="gridcell" className="flex min-w-0 flex-[1.3] flex-col gap-0.5">
                  <Select
                    aria-label={`Links to, for ${row.entry.title}`}
                    value={linkTo[row.id] ?? ''}
                    onChange={(event) => setLinkTo((prev) => ({ ...prev, [row.id]: event.target.value }))}
                    fullWidth
                    wrap
                  >
                    <option value="">{`Choose… (${row.candidates.length} items carry this ID)`}</option>
                    {row.candidates.map((candidate) => (
                      <option key={candidate.adoId} value={String(candidate.adoId)}>
                        {optionLabel(candidate)}
                      </option>
                    ))}
                  </Select>
                  {note && <span className={cn('break-words text-meta', chosen ? 'text-ink-3' : 'font-semibold text-warning-ink')}>{note}</span>}
                </span>
                <span role="gridcell" className="flex w-[96px] flex-none justify-end pt-0.5">
                  <DetailsButton title={row.entry.title} onOpen={() => onOpenDetails(row.id)} />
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
