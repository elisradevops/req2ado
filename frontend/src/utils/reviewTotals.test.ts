import { describe, expect, it } from 'vitest';
import { reviewTotals, reviewTotalsLine } from './reviewTotals';

const e = (localId: string, over: Record<string, unknown> = {}) => ({ localId, parentLocalId: null, type: 'Requirement', action: 'create', ...over });

describe('reviewTotals', () => {
  // The job that showed 25 on the button and 21 in the dialog: 21 to create, 4 skipped as duplicates, 3 left out (an Epic, its Feature and one more).
  const diff = [
    e('e1', { type: 'Epic', excluded: true }),
    e('f1', { type: 'Feature', parentLocalId: 'e1' }),
    e('r0', { parentLocalId: 'f1' }),
    e('e2', { type: 'Epic' }),
    e('f2', { type: 'Feature', parentLocalId: 'e2' }),
    e('r1', { parentLocalId: 'f2' }),
    e('r2', { parentLocalId: 'f2' }),
    e('s1', { parentLocalId: 'f2', action: 'dedup_skip' }),
    e('s2', { parentLocalId: 'f2', action: 'dedup_skip' }),
  ];

  it('counts every item once, so the parts add up to the total', () => {
    const t = reviewTotals(diff);
    expect(t).toMatchObject({ total: 9, toCreate: 4, skipped: 2, reused: 0, leftOut: 3 });
    expect(t.toCreate + t.skipped + t.reused + t.leftOut).toBe(t.total);
    expect(t.toCreateByType).toEqual({ Epic: 1, Feature: 1, Requirement: 2 });
  });

  it('counts an item under an excluded parent as left out, whatever its action', () => {
    const t = reviewTotals([e('e1', { type: 'Epic', excluded: true }), e('s', { parentLocalId: 'e1', action: 'dedup_skip' })]);
    expect(t).toMatchObject({ toCreate: 0, skipped: 0, leftOut: 2 });
  });

  it('says it in one line, leaving out the parts that are 0', () => {
    expect(reviewTotalsLine(reviewTotals(diff))).toBe('9 proposed: 4 to create (1 Epic · 1 Feature · 2 Requirements) · 2 skipped as duplicates · 3 left out');
    expect(reviewTotalsLine(reviewTotals([e('a')]))).toBe('1 proposed: 1 to create (1 Requirement)');
    expect(reviewTotalsLine(reviewTotals([e('a', { action: 'dedup_skip' })]))).toBe('1 proposed: 0 to create · 1 skipped as duplicate');
    expect(reviewTotalsLine(reviewTotals([e('a', { action: 'reuse' })]))).toBe('1 proposed: 0 to create · 1 reused');
  });
});
