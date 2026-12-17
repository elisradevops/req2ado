import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CustomerCodeColumn, CustomerCodeStudy } from '../api/jobs';
import { ruleFor } from '../utils/customerCode';
import { CustomerCodeSection } from './CustomerCodeSection';

const segments: CustomerCodeColumn['shape']['segments'] = [{ kind: 'letters', min: 1, max: 1, case: 'upper' }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 1, max: 4 }];
const owner: CustomerCodeColumn = {
  label: 'Status/owner', rows: 6, with_code: 4, identity_like: false,
  shape: { signature: 'L-D', words: '1 letter, dash, 1 to 4 digits', example: 'X-123', count: 4, segments },
  other_shapes: [], samples: [{ text: 'Revised input; see X-123', start: 19, end: 24 }], no_code: [{ row: 3, text: 'Mechanical\\Open' }], no_code_more: 0,
};
const study = (over: Partial<CustomerCodeStudy> = {}): CustomerCodeStudy => ({
  rule: { column: 'Status/owner', segments, example: 'X-123', enabled: true }, details: { columns: [owner], selected: null }, ...over,
});
const base = { status: 'ready' as const, study: study(), rule: ruleFor(owner), affects: true as boolean | null, onToggle: vi.fn(), onChangeColumn: vi.fn() };

describe('CustomerCodeSection', () => {
  it('shows the column, how many rows have a code, a real cell with the code marked, and the rows that get no link', () => {
    render(<CustomerCodeSection {...base} />);
    expect(screen.getByRole('heading', { name: 'Customer requirements' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /link rows to the customer requirement they name/i })).toBeChecked();
    const card = screen.getByTestId('customer-code-card');
    expect(card).toHaveTextContent('Status/owner');
    expect(card).toHaveTextContent('4 of 6 rows have a code');
    expect(within(card).getByText('X-123').closest('.font-mono')).not.toBeNull(); // the matched part is set apart, in mono
    expect(card).toHaveTextContent('2 rows have no code and get no link.');
    expect(screen.getByRole('button', { name: 'Change column' })).toBeInTheDocument();
  });

  it('is absent when the file has no column a code could be read from', () => {
    const { container } = render(<CustomerCodeSection {...base} study={study({ rule: null, details: { columns: [], selected: null } })} rule={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is absent before the study starts, and a failed study says rows are made without links, quietly', () => {
    const { container, rerender } = render(<CustomerCodeSection {...base} status="idle" study={null} rule={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<CustomerCodeSection {...base} status="error" study={null} rule={null} />);
    expect(screen.getByRole('note')).toHaveTextContent(/could not check/i);
  });

  it('keeps its place with a skeleton while the study runs, and the box cannot be ticked yet', () => {
    render(<CustomerCodeSection {...base} status="loading" study={null} rule={null} />);
    expect(screen.getByRole('heading', { name: 'Customer requirements' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(screen.getByTestId('customer-code-skeleton')).toHaveAttribute('aria-busy', 'true');
  });

  it('hides the card when the box is cleared, and says nothing is linked', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(<CustomerCodeSection {...base} onToggle={onToggle} />);
    await userEvent.click(screen.getByRole('checkbox'));
    expect(onToggle).toHaveBeenCalledWith(false);
    rerender(<CustomerCodeSection {...base} rule={ruleFor(owner, false)} onToggle={onToggle} />);
    expect(screen.queryByTestId('customer-code-card')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('asks the user to choose a column when none was proposed, and ticking the box starts that choice', async () => {
    const onToggle = vi.fn();
    render(<CustomerCodeSection {...base} study={study({ rule: null })} rule={null} onToggle={onToggle} />);
    expect(screen.getByRole('note')).toHaveTextContent(/no column holds a code in at least half its rows/i);
    await userEvent.click(screen.getByRole('checkbox'));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('is switched off with the reason when the project has no Affects link type', () => {
    render(<CustomerCodeSection {...base} affects={false} rule={ruleFor(owner, false)} />);
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByRole('note')).toHaveTextContent(/no Affects link type/i);
    expect(screen.queryByTestId('customer-code-card')).not.toBeInTheDocument();
  });

  it('does not claim the link type is missing when it could not be read', () => {
    render(<CustomerCodeSection {...base} affects={null} />);
    expect(screen.getByRole('checkbox')).toBeEnabled();
    expect(screen.queryByText(/no Affects link type/i)).not.toBeInTheDocument();
  });

  it('opens the column panel from the card', async () => {
    const onChange = vi.fn();
    render(<CustomerCodeSection {...base} onChangeColumn={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Change column' }));
    expect(onChange).toHaveBeenCalled();
  });
});
