import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CustomerLinkMark } from './CustomerLinkMark';

const link = (over: Record<string, unknown> = {}) => ({
  sourceLocalId: 'r1',
  referenceName: 'Microsoft.VSTS.Common.Affects-Forward',
  displayName: 'Affects',
  targetKind: 'crossJob' as const,
  targetCustomerId: 'X-ABC-123',
  origin: 'customer_code' as const,
  resolutionStatus: 'resolved' as const,
  resolvedAdoId: 500,
  ...over,
});
const candidate = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'Customer\\Shapes', parentId: null, customerId: 'X-ABC-123' });

describe('CustomerLinkMark', () => {
  it('draws nothing for an item with no customer link, and for the other kinds of trace link', () => {
    const { container, rerender } = render(<CustomerLinkMark links={undefined} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<CustomerLinkMark links={[link({ origin: undefined }), link({ origin: 'existing_item' })]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says what the item will Affect, quietly, naming each existing item', () => {
    render(<CustomerLinkMark links={[link(), link({ resolvedAdoId: 731 })]} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Affects WI-500, WI-731');
  });

  it('makes each item a real link to Azure DevOps when it can', () => {
    render(<CustomerLinkMark links={[link()]} orgUrl="https://tfs.example/tfs" project="Synthetic Project" />);
    const anchor = screen.getByRole('link', { name: /WI-500/ });
    expect(anchor).toHaveAttribute('href', 'https://tfs.example/tfs/Synthetic%20Project/_workitems/edit/500');
    expect(anchor).toHaveAttribute('target', '_blank');
  });

  it('asks for a choice, in warning colours, with an icon and the number of matches', () => {
    render(<CustomerLinkMark links={[link({ resolutionStatus: 'needs_choice', resolvedAdoId: undefined, candidates: [candidate(500), candidate(731)] })]} />);
    const mark = screen.getByTestId('customer-link-mark');
    expect(mark).toHaveTextContent('Choose a link (2 matches)');
    expect(mark.className).toMatch(/text-warning-ink/);
    expect(mark.querySelector('svg')).not.toBeNull();
  });

  it('says a code with no item in Azure DevOps, a lookup that failed, and a link the reviewer declined', () => {
    const { rerender } = render(<CustomerLinkMark links={[link({ resolutionStatus: 'unresolved', resolvedAdoId: undefined, lookup: 'not_found', targetCustomerId: 'Y-QRS-7' })]} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Y-QRS-7 not found');
    rerender(<CustomerLinkMark links={[link({ resolutionStatus: 'unresolved', resolvedAdoId: undefined, lookup: 'failed' })]} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Customer lookup failed');
    rerender(<CustomerLinkMark links={[link({ resolutionStatus: 'skipped', resolvedAdoId: undefined })]} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Not linked');
  });

  it('shows the exception first when a row names several codes that ended differently', () => {
    render(
      <CustomerLinkMark
        links={[link(), link({ targetCustomerId: 'X-ABC-124', resolutionStatus: 'needs_choice', resolvedAdoId: undefined, candidates: [candidate(1), candidate(2), candidate(3)] })]}
      />,
    );
    const text = screen.getByTestId('customer-link-mark').textContent ?? '';
    expect(text.indexOf('Choose a link (3 matches)')).toBeLessThan(text.indexOf('Affects WI-500'));
  });
});
