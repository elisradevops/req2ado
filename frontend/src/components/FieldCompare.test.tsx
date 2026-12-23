import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { FieldCompare, compareFields, type ProposedFields } from './FieldCompare';
import type { ExistingItem } from '../api/jobs';

const proposed: ProposedFields = {
  title: 'Boiler shall reach brewing temperature within 90 s',
  description: '<p>From a cold start, the boiler shall reach 92-96 °C within 90 s at 230 V.</p>',
  customerId: 'CM-BLR-003',
  type: 'Requirement',
  areaPath: 'test-project\\Coffee Requirements',
  parent: 'Heating',
};

const existing: ExistingItem = {
  id: 4120,
  title: 'Boiler heats to brewing temperature within 90 seconds',
  description: '<div>From cold, the boiler reaches 92-96 °C within 90 seconds (230 V supply).</div>',
  customerId: 'CM-BLR-003',
  type: 'Requirement',
  areaPath: 'test-project\\Legacy\\2019 import',
  parentId: 3000,
  parentTitle: 'Heating',
};

describe('compareFields (decision 12)', () => {
  it('compares the six fields, as text, and counts the ones that differ', () => {
    const result = compareFields(proposed, existing);
    expect(result.rows.map((row) => [row.label, row.status])).toEqual([
      ['Title', 'differs'],
      ['Description', 'differs'],
      ['Customer ID', 'same'],
      ['Work item type', 'same'],
      ['Area path', 'differs'],
      ['Parent', 'same'],
    ]);
    expect(result.differ).toBe(3);
    expect(result.rows[1].left).not.toContain('<p>');
  });

  it('says "not read" for a field Azure DevOps did not return, and never counts it as differing', () => {
    const result = compareFields(proposed, { ...existing, customerId: null, parentId: null, parentTitle: null });
    expect(result.rows.find((row) => row.label === 'Customer ID')?.status).toBe('not read');
    expect(result.rows.find((row) => row.label === 'Parent')?.status).toBe('not read');
    expect(result.differ).toBe(3);
  });

  it('reads every field as "not read" when the item itself was not read', () => {
    const result = compareFields(proposed, null);
    expect(result.rows.every((row) => row.status === 'not read')).toBe(true);
    expect(result.differ).toBe(0);
    expect(result.overlap).toBeNull();
  });

  it('names a parent with only an id by its id', () => {
    expect(compareFields(proposed, { ...existing, parentTitle: null }).rows[5].right).toBe('WI-3000');
  });

  it('gives the word overlap of the descriptions', () => {
    const same = compareFields({ ...proposed, description: 'a b c' }, { ...existing, description: 'a b c' });
    expect(same.overlap).toBe(100);
  });
});

describe('FieldCompare', () => {
  it('shows the field table with the two sides, Same / Differs, and the summary line', () => {
    render(<FieldCompare proposed={proposed} proposedLabel="Proposed · CM-BLR-003" existing={existing} similarity={0.91} />);
    const table = screen.getByRole('table', { name: 'Field by field: this file vs WI-4120' });
    expect(within(table).getByRole('columnheader', { name: 'WI-4120 in Azure DevOps' })).toBeInTheDocument();
    const title = within(table).getByRole('row', { name: /^Title/ });
    expect(within(title).getByText('Differs')).toBeInTheDocument();
    // Differing words are marked on both sides.
    expect(within(title).getAllByText('reach', { selector: 'mark' }).length + within(title).getAllByText('heats', { selector: 'mark' }).length).toBeGreaterThan(1);
    expect(screen.getByText(/^Meaning similarity 91% · Word overlap \d+% \(description\) · 3 of 6 fields differ$/)).toBeInTheDocument();
  });

  it('shows "not read" in place of a missing value', () => {
    render(<FieldCompare proposed={proposed} proposedLabel="Proposed" existing={{ ...existing, customerId: null }} similarity={null} />);
    const row = screen.getByRole('row', { name: /^Customer ID/ });
    expect(within(row).getAllByText('not read')).toHaveLength(2);
    expect(screen.getByText(/^Meaning similarity not recorded · /)).toBeInTheDocument();
  });
});
