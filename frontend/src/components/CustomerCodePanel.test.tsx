import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CustomerCodeColumn, CustomerCodeStudy } from '../api/jobs';
import { ruleFor } from '../utils/customerCode';
import { CustomerCodePanel } from './CustomerCodePanel';

const segments: CustomerCodeColumn['shape']['segments'] = [{ kind: 'letters', min: 1, max: 1, case: 'upper' }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 1, max: 4 }];
const shape = { signature: 'L-D', words: '1 letter, dash, 1 to 4 digits', example: 'X-123', count: 4, segments };
const owner: CustomerCodeColumn = {
  label: 'Status/owner', rows: 6, with_code: 4, identity_like: false, shape, other_shapes: [],
  samples: [{ text: 'Revised input; see X-123', start: 19, end: 24 }],
  no_code: [{ row: 3, text: 'Mechanical\\Open' }, { row: 5, text: 'Approved / Owner_B' }], no_code_more: 0,
};
const ids: CustomerCodeColumn = {
  label: 'Requirement ID', rows: 6, with_code: 6, identity_like: true, shape: { ...shape, example: '004.1-01' }, other_shapes: [],
  samples: [{ text: '004.1-01', start: 0, end: 8 }], no_code: [], no_code_more: 0,
};
const other: CustomerCodeColumn = { ...owner, label: 'Discipline', with_code: 3, no_code: [], samples: [{ text: 'see Y-9', start: 4, end: 7 }] };
const study = (columns: CustomerCodeColumn[]): CustomerCodeStudy => ({ rule: ruleFor(owner), details: { columns, selected: null } });
const base = { open: true, onOpenChange: vi.fn(), study: study([owner, ids, other]), rule: ruleFor(owner), onUse: vi.fn() };

describe('CustomerCodePanel', () => {
  it('asks where the customer\'s code is and lists each column with its coverage, shape and a real cell', () => {
    render(<CustomerCodePanel {...base} />);
    expect(screen.getByRole('dialog', { name: 'Customer code column' })).toBeInTheDocument();
    const group = screen.getByRole('radiogroup', { name: /where is the customer.s requirement code/i });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('aria-label') ?? r.closest('label')?.textContent)).toHaveLength(3);
    const status = screen.getByTestId('customer-code-option-Status/owner');
    expect(status).toHaveTextContent('4 of 6 rows');
    expect(status).toHaveTextContent('1 letter, dash, 1 to 4 digits');
    expect(within(status).getByRole('radio')).toBeChecked();
  });

  it('lets the row\'s own ID column be chosen when those are the customer\'s codes, with a caution, and starts from another column', async () => {
    const onUse = vi.fn();
    render(<CustomerCodePanel {...base} onUse={onUse} />);
    const option = screen.getByTestId('customer-code-option-Requirement ID');
    expect(within(option).getByRole('radio')).toBeEnabled();
    expect(option).toHaveTextContent('probably each row’s own ID');
    expect(option).toHaveTextContent('Choose it only if these are the customer’s codes.');
    await userEvent.click(within(option).getByRole('radio'));
    await userEvent.click(screen.getByRole('button', { name: 'Use this column' }));
    expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ column: 'Requirement ID', enabled: true }));
  });

  it('lists the rows with no code in the chosen column, closed until opened', async () => {
    render(<CustomerCodePanel {...base} />);
    const toggle = screen.getByRole('button', { name: /2 rows have no code/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Mechanical\\Open')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByText('Mechanical\\Open')).toBeInTheDocument();
    expect(screen.getByText('Approved / Owner_B')).toBeInTheDocument();
  });

  it('uses the column it was given and hands back the rule with that column\'s own shape, switched on', async () => {
    const onUse = vi.fn();
    const onOpenChange = vi.fn();
    render(<CustomerCodePanel {...base} onUse={onUse} onOpenChange={onOpenChange} />);
    await userEvent.click(within(screen.getByTestId('customer-code-option-Discipline')).getByRole('radio'));
    await userEvent.click(screen.getByRole('button', { name: 'Use this column' }));
    expect(onUse).toHaveBeenCalledWith({ column: 'Discipline', segments, example: 'X-123', enabled: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('changes nothing on Cancel', async () => {
    const onUse = vi.fn();
    render(<CustomerCodePanel {...base} onUse={onUse} />);
    await userEvent.click(within(screen.getByTestId('customer-code-option-Discipline')).getByRole('radio'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onUse).not.toHaveBeenCalled();
  });

  it('starts from the best column when none was chosen yet', () => {
    render(<CustomerCodePanel {...base} rule={null} />);
    expect(within(screen.getByTestId('customer-code-option-Status/owner')).getByRole('radio')).toBeChecked();
  });
  it('lets the reviewer choose which shape to read when a column\'s codes take more than one, and hands back that shape', async () => {
    const second = { signature: 'D-D', words: '3 digits, dash, 2 digits', example: '123-45', count: 2, segments: [{ kind: 'digits', min: 3, max: 3 }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 2, max: 2 }] } as CustomerCodeColumn['shape'];
    const mixed = { ...owner, other_shapes: [second] };
    const onUse = vi.fn();
    render(<CustomerCodePanel {...base} study={study([mixed, ids])} rule={ruleFor(mixed)} onUse={onUse} />);
    const group = screen.getByRole('radiogroup', { name: 'Which shape to read' });
    expect(within(group).getByRole('radio', { name: '1 letter, dash, 1 to 4 digits' })).toBeChecked();
    await userEvent.click(within(group).getByRole('radio', { name: '3 digits, dash, 2 digits' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use this column' }));
    expect(onUse).toHaveBeenCalledWith({ column: 'Status/owner', segments: second.segments, example: '123-45', enabled: true });
  });

  it('lets the reviewer change the shape again and again, by the radio or its text, without leaving the column', async () => {
    const second = { signature: 'D-D', words: '3 digits, dash, 2 digits', example: '123-45', count: 2, segments: [{ kind: 'digits', min: 3, max: 3 }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 2, max: 2 }] } as CustomerCodeColumn['shape'];
    const mixed = { ...owner, other_shapes: [second] };
    const onUse = vi.fn();
    render(<CustomerCodePanel {...base} study={study([mixed, ids])} rule={ruleFor(mixed)} onUse={onUse} />);
    const group = screen.getByRole('radiogroup', { name: 'Which shape to read' });
    const first = () => within(group).getByRole('radio', { name: shape.words });
    const next = () => within(group).getByRole('radio', { name: second.words });
    await userEvent.click(next());
    expect(next()).toBeChecked();
    await userEvent.click(first());
    expect(first()).toBeChecked();
    expect(next()).not.toBeChecked();
    await userEvent.click(within(group).getByText(second.words));
    expect(next()).toBeChecked();
    expect(first()).not.toBeChecked();
    await userEvent.click(within(group).getByText(shape.words));
    expect(first()).toBeChecked();
    expect(within(screen.getByTestId('customer-code-option-Status/owner')).getAllByRole('radio')[0]).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Use this column' }));
    expect(onUse).toHaveBeenCalledWith(ruleFor(mixed, true, 0));
  });

  it('offers no shape choice for a column with one shape', () => {
    render(<CustomerCodePanel {...base} />);
    expect(screen.queryByRole('radiogroup', { name: 'Which shape to read' })).not.toBeInTheDocument();
  });
});
