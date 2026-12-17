import { describe, it, expect } from 'vitest';
import { failedCategoriesOf, flaggedDiffEntryReason, isCheckGraded, isFlaggedDiffEntry, isLowQualityEntry, isScoredType } from './diffFlagging';

describe('isFlaggedDiffEntry', () => {
  it('is false when both scores are null', () => {
    expect(isFlaggedDiffEntry({ groundingScore: null, qualityScore: null })).toBe(false);
  });

  it('is true when groundingScore is below 0.2', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.1, qualityScore: null })).toBe(true);
  });

  it('is true when qualityScore is below 50', () => {
    expect(isFlaggedDiffEntry({ groundingScore: null, qualityScore: 30 })).toBe(true);
  });

  it('is false when both scores are healthy', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95 })).toBe(false);
  });

  it('never flags an Epic or Feature, whatever its grounding, score or confidence: only Requirements are scored', () => {
    for (const type of ['Epic', 'Feature']) {
      expect(isFlaggedDiffEntry({ type, groundingScore: 0.01, qualityScore: 5, qualityConfidence: 'low' })).toBe(false);
      expect(flaggedDiffEntryReason({ type, groundingScore: 0.01, qualityScore: 5, qualityConfidence: 'low' })).toBeNull();
      expect(isLowQualityEntry({ type, qualityScore: 5 })).toBe(false);
    }
    expect(isScoredType('Requirement')).toBe(true);
    expect(isScoredType(undefined)).toBe(true);
    expect(isScoredType('Epic')).toBe(false);
  });

  it('flags a Requirement only below the base grounding threshold', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.1, qualityScore: 100 })).toBe(true);
    expect(isFlaggedDiffEntry({ type: 'Requirement', groundingScore: 0.3, qualityScore: 100 })).toBe(false);
  });

  it('flags a low-confidence entry whose scores are otherwise fine', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'low' })).toBe(true);
  });

  it('does not flag high or medium confidence', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'high' })).toBe(false);
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'medium' })).toBe(false);
  });

  it('does not flag an absent or null confidence value', () => {
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95, qualityConfidence: null })).toBe(false);
    expect(isFlaggedDiffEntry({ groundingScore: 0.9, qualityScore: 95 })).toBe(false);
  });
});

describe('flaggedDiffEntryReason', () => {
  it('is null when the entry is not flagged', () => {
    expect(flaggedDiffEntryReason({ groundingScore: 0.9, qualityScore: 95 })).toBeNull();
  });

  it('names low confidence specifically when scores are otherwise healthy', () => {
    // The exact case M2 exists for: every other visible number looks fine,
    // so the tooltip must not fall back to a generic grounding/quality
    // message -- it has to name confidence.
    const reason = flaggedDiffEntryReason({ groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'low' });
    expect(reason).toMatch(/unsure/i);
    expect(reason).not.toMatch(/grounding|quality score/i);
  });

  it('names low grounding when that is the only flagged condition', () => {
    const reason = flaggedDiffEntryReason({ groundingScore: 0.1, qualityScore: 95 });
    expect(reason).toMatch(/grounding/i);
    expect(reason).not.toMatch(/unsure/i);
  });

  it('names low quality when that is the only flagged condition', () => {
    const reason = flaggedDiffEntryReason({ groundingScore: 0.9, qualityScore: 10 });
    expect(reason).toMatch(/quality score/i);
    expect(reason).not.toMatch(/unsure|grounding/i);
  });

  it('combines all applicable reasons when more than one condition is flagged', () => {
    const reason = flaggedDiffEntryReason({ groundingScore: 0.1, qualityScore: 10, qualityConfidence: 'low' });
    expect(reason).toMatch(/grounding/i);
    expect(reason).toMatch(/quality score/i);
    expect(reason).toMatch(/unsure/i);
  });
});

// Owner decision 2026-12-15: any unmet KB condition puts the item in Check, whatever its average.
describe('grading by KB conditions', () => {
  it('flags an item with a failed category even at a high overall grade, and says which', () => {
    const entry = { type: 'Requirement', qualityScore: 93, qualityFailedCategories: ['Traceable?'] };
    expect(isFlaggedDiffEntry(entry)).toBe(true);
    expect(flaggedDiffEntryReason(entry)).toBe('Unmet condition: Traceable?');
    expect(flaggedDiffEntryReason({ ...entry, qualityFailedCategories: ['Traceable?', 'Measurable?'] })).toBe('Unmet conditions: Traceable?, Measurable?');
  });

  it('does not flag a check-graded item whose every judged condition is met, nor one with nothing graded', () => {
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: 100, qualityFailedCategories: [] })).toBe(false);
    expect(isFlaggedDiffEntry({ type: 'Requirement', qualityScore: null, qualityFailedCategories: [] })).toBe(false);
  });

  it('keeps the legacy below-50 rule for items graded by a number only', () => {
    expect(isLowQualityEntry({ type: 'Requirement', qualityScore: 40 })).toBe(true);
    expect(isLowQualityEntry({ type: 'Requirement', qualityScore: 40, qualityFailedCategories: ['Traceable?'] })).toBe(false);
  });

  it('never flags an Epic or Feature by its conditions', () => {
    expect(isFlaggedDiffEntry({ type: 'Feature', qualityScore: 50, qualityFailedCategories: ['Traceable?'] })).toBe(false);
  });
});

// An item graded by conditions before its failed categories were stored (job c06e2753, PWR-010: Traceable? 0%, overall 86, no list) is still
// in Check: the categories below 100% are its failed ones (a category grade is met ÷ judged, so below 100 means an unmet condition).
describe('an item graded by conditions without a stored failed-category list', () => {
  const stored = {
    type: 'Requirement',
    qualityScore: 86,
    qualityChecks: [{ category: 'Traceable?', verdict: 'fail' }] as never[],
    qualityCategoryScores: { 'Complete?': 100, 'Traceable?': 0, 'Singular?': 100, completeness_as_requirement: 60 },
  };

  it('fails the categories below 100%, never completeness', () => {
    expect(failedCategoriesOf(stored)).toEqual(['Traceable?']);
    expect(isCheckGraded(stored)).toBe(true);
    expect(isFlaggedDiffEntry(stored)).toBe(true);
    expect(flaggedDiffEntryReason(stored)).toContain('Unmet condition: Traceable?');
  });

  it('is not judged by the below-50 rule of number-only grading', () => {
    const allMet = { ...stored, qualityScore: 40, qualityCategoryScores: { 'Complete?': 100 } };
    expect(isLowQualityEntry(allMet)).toBe(false);
    expect(isFlaggedDiffEntry(allMet)).toBe(false);
  });

  it('keeps a stored list as it is, even an empty one', () => {
    expect(failedCategoriesOf({ ...stored, qualityFailedCategories: [] })).toEqual([]);
    expect(failedCategoriesOf({ ...stored, qualityFailedCategories: ['Singular?'] })).toEqual(['Singular?']);
  });

  it('derives nothing for an item graded by a number only (no check results)', () => {
    const legacy = { type: 'Requirement', qualityScore: 70, qualityCategoryScores: { 'Traceable?': 20 } };
    expect(failedCategoriesOf(legacy)).toEqual([]);
    expect(isCheckGraded(legacy)).toBe(false);
  });

  it('never fails an Epic or Feature', () => {
    expect(failedCategoriesOf({ ...stored, type: 'Feature' })).toEqual([]);
  });
});
