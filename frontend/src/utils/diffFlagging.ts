// Mirrors orchestrator/src/modules/pipeline/diff-summary.ts's own
// isFlaggedDiffEntry thresholds exactly. Duplicated deliberately, not
// imported -- frontend and orchestrator are separate deployables with no
// shared package for a ~4-line pure function, same precedent as
// frontend/src/lib/canNest.ts (see that file's own doc comment for the
// "five build-infrastructure changes for a ~10-line pure function" reasoning).
export const LOW_GROUNDING_THRESHOLD = 0.2;
const LOW_QUALITY_THRESHOLD = 50;
// SWEEP.md section 7: the scoring model's own abstain channel (see
// ingestion's QualityConfidence docstring, app/workitem/model.py). A 'low'
// value means the model told us it couldn't really judge this item -- which
// is exactly a "a human should look at this" signal, so it piggybacks on the
// existing flagged mechanism rather than getting a UI surface of its own.
// Deliberately does NOT exclude the item from any count: the score is still
// the model's best answer and is still displayed, same as a low-grounding or
// low-quality item already is.
const LOW_CONFIDENCE = 'low';

// Only Requirements are scored and checked against the source. An Epic or Feature is a summary the tool wrote, so a score, the model's
// confidence in it and its word overlap with the source are never a reason to flag it (DESIGN.md §11.4.1, §11.4.5). Every flag below reads
// this one rule, so the tree, the review queue, the dialog and the server's summary cannot disagree.
/** An item the write will not create: a skipped duplicate or a reused item. Its wording is never written, so its quality is not the reviewer's to judge. */
export function isNotCreated(entry: { action?: string }): boolean {
  return entry.action === 'dedup_skip' || entry.action === 'reuse';
}

export function isScoredType(type?: string): boolean {
  return type !== 'Epic' && type !== 'Feature';
}

// Graded by the knowledge base's conditions (owner decision 2026-12-15): such an item carries its failed categories (empty: every judged
// condition met). Any unmet condition flags it, whatever its average; the below-50 rule is for items graded by a number only.
// The completeness gate (ingestion's completeness_as_requirement): part of the overall, never a category with conditions of its own.
const COMPLETENESS = 'completeness_as_requirement';

type ConditionGraded = {
  type?: string;
  qualityFailedCategories?: string[] | null;
  qualityChecks?: readonly unknown[] | null;
  qualityCategoryScores?: Record<string, number> | null;
};

// Graded by KB conditions: the item carries its failed categories, or (graded before that list was stored) its check results.
export function isCheckGraded(entry: ConditionGraded): boolean {
  return entry.qualityFailedCategories != null || (entry.qualityChecks?.length ?? 0) > 0;
}

// The stored list when there is one (empty: every judged condition met). An item graded by conditions before the list was stored fails the
// categories below 100%: a category grade is met ÷ judged, so anything below 100 has an unmet condition (owner rule, 2026-12-16).
export function failedCategoriesOf(entry: ConditionGraded): string[] {
  if (!isScoredType(entry.type)) return [];
  if (entry.qualityFailedCategories != null) return entry.qualityFailedCategories;
  if (!isCheckGraded(entry)) return [];
  return Object.entries(entry.qualityCategoryScores ?? {})
    .filter(([name, score]) => name !== COMPLETENESS && score < 100)
    .map(([name]) => name);
}

// The "low score" half of isFlaggedDiffEntry on its own, for callers that
// rank a low quality score above the other flags (the risk-ordered review queue). Legacy items only: a check-graded item is ranked by its
// failed categories instead.
export function isLowQualityEntry(entry: ConditionGraded & { qualityScore?: number | null }): boolean {
  return isScoredType(entry.type) && !isCheckGraded(entry) && entry.qualityScore != null && entry.qualityScore < LOW_QUALITY_THRESHOLD;
}

export function isFlaggedDiffEntry(entry: {
  type?: string;
  groundingScore?: number | null;
  qualityScore?: number | null;
  qualityConfidence?: string | null;
  qualityFailedCategories?: string[] | null;
  qualityChecks?: readonly unknown[] | null;
  qualityCategoryScores?: Record<string, number> | null;
}): boolean {
  if (!isScoredType(entry.type)) return false;
  return (
    (entry.groundingScore != null && entry.groundingScore < LOW_GROUNDING_THRESHOLD) ||
    isLowQualityEntry(entry) ||
    entry.qualityConfidence === LOW_CONFIDENCE ||
    failedCategoriesOf(entry).length > 0
  );
}

// Explains WHY isFlaggedDiffEntry returned true, for the existing "⚠ Review"
// chip's native `title` tooltip -- a row can be flagged purely on a low
// qualityConfidence while grounding and quality both look healthy, and
// without this the chip gives a reviewer no visible reason. Mirrors
// isFlaggedDiffEntry's own OR'd conditions exactly (same thresholds, same
// Requirement-only rule) so the tooltip can never disagree with why the
// chip is actually showing. Returns null when the entry isn't flagged.
export function flaggedDiffEntryReason(entry: {
  type?: string;
  groundingScore?: number | null;
  qualityScore?: number | null;
  qualityConfidence?: string | null;
  qualityFailedCategories?: string[] | null;
  qualityChecks?: readonly unknown[] | null;
  qualityCategoryScores?: Record<string, number> | null;
}): string | null {
  if (!isScoredType(entry.type)) return null;
  const reasons: string[] = [];
  const failed = failedCategoriesOf(entry);
  if (failed.length > 0) {
    reasons.push(`Unmet condition${failed.length > 1 ? 's' : ''}: ${failed.join(', ')}`);
  }
  if (entry.groundingScore != null && entry.groundingScore < LOW_GROUNDING_THRESHOLD) {
    reasons.push('Low grounding: little overlap with the source text');
  }
  if (isLowQualityEntry(entry)) {
    reasons.push('Low quality score');
  }
  if (entry.qualityConfidence === LOW_CONFIDENCE) {
    reasons.push('Model was unsure about this score');
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}
