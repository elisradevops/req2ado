import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UnattachedAssets } from './UnattachedAssets';
import type { DryRunDiffEntry } from './DiffTree';
import * as jobsApi from '../api/jobs';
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

  it('lists each one with why it has no item, loads previews only on demand, and counts only actionable items', async () => {
    vi.mocked(jobsApi.getFigureFile).mockClear();
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={vi.fn()} />);
    expect(screen.getByText('2 figures or tables need a decision before writing')).toBeInTheDocument();
    expect(within(screen.getByTestId('unattached-asset-f1')).getByText(/does not say where it is placed/)).toBeInTheDocument();
    expect(within(screen.getByTestId('unattached-asset-f2')).getByText(/judged decorative/)).toBeInTheDocument();
    expect(jobsApi.getFigureFile).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('unattached-asset-t4')).queryByRole('table')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('preview-toggle-t4'));
    expect(within(screen.getByTestId('unattached-asset-t4')).getByRole('table')).toHaveTextContent('18 V to 32 V');
    await userEvent.click(screen.getByTestId('preview-toggle-f1'));
    expect(jobsApi.getFigureFile).toHaveBeenCalledWith('j', 'f1');
  });

  it('folds to a compact summary strip when foldable, focuses the first select on openRequest, and moves focus after resolving', async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const onJumpToNode = vi.fn();
    const { rerender } = render(
      <UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} foldable onJumpToNode={onJumpToNode} openRequest={0} />,
    );
    const toggle = screen.getByRole('button', { name: /2 figures or tables need a decision before writing/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('unattached-asset-f1')).not.toBeInTheDocument();

    rerender(
      <UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} foldable onJumpToNode={onJumpToNode} openRequest={1} />,
    );
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('unattached-asset-f1')).toBeInTheDocument();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(document.getElementById('unattached-asset-select-f1'));

    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Not needed' }));
    expect(onResolve).toHaveBeenCalledWith('f1', 'not_needed', null);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(document.getElementById('unattached-asset-select-t4'));
  });

  it('marks one not needed, and shows a decision with Undo and Show in tree', async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const onJumpToNode = vi.fn();
    const { rerender } = render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} onJumpToNode={onJumpToNode} />);
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Not needed' }));
    expect(onResolve).toHaveBeenCalledWith('f1', 'not_needed', null);
    rerender(
      <UnattachedAssets
        jobId="j"
        warnings={[record({ f1: { decision: 'not_needed' }, t4: { decision: 'attached', targetLocalId: 'a' } })]}
        diff={diff}
        onResolve={onResolve}
        onJumpToNode={onJumpToNode}
      />,
    );
    expect(screen.getByText('Every figure and table not in an item has a decision')).toBeInTheDocument();
    expect(screen.getByTestId('unattached-asset-t4-decision')).toHaveTextContent('Attached to “Deliver 28 V DC (Requirement)”.');
    await userEvent.click(within(screen.getByTestId('unattached-asset-t4')).getByRole('button', { name: 'Show in tree' }));
    expect(onJumpToNode).toHaveBeenCalledWith('a');
    await userEvent.click(within(screen.getByTestId('unattached-asset-t4')).getByRole('button', { name: 'Undo' }));
    expect(onResolve).toHaveBeenLastCalledWith('t4', 'undo', null);
  });

  it('distinguishes similarly named targets by ID, type, and hierarchy and omits excluded branches', async () => {
    render(
      <UnattachedAssets
        jobId="j"
        warnings={[record()]}
        diff={[
          entry('e1', 'Power', { type: 'Epic' }),
          entry('f1', 'Power', { type: 'Feature', parentLocalId: 'e1' }),
          entry('r1', 'Output ripple', { type: 'Requirement', parentLocalId: 'f1', customerId: 'REQ-10' }),
          entry('excludedBranch', 'Excluded branch', { type: 'Feature', excluded: true }),
          entry('childOfExcluded', 'Hidden child', { type: 'Requirement', parentLocalId: 'excludedBranch' }),
        ]}
        onResolve={vi.fn()}
      />,
    );
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('combobox', { name: 'Attach to' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Choose an item',
      'Power (Epic)',
      'Power (Feature) in Power',
      'REQ-10 · Output ripple (Requirement) in Power',
    ]);
  });

  it('keeps Attach disabled until an item is chosen', () => {
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={vi.fn()} />);
    expect(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Attach' })).toBeDisabled();
  });

  it('shows every other row as unavailable while one decision saves, so a click there is never silently dropped', async () => {
    let finish: () => void = () => {};
    const onResolve = vi.fn().mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} />);
    await userEvent.click(within(screen.getByTestId('unattached-asset-f1')).getByRole('button', { name: 'Not needed' }));
    const other = within(screen.getByTestId('unattached-asset-t4')).getByRole('button', { name: 'Not needed' });
    expect(other).toBeDisabled();
    finish();
    await waitFor(() => expect(other).toBeEnabled());
    await userEvent.click(other);
    expect(onResolve).toHaveBeenLastCalledWith('t4', 'not_needed', null);
  });

  it('shows failure inline beside the action and preserves selection for retry', async () => {
    const onResolve = vi.fn().mockRejectedValue(new Error('409'));
    render(<UnattachedAssets jobId="j" warnings={[record()]} diff={diff} onResolve={onResolve} />);
    const row = screen.getByTestId('unattached-asset-f1');
    const combobox = within(row).getByRole('combobox', { name: 'Attach to' });
    await userEvent.click(combobox);
    await userEvent.click(screen.getByRole('option', { name: 'Deliver 28 V DC (Requirement)' }));
    await userEvent.click(within(row).getByRole('button', { name: 'Attach' }));
    expect(await screen.findByTestId('unattached-asset-f1-error')).toHaveTextContent('The decision was not saved.');
    expect(combobox).toHaveTextContent('Deliver 28 V DC (Requirement)');
    // The chosen item, not its internal id, is what a screen reader hears after the field's name.
    expect(combobox).toHaveAccessibleDescription('Deliver 28 V DC (Requirement)');
    // Focus goes back to Attach (it was disabled while saving), so the same key retries.
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Attach' })).toHaveFocus());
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
