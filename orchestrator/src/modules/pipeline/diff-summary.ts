// Extracted verbatim from JobsService.getSummary's own filters (see that
// method, which now delegates here) so a batch-level rollup (BatchService,
// NEW-05) can sum the exact same create/reuse/dedup_skip/flagged vocabulary
// per file instead of re-implementing it and risking drift between the two.

// Mirrors frontend/src/pages/JobStatus.tsx's needsReview() thresholds --
// duplicated (not imported) because frontend and orchestrator are separate
// deployables with no shared package for these constants, same as that
// file's own comment mirroring ingestion's llm_leveling thresholds.
const LOW_GROUNDING_THRESHOLD = 0.2;
const LOW_QUALITY_THRESHOLD = 50;
// SWEEP.md section 7: the scoring model's own abstain channel (see
// ingestion's QualityConfidence docstring, app/workitem/model.py). A 'low'
// value means the model told us it couldn't really judge this item -- which
// is exactly a "a human should look at this" signal, so it piggybacks on the
// existing flagged mechanism rather than getting a UI surface of its own.
// Deliberately does NOT exclude the item from any count below: the score is
// still the model's best answer and is still displayed, same as a
// low-grounding or low-quality item already is.
const LOW_CONFIDENCE = 'low';

export interface DiffSummary {
  created: number;
  reused: number;
  dedupSkipped: number;
  flagged: number;
}

export interface DiffEntryForExclusion {
  localId: string;
  parentLocalId: string | null;
  excluded?: boolean;
}

// The one ancestry-walk exclusion rule: excluding a parent excludes its whole subtree too, even when a descendant isn't itself marked
// excluded. JobsService.confirm(), the pre-confirm summary and the write preview (write-plan.ts) all use it, so they cannot disagree about
// what a write drops. Generic over T so both getSummary()'s narrower diff shape and BatchService's per-job diff shape can use it.
export function buildExclusionChecker<T extends DiffEntryForExclusion>(diff: T[]): (entry: T) => boolean {
  const diffById = new Map(diff.map((entry) => [entry.localId, entry] as const));
  return function isExcluded(entry: T): boolean {
    let current: T | undefined = entry;
    const visited = new Set<string>();
    while (current) {
      if (current.excluded) return true;
      if (visited.has(current.localId)) return false;
      visited.add(current.localId);
      current = current.parentLocalId ? diffById.get(current.parentLocalId) : undefined;
    }
    return false;
  };
}

interface HeadingEntry extends DiffEntryForExclusion {
  type?: string;
  action?: string;
  existingAdoId?: number | null;
}

// New Epics and Features whose requirements all already exist in Azure DevOps: none under them is to be created and at least one is
// skipped or reused. Writing one would add an empty second copy of a heading, so a write leaves it out. Never stored: "Create as new"
// on a requirement under it brings it back. The frontend mirrors this rule (utils/reviewQueue.ts coveredHeadingIds).
export function coveredHeadingIds(diff: ReadonlyArray<HeadingEntry>): Set<string> {
  const byId = new Map(diff.map((entry) => [entry.localId, entry] as const));
  const isExcluded = buildExclusionChecker([...diff]);
  const holdsNew = new Set<string>();
  const holdsExisting = new Set<string>();
  for (const entry of diff) {
    if (entry.type !== 'Requirement' || isExcluded(entry)) continue;
    const exists = (entry.action === 'reuse' || entry.action === 'dedup_skip') && entry.existingAdoId != null;
    const into = exists ? holdsExisting : entry.action === 'create' ? holdsNew : null;
    if (into === null) continue;
    const seen = new Set<string>();
    for (let id = entry.parentLocalId; id && !seen.has(id); id = byId.get(id)?.parentLocalId ?? null) {
      seen.add(id);
      into.add(id);
    }
  }
  const isNewHeading = (entry: HeadingEntry) => entry.type !== undefined && entry.type !== 'Requirement' && entry.action === 'create';
  const covered = new Set(
    diff.filter((entry) => isNewHeading(entry) && holdsExisting.has(entry.localId) && !holdsNew.has(entry.localId)).map((entry) => entry.localId),
  );
  // A heading with no requirements of its own, under a covered one, would be left with no parent.
  for (let added = true; added; ) {
    added = false;
    for (const entry of diff) {
      if (covered.has(entry.localId) || !isNewHeading(entry) || holdsNew.has(entry.localId)) continue;
      if (entry.parentLocalId && covered.has(entry.parentLocalId)) added = covered.add(entry.localId).has(entry.localId);
    }
  }
  return covered;
}

/** A parent or child of a diff entry, as the model reads it beside the entry when it grades it. */
export interface RelativeItem {
  type: string;
  title: string;
  text: string;
}

