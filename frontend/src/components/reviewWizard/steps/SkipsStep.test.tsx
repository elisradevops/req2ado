import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SkipsStep } from './SkipsStep';
import { readExistingItems } from '../../../api/jobs';
import type { DryRunDiffEntry } from '../../DiffTree';
import type { WizardStep } from '../../../utils/reviewWizard';

vi.mock('../../../api/jobs', () => ({ readExistingItems: vi.fn() }));

function entry(localId: string, title: string, existingAdoId: number, extra: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry {
  return { localId, parentLocalId: 'p', type: 'Requirement', title, description: `${title}.`, action: 'dedup_skip', existingAdoId, similarity: 0.9, customerId: null, ...extra } as DryRunDiffEntry;
}

const parent = { localId: 'p', parentLocalId: null, type: 'Feature', title: 'Heating', description: '', action: 'create', customerId: null } as DryRunDiffEntry;
const a = entry('a', 'Boiler heats in 90 s', 4120);
const b = entry('b', 'Water level in 10 % steps', 4133);
const c = entry('c', 'Grinder stops on lid open', 4141);
const d = entry('d', 'Descale after 200 cycles', 4150, { skipApproved: true });

function step(open: string[], here: string[] = []): WizardStep {
  const rows = [...open.map((id) => ({ id, target: 'item' as const, status: 'open' as const })), ...here.map((id) => ({ id, target: 'item' as const, status: 'here' as const }))];
  return { id: 'skips', phase: 1, title: 'Skips to approve', rows, total: rows.length, open: open.length, decided: here.length };
}

function renderStep(s = step(['a', 'b', 'c'], ['d'])) {
  const decide = vi.fn().mockResolvedValue(true);
  const onOpenDetails = vi.fn();
  const entries = new Map([parent, a, b, c, d].map((e) => [e.localId, e] as const));
  render(
    <SkipsStep jobId="job-1" step={s} entries={entries} areaPath="proj\\Coffee" leftOutIds={new Set()} busy={false} decide={decide} onOpenDetails={onOpenDetails} />,
  );
  return { decide, onOpenDetails };
}

describe('SkipsStep', () => {
  beforeEach(() => {
    vi.mocked(readExistingItems).mockReset();
    vi.mocked(readExistingItems).mockResolvedValue({
      items: [{ id: 4120, title: 'Boiler heats to temperature', description: 'From cold.', customerId: null, type: 'Requirement', areaPath: 'proj\\Legacy', parentId: null, parentTitle: null }],
      missing: [4133, 4141],
    });
  });

  it('reads the matched items once when the step opens', async () => {
    renderStep();
    await waitFor(() => expect(readExistingItems).toHaveBeenCalledTimes(1));
    expect(readExistingItems).toHaveBeenCalledWith('job-1', [4120, 4133, 4141]);
    expect(await screen.findByText('Boiler heats to temperature')).toBeInTheDocument();
    expect(screen.getAllByText(/Near-duplicate of WI-4120/).length).toBeGreaterThan(0);
  });

  it('approves every open row with one decision when nothing is ticked', async () => {
    const { decide } = renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Approve skip · all 3' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({ decision: 'approve_skip', localIds: ['a', 'b', 'c'] });
  });

  it('narrows the decision to the ticked rows', async () => {
    const { decide } = renderStep();
    fireEvent.click(screen.getByTestId('wizard-row-a'));
    fireEvent.click(screen.getByTestId('wizard-row-c'));
    expect(screen.getByRole('heading', { name: 'Skip the 2 selected because they already exist, or create them as new' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create as new · 2 selected' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'create_as_new', localIds: ['a', 'c'], params: { linkTree: true, relateToExisting: false } });
  });

  it('sends the "If created as new" options', () => {
    const { decide } = renderStep();
    fireEvent.click(screen.getByRole('checkbox', { name: "Join this job's tree" }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Related link to the existing item' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create as new · all 3' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'create_as_new', localIds: ['a', 'b', 'c'], params: { linkTree: false, relateToExisting: true } });
  });

  it('Compare opens the field table without ticking the row; an unread item shows "not read"', async () => {
    renderStep();
    await waitFor(() => expect(readExistingItems).toHaveBeenCalled());
    const rowB = screen.getByTestId('wizard-row-b');
    fireEvent.click(within(rowB).getByRole('button', { name: 'Compare' }));
    expect(rowB).toHaveAttribute('aria-selected', 'false');
    expect(within(rowB).getByRole('button', { name: 'Hide' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('table', { name: 'Field by field: this file vs WI-4133' })).toBeInTheDocument();
    expect(screen.getAllByText('not read').length).toBeGreaterThan(0);
    expect(readExistingItems).toHaveBeenCalledTimes(1);
  });

  it('Details opens the item dialog and does not tick the row', () => {
    const { onOpenDetails } = renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Details for Boiler heats in 90 s' }));
    expect(onOpenDetails).toHaveBeenCalledWith('a');
    expect(screen.getByTestId('wizard-row-a')).toHaveAttribute('aria-selected', 'false');
  });

  it('lists the decided rows with their meaning, and Undo takes one back', () => {
    const { decide } = renderStep();
    expect(screen.getByRole('heading', { name: 'Decided (1)' })).toBeInTheDocument();
    expect(screen.getByText('Approve skip', { selector: 'span' })).toHaveClass('bg-info-soft');
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Descale after 200 cycles' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'unapprove_skip', localIds: ['d'] });
  });

  it('with one open row the buttons are just the decision', () => {
    renderStep(step(['a']));
    expect(screen.getByRole('heading', { name: 'Skip this item because it already exists, or create it as new' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve skip' })).toBeInTheDocument();
  });
});
