import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NodeDetailPanel } from './NodeDetailPanel';
import { ToastProvider } from './ToastProvider';
import type { DryRunDiffEntry } from './DiffTree';

// Owner decision 2026-12-15: the drafted business impact is marked AI-drafted, editable, and written to the job's field only once accepted.
const base: DryRunDiffEntry = {
  localId: 'e1', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'The unit shall report faults.', action: 'create', customerId: null,
  impact: { text: 'Lets the operator isolate a failed channel.' },
};

function renderPanel(entry: DryRunDiffEntry, props: Partial<React.ComponentProps<typeof NodeDetailPanel>> = {}) {
  return render(
    <ToastProvider>
      <NodeDetailPanel entry={entry} jobStatus="diff_ready" impactFieldName="Justification" {...props} />
    </ToastProvider>,
  );
}

describe('NodeDetailPanel business impact card', () => {
  it('shows nothing for an entry without an impact', () => {
    renderPanel({ ...base, impact: null });
    expect(screen.queryByTestId('impact-card')).not.toBeInTheDocument();
  });

  it('names the field, marks the text AI-drafted, says it is not written unless accepted, and accepts on click', async () => {
    const onSetImpact = vi.fn().mockResolvedValue(undefined);
    renderPanel(base, { onSetImpact });
    expect(screen.getByText(/business impact · justification/i)).toBeInTheDocument();
    expect(screen.getByTestId('impact-origin')).toHaveTextContent('AI-drafted');
    // Shown like the Proposed text (owner finding 2026-12-15): read as text, edited only after Edit.
    expect(screen.getByTestId('impact-text')).toHaveTextContent('Lets the operator isolate a failed channel.');
    expect(screen.queryByRole('textbox', { name: /business impact text/i })).not.toBeInTheDocument();
    expect(screen.getByText(/not written to justification unless you accept/i)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /accept impact/i }));
    expect(onSetImpact).toHaveBeenCalledWith('e1', { accepted: true });
  });

  it('saves an edit, and offers Remove for an emptied text', async () => {
    const onSetImpact = vi.fn().mockResolvedValue(undefined);
    renderPanel(base, { onSetImpact });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /edit business impact/i }));
    const box = screen.getByRole('textbox', { name: /business impact text/i });
    expect(box).toHaveValue('Lets the operator isolate a failed channel.');
    await user.clear(box);
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    await user.type(box, 'Keeps the bus up.');
    await user.click(screen.getByRole('button', { name: /save edit/i }));
    expect(onSetImpact).toHaveBeenCalledWith('e1', { text: 'Keeps the bus up.' });
  });

  it('Cancel leaves the edit without saving', async () => {
    const onSetImpact = vi.fn().mockResolvedValue(undefined);
    renderPanel(base, { onSetImpact });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /edit business impact/i }));
    await user.type(screen.getByRole('textbox', { name: /business impact text/i }), ' More.');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSetImpact).not.toHaveBeenCalled();
    expect(screen.getByTestId('impact-text')).toHaveTextContent('Lets the operator isolate a failed channel.');
  });

  it('says an accepted, edited impact is written, and Undo withdraws it', async () => {
    const onSetImpact = vi.fn().mockResolvedValue(undefined);
    renderPanel({ ...base, impact: { text: 'Edited.', edited: true }, impactAccepted: true }, { onSetImpact });
    expect(screen.getByTestId('impact-origin')).toHaveTextContent('AI-drafted, edited');
    expect(screen.getByText(/accepted — written to justification/i)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Undo' }));
    expect(onSetImpact).toHaveBeenCalledWith('e1', { accepted: false });
  });

  it('is read-only, with no controls, when the job has no field for it or the review is closed', () => {
    const onSetImpact = vi.fn();
    const { unmount } = renderPanel(base, { onSetImpact, impactFieldName: null });
    expect(screen.getByText(/has no field for the business impact/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit business impact/i })).not.toBeInTheDocument();
    unmount();
    renderPanel(base, { onSetImpact, jobStatus: 'succeeded' });
    expect(screen.queryByRole('button', { name: /accept impact/i })).not.toBeInTheDocument();
  });
});
