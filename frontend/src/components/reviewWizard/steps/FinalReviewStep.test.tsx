import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { FinalReviewStep } from './FinalReviewStep';
import type { DryRunDiffEntry } from '../../DiffTree';
import type { WizardStep } from '../../../utils/reviewWizard';
import type { WarningKindGroup } from '../../../utils/warningKinds';
import { categoryLabel } from '../../../utils/qualityCategories';

function item(localId: string, title: string, grade: number, extra: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry {
  return {
    localId,
    parentLocalId: null,
    type: 'Requirement',
    title,
    description: '',
    action: 'create',
    qualityScore: grade,
    qualityCategoryScores: { clarity: grade },
    qualityFailedCategories: [],
    ...extra,
  } as unknown as DryRunDiffEntry;
}

// Both a low grade and an unmet condition: the low grade is the reason shown.
const p = item('p', 'Boiler heats in 90 s', 30, { qualityFailedCategories: ['clarity'] });
const q = item('q', 'Grinder stops on lid open', 85, { qualityFailedCategories: ['clarity'] });
const r = item('r', 'Water level in steps', 90);
const s = item('s', 'Cup sensor', 92);
const t = item('t', 'Milk frother', 70);
const u = item('u', 'Descale after 200 cycles', 88, { reviewed: true });
const v = item('v', 'Steam wand', 60, { excluded: true });
const w = item('w', 'Old panel', 75, { reviewed: true });

const kindGroups = [
  { kind: 'near_duplicate', group: 'review', nodeIds: ['r'], records: [{ raw: 'r1', nodeIds: ['r'], acknowledged: false }], meta: { title: 'Same as existing' } },
  { kind: 'note', group: 'info', nodeIds: ['s'], records: [{ raw: 'n1', nodeIds: ['s'] }], meta: { title: 'Note' } },
] as unknown as WarningKindGroup[];

function step(open: string[], here: string[] = [], earlier: string[] = []): WizardStep {
  const row = (status: 'open' | 'here' | 'earlier') => (id: string) => ({ id, target: 'item' as const, status });
  const rows = [...open.map(row('open')), ...here.map(row('here')), ...earlier.map(row('earlier'))];
  return { id: 'final', phase: 3, title: 'Final items review', rows, total: rows.length, open: open.length, decided: here.length + earlier.length };
}

function setup(open = ['s', 'r', 'p', 't', 'q'], here: string[] = [], earlier: string[] = []) {
  const decide = vi.fn().mockResolvedValue(true);
  const onOpenDetails = vi.fn();
  const entries = new Map([p, q, r, s, t, u, v, w].map((x) => [x.localId, x] as const));
  render(
    <FinalReviewStep step={step(open, here, earlier)} entries={entries} kindGroups={kindGroups} leftOutIds={new Set(['v'])} busy={false} decide={decide} onOpenDetails={onOpenDetails} />,
  );
  return { decide, onOpenDetails };
}

const rowIds = () => screen.queryAllByTestId(/^wizard-row-/).map((el) => el.getAttribute('data-testid')!.replace('wizard-row-', ''));

describe('FinalReviewStep', () => {
  it('action 1 shows only the items that need a look, lowest grade first, each with its grade and why', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'Look at the 3 items that need a look' })).toBeInTheDocument();
    expect(screen.getByText('Showing the 3 items that need a look, lowest grade first. 2 with no issues found wait for the next action.')).toBeInTheDocument();
    expect(rowIds()).toEqual(['p', 'q', 'r']);
    expect(within(screen.getByTestId('wizard-row-p')).getByText('Grade under 50%')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-p')).getByRole('img', { name: /Overall quality 30%/ })).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-q')).getByText(`Unmet: ${categoryLabel('clarity')}`)).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-r')).getByText('A warning is still open')).toBeInTheDocument();
  });

  it('Approve and Exclude act on every row of the action, in one request each', () => {
    const { decide } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Approve · all 3' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'reviewed', localIds: ['p', 'q', 'r'] });
    fireEvent.click(screen.getByRole('button', { name: 'Exclude · all 3' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'exclude', localIds: ['p', 'q', 'r'] });
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('a row click narrows the decision to it; Details opens the item without ticking the row', () => {
    const { decide, onOpenDetails } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Details for Water level in steps' }));
    expect(onOpenDetails).toHaveBeenCalledWith('r');
    expect(screen.getByTestId('wizard-row-r')).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(screen.getByTestId('wizard-row-q'));
    fireEvent.click(screen.getByRole('button', { name: 'Exclude · 1 selected' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'exclude', localIds: ['q'] });
  });

  it('Select all selects every row the action shows', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Select all 3' }));
    expect(screen.getByRole('button', { name: 'Approve · 3 selected' })).toBeInTheDocument();
    expect(rowIds().every((id) => screen.getByTestId(`wizard-row-${id}`).getAttribute('aria-selected') === 'true')).toBe(true);
  });

  it('action 2 offers the items with no issues found once nothing needs a look', () => {
    const { decide } = setup(['s', 't']);
    expect(screen.getByRole('heading', { name: 'Approve the 2 items with no issues found' })).toBeInTheDocument();
    expect(rowIds()).toEqual(['s', 't']);
    expect(within(screen.getByTestId('wizard-row-s')).getByText('No issues found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve · all 2' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'reviewed', localIds: ['s', 't'] });
  });

  it('decided rows read Approved / Excluded with Undo; one decided earlier has no Undo here', () => {
    const { decide } = setup(['s'], ['u', 'v'], ['w']);
    const decided = screen.getByRole('region', { name: 'Decided (3)' });
    expect(within(decided).getByText('Approved')).toBeInTheDocument();
    expect(within(decided).getByText('Excluded')).toBeInTheDocument();
    expect(within(decided).getByText('Decided earlier: Approved')).toBeInTheDocument();
    expect(within(decided).queryByRole('button', { name: 'Undo: Old panel' })).not.toBeInTheDocument();
    fireEvent.click(within(decided).getByRole('button', { name: 'Undo: Descale after 200 cycles' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'unreviewed', localIds: ['u'] });
    fireEvent.click(within(decided).getByRole('button', { name: 'Undo: Steam wand' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'include', localIds: ['v'] });
  });
});
