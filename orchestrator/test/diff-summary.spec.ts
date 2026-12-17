import { buildExclusionChecker, filterExcludedDiffEntries, isFlaggedDiffEntry, itemRelatives, summarizeDiffEntries } from '../src/modules/pipeline/diff-summary';

describe('summarizeDiffEntries', () => {
  it('aggregates create/reuse/dedup_skip counts', () => {
    const summary = summarizeDiffEntries([
      { action: 'create', type: 'Requirement', groundingScore: null, qualityScore: null },
      { action: 'create', type: 'Requirement', groundingScore: null, qualityScore: null },
      { action: 'reuse', type: 'Requirement', groundingScore: null, qualityScore: null },
      { action: 'dedup_skip', type: 'Requirement', groundingScore: null, qualityScore: null },
    ]);

    expect(summary).toEqual({ created: 2, reused: 1, dedupSkipped: 1, flagged: 0 });
  });

  it('counts an entry as flagged when groundingScore is below 0.2 or qualityScore is below 50', () => {
    const summary = summarizeDiffEntries([
      { action: 'create', type: 'Requirement', groundingScore: 0.1, qualityScore: null },
      { action: 'create', type: 'Requirement', groundingScore: null, qualityScore: 30 },
      { action: 'create', type: 'Requirement', groundingScore: 0.9, qualityScore: 95 },
    ]);

    expect(summary.flagged).toBe(2);
  });

  it('returns all zeros for an empty diff', () => {
    expect(summarizeDiffEntries([])).toEqual({ created: 0, reused: 0, dedupSkipped: 0, flagged: 0 });
  });

  it('ignores an unrecognized action value rather than miscounting it', () => {
    const summary = summarizeDiffEntries([
      { action: 'something_else', type: 'Requirement', groundingScore: null, qualityScore: null },
    ]);

    expect(summary).toEqual({ created: 0, reused: 0, dedupSkipped: 0, flagged: 0 });
  });

  it('counts a low-confidence entry in the flagged summary total', () => {
    const summary = summarizeDiffEntries([
      { action: 'create', type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'low' },
      { action: 'create', type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'high' },
    ]);

    // Flagged, but still fully counted as created -- low confidence flags for
    // review, it never excludes an item from an aggregate.
    expect(summary.flagged).toBe(1);
    expect(summary.created).toBe(2);
  });
});

describe('isFlaggedDiffEntry', () => {
  it('is false when both scores are null', () => {
    expect(isFlaggedDiffEntry({ groundingScore: null, qualityScore: null })).toBe(false);
  });

  it('is true exactly at the grounding threshold boundary (< 0.2)', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.19, qualityScore: null })).toBe(true);
    expect(isFlaggedDiffEntry({ groundingScore: 0.2, qualityScore: null })).toBe(false);
  });

  it('is true exactly at the quality threshold boundary (< 50)', () => {
    expect(isFlaggedDiffEntry({ groundingScore: null, qualityScore: 49 })).toBe(true);
    expect(isFlaggedDiffEntry({ groundingScore: null, qualityScore: 50 })).toBe(false);
  });

  it('never flags an Epic or Feature: only Requirements are scored and checked against the source', () => {
    for (const type of ['Epic', 'Feature']) {
      expect(isFlaggedDiffEntry({ type, groundingScore: 0.01, qualityScore: 5, qualityConfidence: 'low' })).toBe(false);
    }
  });

  it('flags a Requirement only below the base grounding threshold', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.1, qualityScore: 100 })).toBe(true);
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.3, qualityScore: 100 })).toBe(false);
  });

  it('flags a low-confidence entry whose scores are otherwise fine', () => {
    // SWEEP.md section 7: a low-confidence score is another condition that
    // sets the EXISTING flagged bit, not a new UI surface -- so an item the
    // model scored 95 with grounding 0.9 but told us it wasn't sure about
    // still reaches the reviewer's "Needs review" filter.
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'low' })).toBe(true);
  });

  it('does not flag high or medium confidence, nor an absent value', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'high' })).toBe(false);
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'medium' })).toBe(false);
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.9, qualityScore: 95, qualityConfidence: null })).toBe(false);
    // An older persisted diff entry has no key at all -- Job.dryRunDiff is a
    // JSON column with no migration, so this is the common real shape.
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.9, qualityScore: 95 })).toBe(false);
  });
});

