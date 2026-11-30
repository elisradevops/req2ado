import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DuplicateSkipApprovals } from './DuplicateSkipApprovals';

describe('DuplicateSkipApprovals', () => {
  it('shows nothing when every skip is decided', () => {
    const { container } = render(<DuplicateSkipApprovals localIds={[]} onShow={vi.fn()} onApproveAll={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says how many items wait for approval and that they will not be created until then', () => {
    render(<DuplicateSkipApprovals localIds={['a', 'b', 'c']} onShow={vi.fn()} onApproveAll={vi.fn()} />);
    expect(screen.getByText('3 items will not be created until you approve the skip')).toBeInTheDocument();
  });

  it('approves exactly the items it counted, only after the reviewer confirms that count', async () => {
    const onApproveAll = vi.fn().mockResolvedValue(undefined);
    render(<DuplicateSkipApprovals localIds={['a', 'b']} onShow={vi.fn()} onApproveAll={onApproveAll} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve all 2 skips…' }));
    expect(onApproveAll).not.toHaveBeenCalled();
    expect(screen.getByText('Approve skipping 2 items?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve 2 skips' }));
    expect(onApproveAll).toHaveBeenCalledWith(['a', 'b']);
  });

  it('does nothing when cancelled', async () => {
    const onApproveAll = vi.fn();
    render(<DuplicateSkipApprovals localIds={['a']} onShow={vi.fn()} onApproveAll={onApproveAll} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve all 1 skips…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onApproveAll).not.toHaveBeenCalled();
  });

  it('stays open and says nothing changed when the server refuses', async () => {
    const onApproveAll = vi.fn().mockRejectedValue(new Error('409'));
    render(<DuplicateSkipApprovals localIds={['a']} onShow={vi.fn()} onApproveAll={onApproveAll} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve all 1 skips…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve 1 skip' }));
    expect(await screen.findByText(/nothing changed/i)).toBeInTheDocument();
  });

  it('shows the items in the tree on request', async () => {
    const onShow = vi.fn();
    render(<DuplicateSkipApprovals localIds={['a']} onShow={onShow} onApproveAll={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(onShow).toHaveBeenCalled();
  });
});
