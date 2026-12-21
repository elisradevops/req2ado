import { categoryLabel, weakestCategory } from './qualityCategories';
import { failedCategoriesOf, isCheckGraded, isLowQualityEntry, isNotCreated, isScoredType, LOW_GROUNDING_THRESHOLD } from './diffFlagging';
import { COMPLETENESS, type QualityCheckResult } from '../components/ConditionMeter';
import { missingValuesOf } from './proposal';
import { kindProgress, type WarningKindGroup } from './warningKinds';

// One plain sentence per thing that needs the reviewer, in the order fix, review, info (DESIGN.md §11.4.5, §12). Pure: the dialog renders it.
export type IssueSeverity = 'fix' | 'review' | 'info';

export interface ItemIssue {
  id: string;
  severity: IssueSeverity;
  text: string;
  // The detail behind the sentence, shown under "Why".
  why?: string;
  // The issue can be worked on with the assistant: the list offers a button when the caller can open it.
  askable?: boolean;
  // The issue is a suggestion waiting for a decision: the list offers "Review change" when the caller can open it.
  reviewable?: boolean;
  // The issue is the item's quality: the list offers "Show", which opens the quality details where its categories are listed.
  showsQuality?: boolean;
}

export interface IssueEntry {
  type?: string;
  action?: string;
  customerId?: string | null;
  qualityScore?: number | null;
  qualityConfidence?: string | null;
  qualityStale?: boolean;
  groundingScore?: number | null;
  qualityCategoryScores?: Record<string, number> | null;
  // Check-graded: one result per KB condition, and the categories with an unmet one.
  qualityChecks?: QualityCheckResult[] | null;
  qualityFailedCategories?: string[] | null;
  proposal?: { kind: string; html: string } | null;
  duplicateOf?: { existingAdoId?: number | null } | null;
  // The assistant's suggestion kept with the item: one nobody decided on is an issue until it is accepted, rejected or parked.
  suggestion?: { decision: string; origin?: string } | null;
  // The structural integrity findings (warning kinds) that list this item, apart from its quality: one line each, marked "Structure".
  structureFindings?: StructureFinding[];
}

export interface StructureFinding {
  kind: string;
  title: string;
  group: IssueSeverity;
  // Decided for this item (its kind accepted, the item reviewed or excluded, or, for a confirmed conflict, the conflict acknowledged or
  // one of its items excluded): kept in the list as resolved, never shown as still to do.
  resolved?: boolean;
}

// Per item, the warning kinds that list it, each marked resolved by the same rules the integrity panel and the Write gate use.
export function structureFindingsFor(
  groups: ReadonlyArray<WarningKindGroup>,
  handledIds: ReadonlySet<string>,
  leftOutIds: ReadonlySet<string>,
): Map<string, StructureFinding[]> {
  const byItem = new Map<string, StructureFinding[]>();
  for (const group of groups) {
    const kindDone = kindProgress(group, handledIds, leftOutIds).complete;
    for (const nodeId of group.nodeIds) {
      const resolved =
        kindDone ||
        (group.meta.ackPolicy === 'acknowledge'
          ? group.records.some(
              (record) =>
                (record.nodeIds ?? []).includes(nodeId) &&
                (record.acknowledged === true || (record.nodeIds ?? []).some((id) => leftOutIds.has(id))),
            )
          : handledIds.has(nodeId));
      const list = byItem.get(nodeId) ?? [];
      list.push({ kind: group.kind, title: group.meta.title, group: group.group, resolved });
      byItem.set(nodeId, list);
    }
  }
  return byItem;
}

const MAX_NAME_CHARS = 48;
const ORDER: Record<IssueSeverity, number> = { fix: 0, review: 1, info: 2 };

export function itemIssues(entry: IssueEntry): ItemIssue[] {
  const issues: ItemIssue[] = [];

  if (entry.proposal?.kind === 'needs-input') {
    const values = missingValuesOf(entry.proposal.html);
    issues.push({
      id: 'needs-input',
      severity: 'review',
      text:
        values.length > 0
          ? `Missing value in the source: ${values.join(', ')}. Ask the author.`
          : 'The source leaves a value open. Ask the author.',
    });
  }

  if (entry.suggestion?.decision === 'pending') {
    // Who suggested it: With AI review while the job ran, or the item's assistant on request.
    const who = entry.suggestion.origin === 'ai_review' ? 'With AI review suggested a rewrite' : 'The assistant suggested a rewrite';
    issues.push({ id: 'suggestion-waiting', severity: 'review', text: `${who}. Review it before moving on.`, reviewable: true });
  }

  // Only Requirements are scored and checked against the source; an Epic or Feature never carries a score line or a "Check:" line.
  // An item the write will not create (a skipped duplicate, a reused one) is not judged on quality: its wording is never written.
  if (isScoredType(entry.type) && !isNotCreated(entry)) {
    if (entry.qualityStale) {
      issues.push({ id: 'stale', severity: 'review', text: 'Edited since it was scored. The score may be out of date.' });
    } else if (isCheckGraded(entry)) {
      // Graded by KB conditions: ONE line for the item's quality (owner, 2026-12-16: "too cluttered"). The categories and their unmet
      // conditions are listed once, in the quality details, which this line opens.
      const failed = failedCategoriesOf(entry);
      if (failed.length > 0) {
        const graded = Math.max(failed.length, Object.keys(entry.qualityCategoryScores ?? {}).filter((key) => key !== COMPLETENESS).length);
        const needs = `${graded === 1 ? 'category' : 'categories'} ${failed.length === 1 ? 'needs' : 'need'} work`;
        issues.push({
          id: 'quality-conditions',
          severity: 'review',
          askable: true,
          showsQuality: true,
          // The percentage is the quality row's, directly beneath: said once.
          text: `${failed.length} of ${graded} ${needs}.`,
        });
      }
      if (entry.qualityConfidence === 'low') {
        issues.push({ id: 'unsure', severity: 'review', text: 'The scorer was unsure about this score.' });
      }
    } else if (entry.qualityScore != null) {
      if (isLowQualityEntry(entry)) {
        const weakest = weakestCategory(entry.qualityCategoryScores);
        // An organisation's own check can be a whole sentence: the line keeps its start and the full text goes under "Why".
        const name = weakest ? categoryLabel(weakest.key).toLowerCase().replace(/[.?!。]+$/, '') : '';
        const shortName = name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 1).trimEnd()}…` : name;
        issues.push({
          id: 'quality-low',
          severity: 'review',
          askable: true,
          text: `Quality ${Math.round(entry.qualityScore)} of 100.${weakest ? ` Weakest: ${shortName} (${Math.round(weakest.score)}).` : ''}`,
          ...(weakest && shortName !== name ? { why: `The weakest check is "${name}", at ${Math.round(weakest.score)} of 100.` } : {}),
        });
      }
      if (entry.qualityConfidence === 'low') {
        issues.push({ id: 'unsure', severity: 'review', text: 'The scorer was unsure about this score.' });
      }
    }
    if (entry.groundingScore != null && entry.groundingScore < LOW_GROUNDING_THRESHOLD) {
      issues.push({ id: 'far-from-source', severity: 'review', askable: true, text: 'The wording is far from the source text. Check it against the source.' });
    }
  }

  for (const finding of entry.structureFindings ?? []) {
    issues.push(
      finding.resolved
        ? { id: `structure-${finding.kind}`, severity: 'info', text: `Structure: ${finding.title}. Resolved.` }
        : { id: `structure-${finding.kind}`, severity: finding.group, text: `Structure: ${finding.title}.` },
    );
  }

  return issues.sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
}
