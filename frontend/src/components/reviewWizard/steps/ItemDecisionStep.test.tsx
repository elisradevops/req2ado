import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ItemDecisionStep } from './ItemDecisionStep';
import type { DryRunDiffEntry } from '../../DiffTree';
import type { WizardStep, WizardStepId } from '../../../utils/reviewWizard';
import { kindMeta, type WarningKindGroup } from '../../../utils/warningKinds';
import type { WarningRecord } from '../../../utils/warnings';

function entry(localId: string, title: string, extra: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry {
  return { localId, parentLocalId: 'p', type: 'Requirement', title, description: '', action: 'create', customerId: null, ...extra } as DryRunDiffEntry;
}

const parent = entry('p', 'Heating', { parentLocalId: null, type: 'Feature' });
const a = entry('a', 'Boiler heats in 90 s');
const b = entry('b', 'Water level in 10 % steps', { customerId: 'CR-7' });
const c = entry('c', 'Grinder stops on lid open');
const d = entry('d', 'Descale after 200 cycles', { reviewed: true });
const e = entry('e', 'Cup sensor', { excluded: true });
const f = entry('f', 'Earlier item', { reviewed: true });

function record(raw: string, nodeIds: string[], extra: Partial<WarningRecord> = {}): WarningRecord {
  return { kind: 'k', severity: 'warning', nodeIds, detail: {}, raw, ...extra };
}

function group(records: WarningRecord[], kind = 'k'): WarningKindGroup {
  return { kind, group: 'fix', meta: kindMeta(kind), records, nodeIds: [...new Set(records.flatMap((r) => r.nodeIds))], severities: ['warning'] };
}

function step(id: WizardStepId, rows: Array<[string, 'open' | 'here' | 'earlier']>, target: 'item' | 'record' = 'item'): WizardStep {
  const open = rows.filter(([, s]) => s === 'open').length;
  return { id, phase: id.startsWith('warn:') ? 2 : 1, title: 'A step', kind: 'k', rows: rows.map(([rid, status]) => ({ id: rid, target, status })), total: rows.length, open, decided: rows.length - open };
}

const ITEM_GROUP = group([record('Matched nothing: a', ['a']), record('Matched nothing: b, c', ['b', 'c']), record('d', ['d']), record('e', ['e']), record('f', ['f'])]);
const ITEM_ROWS: Array<[string, 'open' | 'here' | 'earlier']> = [
  ['a', 'open'],
  ['b', 'open'],
  ['c', 'open'],
  ['d', 'here'],
  ['e', 'here'],
  ['f', 'earlier'],
];

function renderStep({
  s = step('imported', ITEM_ROWS),
  kindGroup = ITEM_GROUP,
  reviewedIds = new Set(['d', 'f']),
  leftOutIds = new Set(['e']),
}: { s?: WizardStep; kindGroup?: WarningKindGroup; reviewedIds?: Set<string>; leftOutIds?: Set<string> } = {}) {
  const decide = vi.fn().mockResolvedValue(true);
  const unacknowledge = vi.fn().mockResolvedValue(true);
  const onOpenDetails = vi.fn();
  const entries = new Map([parent, a, b, c, d, e, f].map((x) => [x.localId, x] as const));
  render(
    <ItemDecisionStep
      step={s}
      entries={entries}
      kindGroup={kindGroup}
      reviewedIds={reviewedIds}
      leftOutIds={leftOutIds}
      busy={false}
      decide={decide}
      unacknowledge={unacknowledge}
      onOpenDetails={onOpenDetails}
    />,
  );
  return { decide, unacknowledge, onOpenDetails };
}

describe('ItemDecisionStep: items', () => {
  it('says how many items go with an excluded heading', () => {
    renderStep({ s: step('fix:k', [['p', 'open']]), kindGroup: group([record('Same title', ['p'])]), reviewedIds: new Set(), leftOutIds: new Set(['e']) });
    // a, b, c, d and f sit under it; e is already left out.
    expect(screen.getByRole('button', { name: 'Exclude (+5 under it)' })).toBeInTheDocument();
  });

  it('a step about changing items offers Keep as is and Open item, and no Exclude', () => {
    renderStep({ s: { ...step('warn:k', ITEM_ROWS), asks: 'change' } });
    expect(screen.getByRole('button', { name: 'Keep as is · all 3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Exclude/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open item for Boiler heats in 90 s' })).toBeInTheDocument();
  });

  it('excludes every open row with one decision when nothing is ticked', () => {
    const { decide } = renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Exclude · all 3' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({ decision: 'exclude', localIds: ['a', 'b', 'c'] });
  });

  it('narrows Mark reviewed to the ticked rows', () => {
    const { decide } = renderStep();
    fireEvent.click(screen.getByTestId('wizard-row-a'));
    fireEvent.click(screen.getByTestId('wizard-row-c'));
    expect(screen.getByRole('heading', { name: 'Create the 2 selected as they are, or exclude them' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed to create · 2 selected' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({ decision: 'reviewed', localIds: ['a', 'c'] });
  });

  it('a warning step offers Keep and Exclude; Keep marks the items reviewed', () => {
    const { decide } = renderStep({ s: step('warn:k', ITEM_ROWS) });
    expect(screen.queryByRole('button', { name: /Mark reviewed/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep · all 3' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'reviewed', localIds: ['a', 'b', 'c'] });
  });

  it('shows why each item is here, from the finding that names it', () => {
    renderStep();
    expect(within(screen.getByTestId('wizard-row-b')).getByText('Matched nothing: b, c')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-b')).getByText(/CR-7/)).toBeInTheDocument();
  });

  it('Details opens the item dialog and does not tick the row', () => {
    const { onOpenDetails } = renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Details for Water level in 10 % steps' }));
    expect(onOpenDetails).toHaveBeenCalledWith('b');
    expect(screen.getByTestId('wizard-row-b')).toHaveAttribute('aria-selected', 'false');
  });

  it('Undo takes a reviewed item back to open, and an excluded one back in; an earlier one has no Undo here', () => {
    const { decide } = renderStep();
    expect(screen.getByRole('heading', { name: 'Decided (3)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Descale after 200 cycles' }));
    expect(decide).toHaveBeenLastCalledWith({ decision: 'unreviewed', localIds: ['d'] });
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Cup sensor' }));
    expect(decide).toHaveBeenLastCalledWith({ decision: 'include', localIds: ['e'] });
    expect(screen.getByText(/Decided earlier/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo: Earlier item' })).not.toBeInTheDocument();
  });

  it('an item decided by accepting the whole kind is undone by unacknowledging the kind, never by unreviewed', () => {
    const accepted = group([record('All of them', ['a', 'b'], { acknowledged: true })]);
    const { decide, unacknowledge } = renderStep({ s: step('fix:k', [['a', 'here'], ['b', 'open']]), kindGroup: accepted, reviewedIds: new Set(), leftOutIds: new Set() });
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Boiler heats in 90 s' }));
    expect(unacknowledge).toHaveBeenCalledWith(['All of them']);
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('ItemDecisionStep: findings decided one by one', () => {
  const findings = group([record('Conflict 1', ['a', 'b']), record('Conflict 2', ['b', 'c']), record('Dropped block', []), record('Done', ['d'], { acknowledged: true }), record('Out', ['e'])]);
  const rows: Array<[string, 'open' | 'here' | 'earlier']> = [
    ['Conflict 1', 'open'],
    ['Conflict 2', 'open'],
    ['Done', 'here'],
    ['Out', 'here'],
  ];

  it('Keep acknowledges every open finding in one request', () => {
    const { decide } = renderStep({ s: step('warn:k', rows, 'record'), kindGroup: findings, reviewedIds: new Set(), leftOutIds: new Set(['e']) });
    fireEvent.click(screen.getByRole('button', { name: 'Keep · all 2' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({ decision: 'acknowledge', kind: 'k', raws: ['Conflict 1', 'Conflict 2'] });
  });

  it("Exclude leaves out the selected findings' items, each once", () => {
    const { decide } = renderStep({ s: step('fix:k', rows, 'record'), kindGroup: findings, reviewedIds: new Set(), leftOutIds: new Set(['e']) });
    fireEvent.click(screen.getByRole('button', { name: 'Exclude · all 2' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'exclude', localIds: ['a', 'b', 'c'] });
  });

  it('Exclude is off when the findings it would act on name no items', () => {
    renderStep({ s: step('fix:k', [['Dropped block', 'open']], 'record'), kindGroup: findings, reviewedIds: new Set(), leftOutIds: new Set() });
    expect(screen.getByRole('button', { name: 'Exclude' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark reviewed to create' })).toBeEnabled();
  });

  it('Undo unacknowledges an acknowledged finding, and includes the items of one left out', () => {
    const { decide, unacknowledge } = renderStep({ s: step('warn:k', rows, 'record'), kindGroup: findings, reviewedIds: new Set(), leftOutIds: new Set(['e']) });
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Done' }));
    expect(unacknowledge).toHaveBeenCalledWith(['Done']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Out' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'include', localIds: ['e'] });
  });

  it('a click on a finding row ticks it; on its checkbox it ticks once', () => {
    renderStep({ s: step('warn:k', rows, 'record'), kindGroup: findings, reviewedIds: new Set(), leftOutIds: new Set(['e']) });
    const row = screen.getByTestId('wizard-row-Conflict 2');
    fireEvent.click(within(row).getByRole('checkbox'));
    expect(row).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Keep · 1 selected' })).toBeInTheDocument();
  });
});