describe('buildExclusionChecker / filterExcludedDiffEntries', () => {
  const requirement = { localId: 'req-1', parentLocalId: 'feat-1', action: 'create' };
  const feature = { localId: 'feat-1', parentLocalId: null, action: 'create', excluded: true };
  const unrelated = { localId: 'req-2', parentLocalId: null, action: 'create' };

  it('excludes a directly-excluded entry', () => {
    const isExcluded = buildExclusionChecker([feature]);
    expect(isExcluded(feature)).toBe(true);
  });

  it('excludes a descendant of an excluded ancestor, even though the descendant itself is not marked excluded', () => {
    const diff = [feature, requirement];
    const isExcluded = buildExclusionChecker(diff);
    expect(isExcluded(requirement)).toBe(true);
  });

  it('does not exclude an unrelated entry with no excluded ancestor', () => {
    const diff = [feature, requirement, unrelated];
    const isExcluded = buildExclusionChecker(diff);
    expect(isExcluded(unrelated)).toBe(false);
  });

  it('does not infinite-loop on a cyclic parentLocalId chain -- same cycle guard as confirm()\'s own isExcluded', () => {
    const a = { localId: 'a', parentLocalId: 'b', action: 'create' };
    const b = { localId: 'b', parentLocalId: 'a', action: 'create' };
    const isExcluded = buildExclusionChecker([a, b]);
    expect(isExcluded(a)).toBe(false);
  });

  it('treats an entry with no excluded field and no matching parent as not excluded (back-compat: entries predating the exclude feature)', () => {
    const legacy = { localId: 'n0', parentLocalId: null, action: 'create' };
    const isExcluded = buildExclusionChecker([legacy]);
    expect(isExcluded(legacy)).toBe(false);
  });

  it('filterExcludedDiffEntries removes an excluded entry and its whole subtree, keeping unrelated entries', () => {
    const diff = [feature, requirement, unrelated];
    const result = filterExcludedDiffEntries(diff);
    expect(result).toEqual([unrelated]);
  });

  it('filterExcludedDiffEntries returns every entry unchanged when nothing is excluded', () => {
    const diff = [
      { localId: 'n0', parentLocalId: null, action: 'create' },
      { localId: 'n1', parentLocalId: 'n0', action: 'reuse' },
    ];
    expect(filterExcludedDiffEntries(diff)).toEqual(diff);
  });
});

// Grading by KB conditions (2026-12-16): any unmet condition flags the item, whatever its overall average.
describe('isFlaggedDiffEntry: check-graded items', () => {
  it('flags a Requirement with a failed category even when its average is high', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: 93, qualityFailedCategories: ['Traceable?'] })).toBe(true);
  });

  it('does not flag a check-graded Requirement that meets every condition, or one with no graded category (null score)', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: 100, qualityFailedCategories: [] })).toBe(false);
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: null, qualityFailedCategories: [] })).toBe(false);
  });

  it('counts it in the summary', () => {
    expect(summarizeDiffEntries([{ action: 'create', type: 'Requirement', qualityScore: 93, qualityFailedCategories: ['T'] }]).flagged).toBe(1);
  });
});

// An item graded by KB conditions before its failed categories were stored (job c06e2753, PWR-010: Traceable? 0%, overall 86, no list) is still
// flagged: a category below 100% has an unmet condition. Mirrors the frontend's failedCategoriesOf (utils/diffFlagging.ts).
describe('isFlaggedDiffEntry: graded by conditions without a stored failed-category list', () => {
  const stored = {
    type: 'Requirement',
    qualityScore: 86,
    qualityChecks: [{ category: 'Traceable?', verdict: 'fail' }],
    qualityCategoryScores: { 'Complete?': 100, 'Traceable?': 0, completeness_as_requirement: 60 },
  };

  it('flags a category below 100%', () => {
    expect(isFlaggedDiffEntry(stored)).toBe(true);
  });

  it('does not flag when every graded category is at 100% (completeness aside), and the below-50 rule does not apply', () => {
    expect(isFlaggedDiffEntry({ ...stored, qualityScore: 40, qualityCategoryScores: { 'Complete?': 100, completeness_as_requirement: 40 } })).toBe(false);
  });

  it('keeps a stored list as it is, even an empty one', () => {
    expect(isFlaggedDiffEntry({ ...stored, qualityFailedCategories: [] })).toBe(false);
  });

  it('still flags a number-only item below 50', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: 40 })).toBe(true);
  });
});

describe('itemRelatives', () => {
  // Owner rule (2026-12-16): the model grades each item from the item and its parents/children.
  const diff = [
    { localId: 'e', parentLocalId: null, type: 'Epic', title: 'Power', description: '<p>Epic text</p>' },
    { localId: 'f', parentLocalId: 'e', type: 'Feature', title: 'Supply', description: 'Feature text' },
    { localId: 'r', parentLocalId: 'f', type: 'Requirement', title: 'Voltage', description: 'The PSU shall deliver 28 V.' },
    { localId: 'c', parentLocalId: 'r', type: 'Requirement', title: 'Ripple', description: 'Ripple below 50 mV.' },
  ];

  it('gives the ancestors nearest first and the direct children, each as type, title and text', () => {
    expect(itemRelatives(diff, 'r')).toEqual({
      parents: [
        { type: 'Feature', title: 'Supply', text: 'Feature text' },
        { type: 'Epic', title: 'Power', text: '<p>Epic text</p>' },
      ],
      children: [{ type: 'Requirement', title: 'Ripple', text: 'Ripple below 50 mV.' }],
    });
  });

  it('gives empty lists for a root with no children and stops on a cycle', () => {
    expect(itemRelatives([{ localId: 'x', parentLocalId: null, type: 'Requirement', title: 'X', description: '' }], 'x')).toEqual({ parents: [], children: [] });
    const cycle = [
      { localId: 'a', parentLocalId: 'b', type: 'Requirement', title: 'A', description: '' },
      { localId: 'b', parentLocalId: 'a', type: 'Feature', title: 'B', description: '' },
    ];
    expect(itemRelatives(cycle, 'a').parents.map((p) => p.title)).toEqual(['B']);
  });
});