export interface ItemRelatives {
  parents: RelativeItem[];
  children: RelativeItem[];
}

interface DiffEntryForRelatives {
  localId: string;
  parentLocalId: string | null;
  type: string;
  title: string;
  description: string;
}

// The entry's place in the tree, sent with it to grading (owner rule, 2026-12-16: the model grades each item from the item and its
// parents/children): its ancestors nearest first, and the entries directly under it. Ingestion reads the HTML as text and cuts long ones.
export function itemRelatives<T extends DiffEntryForRelatives>(diff: T[], localId: string): ItemRelatives {
  const byId = new Map(diff.map((entry) => [entry.localId, entry] as const));
  const view = (entry: T): RelativeItem => ({ type: entry.type, title: entry.title, text: entry.description });
  const parents: RelativeItem[] = [];
  const visited = new Set<string>([localId]);
  let parent = byId.get(byId.get(localId)?.parentLocalId ?? '');
  while (parent && !visited.has(parent.localId)) {
    visited.add(parent.localId);
    parents.push(view(parent));
    parent = parent.parentLocalId ? byId.get(parent.parentLocalId) : undefined;
  }
  return { parents, children: diff.filter((entry) => entry.parentLocalId === localId).map(view) };
}

// Excludes both directly-excluded entries and any entry whose ancestor is
// excluded (see buildExclusionChecker) -- summarizeDiffEntries alone has
// no exclusion awareness at all, so a caller that needs its counts to
// match what a real confirm() write would actually create/reuse/skip
// must filter through this first.
export function filterExcludedDiffEntries<T extends DiffEntryForExclusion>(diff: T[]): T[] {
  const isExcluded = buildExclusionChecker(diff);
  return diff.filter((entry) => !isExcluded(entry));
}

// The completeness gate (ingestion's completeness_as_requirement): part of the overall, never a category with conditions of its own.
const COMPLETENESS = 'completeness_as_requirement';

type FlagInput = {
  type?: string;
  groundingScore?: number | null;
  qualityScore?: number | null;
  qualityConfidence?: string | null;
  // Grading by KB conditions: any category with an unmet condition flags the item, whatever its average.
  qualityFailedCategories?: string[] | null;
  // An item graded by conditions before its failed categories were stored carries only its check results and category grades.
  qualityChecks?: readonly unknown[] | null;
  qualityCategoryScores?: Record<string, number> | null;
};

// Mirrors the frontend's isCheckGraded / failedCategoriesOf (frontend/src/utils/diffFlagging.ts): the stored list when there is one; without
// it, a check-graded item fails every category below 100% (a category grade is met ÷ judged), completeness aside.
function isCheckGraded(entry: FlagInput): boolean {
  return entry.qualityFailedCategories != null || (entry.qualityChecks?.length ?? 0) > 0;
}

function failedCategoryCount(entry: FlagInput): number {
  if (entry.qualityFailedCategories != null) return entry.qualityFailedCategories.length;
  if (!isCheckGraded(entry)) return 0;
  return Object.entries(entry.qualityCategoryScores ?? {}).filter(([name, score]) => name !== COMPLETENESS && score < 100).length;
}

export function isFlaggedDiffEntry(entry: FlagInput): boolean {
  // Only Requirements are scored; an Epic or Feature is never flagged by a score or by overlap with the source (mirrors the frontend's isScoredType).
  if (entry.type === 'Epic' || entry.type === 'Feature') return false;
  return (
    (entry.groundingScore != null && entry.groundingScore < LOW_GROUNDING_THRESHOLD) ||
    // The below-50 rule is for items graded by a number only (as the frontend's isLowQualityEntry).
    (!isCheckGraded(entry) && entry.qualityScore != null && entry.qualityScore < LOW_QUALITY_THRESHOLD) ||
    entry.qualityConfidence === LOW_CONFIDENCE ||
    failedCategoryCount(entry) > 0
  );
}

export function summarizeDiffEntries(
  diff: {
    action: string;
    type: string;
    groundingScore?: number | null;
    qualityScore?: number | null;
    qualityConfidence?: string | null;
    qualityFailedCategories?: string[] | null;
    qualityChecks?: readonly unknown[] | null;
    qualityCategoryScores?: Record<string, number> | null;
  }[],
): DiffSummary {
  return {
    created: diff.filter((e) => e.action === 'create').length,
    reused: diff.filter((e) => e.action === 'reuse').length,
    dedupSkipped: diff.filter((e) => e.action === 'dedup_skip').length,
    flagged: diff.filter((e) => isFlaggedDiffEntry(e)).length,
  };
}
