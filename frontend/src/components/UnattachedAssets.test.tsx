import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UnattachedAssets } from './UnattachedAssets';
import type { DryRunDiffEntry } from './DiffTree';
import { computeWriteGate, unresolvedAssetCount } from '../utils/writeGate';

vi.mock('../api/jobs', () => ({ getFigureFile: vi.fn().mockResolvedValue(null) }));

const TABLE = '<table><tbody><tr><td>Input voltage</td><td>18 V to 32 V</td></tr></tbody></table>';

const record = (resolutions: Record<string, unknown> = {}) => ({
  kind: 'assets_unattached',
  severity: 'needs_review' as const,
  nodeIds: [],
  raw: '1 figure and 1 table of the document are not inside any requirement or section',
  detail: {
    figure_ids: ['f1', 'f2'],
    table_ids: ['t4'],
    where: { f1: 'position_unknown', f2: 'left_out', t4: 'not_in_reading' },
    relevance: { f1: 'uncertain', f2: 'decorative', t4: 'uncertain' },
    table_html: { t4: TABLE },
    resolutions,
  },
});

const entry = (localId: string, title: string, extra: Partial<DryRunDiffEntry> = {}) =>
  ({ localId, parentLocalId: null, type: 'Requirement', title, description: '', action: 'create', ...extra }) as DryRunDiffEntry;

const diff = [entry('a', 'Deliver 28 V DC'), entry('b', 'Left out', { excluded: true }), entry('c', 'Existing', { action: 'reuse' })];

describe('UnattachedAssets', () => {
  it('shows nothing when no figure or table is waiting', () => {
    const { container } = render(<UnattachedAssets jobId="j" warnings={[]} diff={diff} onResolve={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each one with why it has no item, shows a table as the table, and counts only those that may matter', () => {
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={vi.fn()} />);
    expect(screen.getByText('2 figures or tables need a decision before writing')).toBeInTheDocument();
    expect(within(screen.getByTestId('unattached-asset-f1')).getByText(/does not say where it is placed/)).toBeInTheDocument();
    expect(within(screen.getByTestId('unattached-asset-f2')).getByText(/judged decorative/)).toBeInTheDocument();
    expect(within(screen.getByTestId('unattached-asset-t4')).getByRole('table')).toHaveTextContent('18 V to 32 V');
  });

  it('marks one not needed, and shows a decision with Undo', async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} />);
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Not needed' }));
    expect(onResolve).toHaveBeenCalledWith('f1', 'not_needed', null);
    rerender(<UnattachedAssets jobId="j" warnings={[record({ f1: { decision: 'not_needed' }, t4: { decision: 'attached', targetLocalId: 'a' } })]} diff={diff} onResolve={onResolve} />);
    expect(screen.getByText('Every figure and table not in an item has a decision')).toBeInTheDocument();
    expect(screen.getByTestId('unattached-asset-t4-decision')).toHaveTextContent('Attached to “Deliver 28 V DC (Requirement)”.');
    await userEvent.click(within(screen.getByTestId('unattached-asset-t4')).getByRole('button', { name: 'Undo' }));
    expect(onResolve).toHaveBeenLastCalledWith('t4', 'undo', null);
  });

  it('names each item it can attach to with its type, so an Epic and the Feature titled like it are told apart', async () => {
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={[entry('e', 'Power', { type: 'Epic' }), entry('f', 'Power', { type: 'Feature' })]} onResolve={vi.fn()} />);
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('combobox', { name: 'Attach to' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose an item', 'Power (Epic)', 'Power (Feature)']);
  });

  it('keeps Attach disabled until an item is chosen', () => {
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={vi.fn()} />);
    expect(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Attach' })).toBeDisabled();
  });

  it('says so when a decision was not saved', async () => {
    const onResolve = vi.fn().mockRejectedValue(new Error('409'));
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} />);
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Not needed' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The decision was not saved.');
  });
});

describe('the Write gate counts figures and tables to place', () => {
  it('blocks Write while one that may matter has no decision, and a decision (or undo) moves the count', () => {
    expect(unresolvedAssetCount([record()])).toBe(2);
    const gate = computeWriteGate([], new Set(), [], new Set(), unresolvedAssetCount([record()]));
    expect(gate.blocked).toBe(true);
    expect(gate.blockers).toEqual([expect.objectContaining({ kind: 'asset_unresolved', remaining: 2 })]);
    expect(unresolvedAssetCount([record({ f1: { decision: 'not_needed' }, t4: { decision: 'attached', targetLocalId: 'a' } })])).toBe(0);
    expect(computeWriteGate([], new Set(), [], new Set(), 0).blocked).toBe(false);
  });
});
