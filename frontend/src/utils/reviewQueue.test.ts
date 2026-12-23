import { describe, it, expect } from 'vitest';
import { isExcludedWithAncestors, reviewProgress, type ReviewQueueEntry } from './reviewQueue';

function entry(localId: string, overrides: Partial<ReviewQueueEntry> = {}): ReviewQueueEntry {
  return { localId, parentLocalId: null, type: 'Requirement', action: 'create', ...overrides };
}

describe('reviewProgress', () => {
  it('counts the new items still in the write, and how many of them are reviewed', () => {
    expect(reviewProgress([entry('a', { reviewed: true }), entry('b'), entry('c', { reviewed: true })])).toEqual({ reviewed: 2, reviewable: 3 });
  });

  it('leaves out items that are not written (reuse, near-duplicate), even when marked reviewed', () => {
    expect(
      reviewProgress([entry('a'), entry('r', { action: 'reuse', reviewed: true }), entry('d', { action: 'dedup_skip' })]),
    ).toEqual({ reviewed: 0, reviewable: 1 });
  });

  it('leaves out an excluded item and everything under an excluded ancestor', () => {
    expect(
      reviewProgress([
        entry('epic', { type: 'Epic', excluded: true }),
        entry('feature', { type: 'Feature', parentLocalId: 'epic' }),
        entry('req', { parentLocalId: 'feature', reviewed: true }),
        entry('kept', { reviewed: true }),
      ]),
    ).toEqual({ reviewed: 1, reviewable: 1 });
  });

  it('is zero of zero for an empty diff', () => {
    expect(reviewProgress([])).toEqual({ reviewed: 0, reviewable: 0 });
  });
});

describe('isExcludedWithAncestors', () => {
  it('is true for an excluded entry or one under an excluded ancestor, false otherwise, and survives a parent cycle', () => {
    const entries = [
      entry('root', { excluded: true }),
      entry('child', { parentLocalId: 'root' }),
      entry('free'),
      entry('loopA', { parentLocalId: 'loopB' }),
      entry('loopB', { parentLocalId: 'loopA' }),
    ];
    const byId = new Map(entries.map((e) => [e.localId, e]));
    expect(isExcludedWithAncestors(byId.get('root')!, byId)).toBe(true);
    expect(isExcludedWithAncestors(byId.get('child')!, byId)).toBe(true);
    expect(isExcludedWithAncestors(byId.get('free')!, byId)).toBe(false);
    expect(isExcludedWithAncestors(byId.get('loopA')!, byId)).toBe(false);
  });
});
