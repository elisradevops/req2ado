import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CustomerLinksCard } from './CustomerLinksCard';

const AFFECTS = 'Microsoft.VSTS.Common.Affects-Forward';
const cand = (adoId: number, over: Record<string, unknown> = {}) => ({ adoId, type: 'Requirement', title: `Triangle ${adoId}`, areaPath: 'Customer\\Shapes', parentId: adoId === 500 ? 77 : null, customerId: adoId === 500 ? 'X-ABC-124#' : 'X-ABC-124', ...over });
const link = (over: Record<string, unknown> = {}) => ({
  sourceLocalId: 'r1', referenceName: AFFECTS, displayName: 'Affects', targetKind: 'crossJob' as const, targetCustomerId: 'X-ABC-124', origin: 'customer_code' as const,
  resolutionStatus: 'needs_choice' as const, candidates: [cand(500), cand(731)], ...over,
});
const created = (traceLinks: unknown[]) => ({ localId: 'r1', action: 'create' as const, existingAdoId: null, customerId: '004.1-03', traceLinks: traceLinks as never });
const base = { orgUrl: 'https://tfs.example/tfs', project: 'Synthetic Project', canDecide: true, onChoose: vi.fn().mockResolvedValue(undefined) };

describe('CustomerLinksCard: choosing between several items', () => {
  it('lists each item with what tells them apart, and links only what is ticked', async () => {
    const onChoose = vi.fn().mockResolvedValue(undefined);
    render(<CustomerLinksCard {...base} onChoose={onChoose} entry={created([link()])} />);
    expect(screen.getByRole('heading', { name: 'Links to the customer’s requirement' })).toBeInTheDocument();
    const first = screen.getByTestId('customer-candidate-500');
    expect(first).toHaveTextContent('WI-500');
    expect(first).toHaveTextContent('Triangle 500');
    expect(first).toHaveTextContent('X-ABC-124#');
    expect(first).toHaveTextContent('Customer\\Shapes');
    expect(first).toHaveTextContent('WI-77');
    expect(within(first).getByRole('link', { name: /open work item 500 in azure devops/i })).toHaveAttribute('href', 'https://tfs.example/tfs/Synthetic%20Project/_workitems/edit/500');
    const button = screen.getByRole('button', { name: 'Link selected (0)' });
    expect(button).toBeDisabled(); // nothing is chosen for the reviewer
    await userEvent.click(within(first).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Link selected (1)' }));
    expect(onChoose).toHaveBeenCalledWith('X-ABC-124', [500]);
  });

  it('lets the reviewer link several, or none', async () => {
    const onChoose = vi.fn().mockResolvedValue(undefined);
    render(<CustomerLinksCard {...base} onChoose={onChoose} entry={created([link()])} />);
    await userEvent.click(within(screen.getByTestId('customer-candidate-500')).getByRole('checkbox'));
    await userEvent.click(within(screen.getByTestId('customer-candidate-731')).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Link selected (2)' }));
    expect(onChoose).toHaveBeenLastCalledWith('X-ABC-124', [500, 731]);
    await userEvent.click(screen.getByRole('button', { name: 'Don’t link' }));
    expect(onChoose).toHaveBeenLastCalledWith('X-ABC-124', []);
  });

  it('says it could not save, and keeps the choice open', async () => {
    const onChoose = vi.fn().mockRejectedValue(new Error('x'));
    render(<CustomerLinksCard {...base} onChoose={onChoose} entry={created([link()])} />);
    await userEvent.click(within(screen.getByTestId('customer-candidate-500')).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Link selected (1)' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not save the choice/i);
    expect(screen.getByTestId('customer-candidate-500')).toBeInTheDocument();
  });

  it('shows the picker without buttons once the review is closed', () => {
    render(<CustomerLinksCard {...base} canDecide={false} entry={created([link()])} />);
    expect(screen.queryByRole('button', { name: /link selected/i })).toBeNull();
    expect(within(screen.getByTestId('customer-candidate-500')).getByRole('checkbox')).toBeDisabled();
  });
});

describe('CustomerLinksCard: a choice made, and the other ends', () => {
  it('shows what will be linked, and reopens the choice from it', async () => {
    render(<CustomerLinksCard {...base} entry={created([link({ resolutionStatus: 'resolved', resolvedAdoId: 731 })])} />);
    const row = screen.getByTestId('customer-linked-731');
    expect(row).toHaveTextContent('Affects');
    expect(row).toHaveTextContent('WI-731');
    expect(row).toHaveTextContent('Triangle 731');
    expect(screen.queryByTestId('customer-candidate-500')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(within(screen.getByTestId('customer-candidate-731')).getByRole('checkbox')).toBeChecked();
    expect(within(screen.getByTestId('customer-candidate-500')).getByRole('checkbox')).not.toBeChecked();
  });

  it('says a declined link, and offers to choose again', () => {
    render(<CustomerLinksCard {...base} entry={created([link({ resolutionStatus: 'skipped' })])} />);
    expect(screen.getByText(/not linked/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose again' })).toBeInTheDocument();
  });

  it('says a code no item carries, and a lookup that failed, in plain words', () => {
    const { rerender } = render(<CustomerLinksCard {...base} entry={created([link({ resolutionStatus: 'unresolved', lookup: 'not_found', candidates: undefined })])} />);
    expect(screen.getByTestId('customer-lookup-note')).toHaveTextContent('X-ABC-124 is not in Azure DevOps. This item is created without a link.');
    rerender(<CustomerLinksCard {...base} entry={created([link({ resolutionStatus: 'unresolved', lookup: 'failed', candidates: undefined })])} />);
    expect(screen.getByTestId('customer-lookup-note')).toHaveTextContent('Azure DevOps could not be asked about X-ABC-124, so this item is created without a link.');
  });

  it('draws nothing for an item with no customer link', () => {
    const { container } = render(<CustomerLinksCard {...base} entry={created([])} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('CustomerLinksCard: filling an existing item\'s empty Customer ID', () => {
  const existing = (over: Record<string, unknown> = {}) => ({
    localId: 'r2', action: 'dedup_skip' as const, existingAdoId: 612, customerId: '004.2-02', customerIdField: 'Custom.CustomerId',
    traceLinks: [link({ sourceLocalId: 'r2', targetCustomerId: 'X-ABC-130', resolutionStatus: 'resolved', resolvedAdoId: 640 })] as never, ...over,
  });

  it('draws no customer links for an item that already exists (they are written only for items this job creates), only the fill', () => {
    render(<CustomerLinksCard {...base} onSetFill={vi.fn()} entry={existing()} />);
    expect(screen.queryByRole('heading', { name: 'Links to the customer’s requirement' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /fill its empty customer id/i })).not.toBeChecked();
  });

  it('opts in with the row\'s own ID first, and offers the customer code too', async () => {
    const onSetFill = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<CustomerLinksCard {...base} onSetFill={onSetFill} entry={existing()} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /fill its empty customer id/i }));
    expect(onSetFill).toHaveBeenCalledWith('004.2-02');
    rerender(<CustomerLinksCard {...base} onSetFill={onSetFill} entry={existing({ customerIdFill: { value: '004.2-02' } })} />);
    expect(screen.getByRole('radio', { name: /requirement id 004\.2-02/i })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /customer code X-ABC-130/i }));
    expect(onSetFill).toHaveBeenLastCalledWith('X-ABC-130');
    expect(screen.getByText(/written only if the field is still empty when you write/i)).toBeInTheDocument();
  });

  it('takes the opt-in back', async () => {
    const onSetFill = vi.fn().mockResolvedValue(undefined);
    render(<CustomerLinksCard {...base} onSetFill={onSetFill} entry={existing({ customerIdFill: { value: '004.2-02' } })} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /fill its empty customer id/i }));
    expect(onSetFill).toHaveBeenCalledWith(null);
  });

  it('offers no fill where the project has no Customer ID field, or the review is closed', () => {
    const { container, rerender } = render(<CustomerLinksCard {...base} onSetFill={vi.fn()} entry={existing({ customerIdField: undefined, traceLinks: [] })} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<CustomerLinksCard {...base} canDecide={false} onSetFill={vi.fn()} entry={existing({ traceLinks: [] })} />);
    expect(screen.getByRole('checkbox', { name: /fill its empty customer id/i })).toBeDisabled();
  });
});
