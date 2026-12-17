import { describe, expect, it } from 'vitest';
import type { CustomerCodeColumn, CustomerCodeStudy } from '../api/jobs';
import { bestChoosable, columnOf, initialRule, looksLikeOwnId, ruleFor, rowFigures, ruleToSend } from './customerCode';

const segments: CustomerCodeColumn['shape']['segments'] = [
  { kind: 'letters', min: 1, max: 1, case: 'upper' },
  { kind: 'separator', text: '-' },
  { kind: 'digits', min: 1, max: 4 },
];
const shape = { signature: 'L-D', words: '1 letter, dash, 1 to 4 digits', example: 'X-123', count: 4, segments };
const column = (label: string, over: Partial<CustomerCodeColumn> = {}): CustomerCodeColumn => ({
  label, rows: 6, with_code: 4, identity_like: false, shape, other_shapes: [], samples: [], no_code: [], no_code_more: 0, ...over,
});
const study = (columns: CustomerCodeColumn[], proposed = true): CustomerCodeStudy => ({
  rule: proposed ? { column: columns[0].label, segments, example: 'X-123', enabled: true } : null,
  details: { columns, selected: null },
});

describe('customer code choice', () => {
  it('reads a column with the shape the study found in it', () => {
    expect(ruleFor(column('Status/owner'))).toEqual({ column: 'Status/owner', segments, example: 'X-123', enabled: true });
    expect(ruleFor(column('Status/owner'), false).enabled).toBe(false);
  });

  it('starts from the best column that is not the row\'s own ID, but still lets that one be chosen when it is all there is', () => {
    const ids = column('Requirement ID', { identity_like: true, with_code: 6 });
    const owner = column('Status/owner');
    expect(looksLikeOwnId(ids)).toBe(true);
    expect(bestChoosable(study([ids, owner]))?.label).toBe('Status/owner');
    expect(bestChoosable(study([ids], false))?.label).toBe('Requirement ID');
    expect(bestChoosable(study([], false))).toBeNull();
  });

  it('starts from the proposal, on, or from nothing when none was proposed', () => {
    expect(initialRule(study([column('Status/owner')]))).toMatchObject({ column: 'Status/owner', enabled: true });
    expect(initialRule(study([column('Status/owner')], false))).toBeNull();
  });

  it('finds the chosen column however its heading is cased', () => {
    const s = study([column('Status/owner')]);
    expect(columnOf(s, { ...ruleFor(column('status/OWNER')) })?.label).toBe('Status/owner');
    expect(columnOf(s, null)).toBeNull();
  });

  it('counts the rows with and without a code for the chosen column, and none while it is off', () => {
    const s = study([column('Status/owner')]);
    expect(rowFigures(s, ruleFor(column('Status/owner')))).toEqual({ withCode: 4, withoutCode: 2 });
    expect(rowFigures(s, ruleFor(column('Status/owner'), false))).toBeNull();
  });

  it('sends the rule, on or off, only when the file has a column to choose from', () => {
    const s = study([column('Status/owner')]);
    const off = ruleFor(column('Status/owner'), false);
    expect(ruleToSend(s, off)).toEqual(off);
    expect(ruleToSend(study([], false), off)).toBeUndefined();
    expect(ruleToSend(null, off)).toBeUndefined();
    expect(ruleToSend(s, null)).toBeUndefined();
  });
});
