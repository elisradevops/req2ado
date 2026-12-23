// Review state shared by the page and the write bar: what is left out of the write, and "N of M reviewed".
// (The risk-ordered queue, review groups and clean-items approval that lived here went with the review wizard, decision 10.)

export interface ReviewQueueEntry {
  localId: string;
  parentLocalId: string | null;
  type: string;
  action: string;
  reviewed?: boolean;
  excluded?: boolean;
  qualityScore?: number | null;
  groundingScore?: number | null;
  qualityConfidence?: string | null;
  // Check-graded: the categories with an unmet condition (any puts the item in Check).
  qualityFailedCategories?: string[] | null;
}

// Whether an entry is excluded itself or sits under an excluded ancestor (confirm drops those too). `cache` lets a caller share results across many entries.
export function isExcludedWithAncestors(
  entry: ReviewQueueEntry,
  byId: Map<string, ReviewQueueEntry>,
  cache: Map<string, boolean> = new Map(),
): boolean {
  const cached = cache.get(entry.localId);
  if (cached !== undefined) return cached;
  // Set before recursing so a malformed parent cycle terminates.
  cache.set(entry.localId, false);
  const parent = entry.parentLocalId ? byId.get(entry.parentLocalId) : undefined;
  const result = !!entry.excluded || (parent ? isExcludedWithAncestors(parent, byId, cache) : false);
  cache.set(entry.localId, result);
  return result;
}

// "N of M reviewed" for the write bar (the Jobs list's count is the same rule, mirrored in the orchestrator's review-progress.ts).
// Reviewable = a new item (action 'create') that is not excluded, itself or through an excluded ancestor (confirm drops those too);
// reviewed = of those, the ones marked reviewed. Reuse and near-duplicate entries are not written, so they are not counted.
export function reviewProgress(entries: ReviewQueueEntry[]): { reviewed: number; reviewable: number } {
  const byId = new Map(entries.map((entry) => [entry.localId, entry]));
  const cache = new Map<string, boolean>();
  let reviewed = 0;
  let reviewable = 0;
  for (const entry of entries) {
    if (entry.action !== 'create' || isExcludedWithAncestors(entry, byId, cache)) continue;
    reviewable += 1;
    if (entry.reviewed) reviewed += 1;
  }
  return { reviewed, reviewable };
}
