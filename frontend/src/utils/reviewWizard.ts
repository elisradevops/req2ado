import { failedCategoriesOf } from './diffFlagging';
import { coveredHeadingIds } from './reviewQueue';
import { acknowledgementClears, kindProgress, type WarningKindGroup, type WarningAsks } from './warningKinds';
import type { WarningRecord } from './warnings';
import { UNATTACHED_ASSETS_KIND, unapprovedSkipIds, unchosenCustomerLinkIds, unresolvedAssetIds } from './writeGate';

// The review wizard's model (plan P2 C2, decisions 1-17): three phases (Fixes, Warnings, Final review), each a list of steps, each step a list
// of rows (an item, a figure or table, or one finding). Everything is read from the job as it stands -- the diff, the warnings, what is
// reviewed and what is left out -- with the same rules the write gate and the page use (writeGate.ts, warningKinds.ts), so the wizard can
// never disagree with them. A step's total is fixed for the job: a decision moves a row from open to decided, it never removes it, so counts
// do not jump. An item left out leaves the work of every later step: there it shows as decided earlier, never as open. Pure.

// readWrong: one step for the findings that say the same items were read wrong.
export type WizardStepId = 'readWrong' | 'skips' | 'imported' | 'notChecked' | 'customerLinks' | 'figures' | `fix:${string}` | `warn:${string}` | 'final';
export type WizardPhaseId = 1 | 2 | 3;
// open: waits for a decision. here: decided in this step. earlier: the same item was decided in an earlier step (reviewed, or left out).
export type RowStatus = 'open' | 'here' | 'earlier';

export interface WizardRow {
  // An item's localId, an asset id, or a finding's raw text.
  id: string;
  target: 'item' | 'asset' | 'record';
  status: RowStatus;
}

export interface WizardStep {
  id: WizardStepId;
  phase: WizardPhaseId;
  title: string;
  // The warning kind the step is for, when it is one.
  kind?: string;
  asks?: WarningAsks;
  rows: WizardRow[];
  total: number;
  decided: number;
  open: number;
  // The reasons each item is there, for a step that is not built from one warning kind.
  reasons?: Record<string, string[]>;
}

export interface WizardPhase {
  id: WizardPhaseId;
  name: string;
  steps: WizardStep[];
  total: number;
  decided: number;
  open: number;
}

export interface WizardModel {
  phases: WizardPhase[];
  steps: WizardStep[];
  overall: { decided: number; total: number; pct: number };
}

export interface WizardEntry {
  localId: string;
  parentLocalId: string | null;
  type: string;
  action: string;
  excluded?: boolean;
  reviewed?: boolean;
  skipApproved?: boolean;
  changedSinceWritten?: boolean;
  // Set on an item the reviewer split in two (orchestrator split-requirement.ts).
  splitUndo?: unknown;
  splitFromLocalId?: string;
  statement?: string | null;
  description?: string | null;
  // Set on a skipped near-duplicate the reviewer created as new (orchestrator review-mutators overrideDuplicates).
  duplicateOf?: { existingAdoId: number } | null;
  duplicateOverride?: { linkTree: boolean; relateToExisting: boolean } | null;
  traceLinks?: { origin?: string; resolutionStatus: string; candidates?: unknown[]; targetCustomerId?: string | null }[];
  qualityScore?: number | null;
  qualityFailedCategories?: string[] | null;
  qualityCategoryScores?: Record<string, number> | null;
}

export const PHASE_NAMES: Record<WizardPhaseId, string> = { 1: 'Fixes', 2: 'Warnings', 3: 'Final review' };

// The prototype's titles (docs/review-wizard-prototype-2026-12-22.dc.html STEPS). A warning kind's step uses the kind's own title.
const TITLES = {
  skips: 'Already in Azure DevOps',
  readWrong: 'Read wrong: check these items',
  imported: 'Imported before, not matched',
  notChecked: 'Not checked by Customer ID',
  customerLinks: 'Choose the customer requirement to link',
  figures: 'Figures and tables to place',
  headings: 'Headings to check',
  split: 'Items that held two requirements',
  final: 'Final items review',
} as const;

const IMPORTED_KIND = 'identity_unreconciled';
const NOT_CHECKED_KIND = 'identity_check_failed';
// Kinds with a step of their own (above), so never a generic one.
// 'headings_to_check' was stored by the server for a short time; the step is now worked out here.
const OWN_STEP_KINDS = new Set([IMPORTED_KIND, NOT_CHECKED_KIND, UNATTACHED_ASSETS_KIND, 'headings_to_check']);

interface WizardInput<T extends WizardEntry> {
  diff: ReadonlyArray<T>;
  kindGroups: ReadonlyArray<WarningKindGroup>;
  reviewedIds: ReadonlySet<string>;
  leftOutIds: ReadonlySet<string>;
  warnings: ReadonlyArray<WarningRecord | string>;
}

interface DraftRow {
  id: string;
  target: WizardRow['target'];
  decided: boolean;
}

interface DraftStep {
  id: WizardStepId;
  phase: WizardPhaseId;
  title: string;
  kind?: string;
  asks?: WarningAsks;
  rows: DraftRow[];
  reasons?: Record<string, string[]>;
}

// Findings about an item read wrong. Two or more of these kinds naming the same item are one step, so one decision is asked, not several.
const READ_WRONG_KINDS = ['requirement_holds_others', 'item_crosses_heading', 'duplicate_customer_id'];
function readWrongStep(
  kindGroups: ReadonlyArray<WarningKindGroup>,
  reviewedIds: ReadonlySet<string>,
  leftOutIds: ReadonlySet<string>,
): { draft: DraftStep; kinds: Set<string> } | null {
  const candidates = kindGroups.filter((group) => group.group === 'fix' && READ_WRONG_KINDS.includes(group.kind));
  const merged = candidates.filter((group) => candidates.some((other) => other !== group && other.nodeIds.some((id) => group.nodeIds.includes(id))));
  if (merged.length === 0) return null;
  const ids = [...new Set(merged.flatMap((group) => group.nodeIds))];
  const reasons: Record<string, string[]> = Object.fromEntries(
    ids.map((id) => [id, merged.filter((group) => group.nodeIds.includes(id)).map((group) => group.meta.title)]),
  );

  return {
    draft: {
      id: 'readWrong',
      phase: 1,
      title: TITLES.readWrong,
      rows: ids.map((id) => ({ id, target: 'item', decided: leftOutIds.has(id) || reviewedIds.has(id) })),
      reasons,
    },
    kinds: new Set(merged.map((group) => group.kind)),
  };
}

// A skipped near-duplicate, or a canonical reading's identity match whose text changed since it was written (writeGate unapprovedSkipIds),
// or one the reviewer created as new: every row the skips step has for the job, decided or not.
function isSkipRow(entry: WizardEntry): boolean {
  if (entry.action === 'dedup_skip') return true;
  if (entry.action === 'reuse' && entry.changedSinceWritten === true && !!entry.statement) return true;
  return entry.duplicateOf != null && entry.duplicateOverride != null;
}

function hasCustomerChoice(entry: WizardEntry): boolean {
  return entry.action === 'create' && (entry.traceLinks ?? []).some((link) => link.origin === 'customer_code' && (link.candidates?.length ?? 0) > 0);
}

// An item step's rows: decided when the item is reviewed or left out, or when the whole kind was accepted at once (a counted kind).
function itemRows(group: WarningKindGroup, reviewedIds: ReadonlySet<string>, leftOutIds: ReadonlySet<string>): DraftRow[] {
  const acceptedAway = kindProgress(group).allAcknowledged && acknowledgementClears(group);
  return group.nodeIds.map((id) => ({ id, target: 'item', decided: acceptedAway || reviewedIds.has(id) || leftOutIds.has(id) }));
}

// What the wizard does with a finding (its kind's `asks`). Fix findings are always steps: they are what Write waits for. A Review finding
// is a step only when it asks for something and names the items to do it on.
function isReviewStep(group: WarningKindGroup): boolean {
  return (group.meta.asks === 'decide' || group.meta.asks === 'change') && group.nodeIds.length > 0;
}

// "For your information": what happened that asks nothing.
export function wizardNotes(groups: ReadonlyArray<WarningKindGroup>): WarningKindGroup[] {
  return groups.filter(
    (group) =>
      group.meta.asks !== 'missing' &&
      (group.group === 'info' || (group.group === 'review' && !isReviewStep(group) && group.kind !== UNATTACHED_ASSETS_KIND)),
  );
}

// Content that may be missing: shown to check before writing. It asks for no click and never holds the write.
export function itemsToCheck(groups: ReadonlyArray<WarningKindGroup>): WarningKindGroup[] {
  return groups.filter((group) => group.meta.asks === 'missing');
}

// A kind cleared only on purpose, or one that names no items: one row per finding, decided when acknowledged or when one of its items is
// left out (warningKinds kindProgress). Marking an item reviewed never clears it.
function recordRows(group: WarningKindGroup, leftOutIds: ReadonlySet<string>): DraftRow[] {
  return group.records.map((record) => ({
    id: record.raw,
    target: 'record',
    decided: record.acknowledged === true || (record.nodeIds ?? []).some((id) => leftOutIds.has(id)),
  }));
}

function kindRows(group: WarningKindGroup, reviewedIds: ReadonlySet<string>, leftOutIds: ReadonlySet<string>): DraftRow[] {
  return group.meta.ackPolicy === 'acknowledge' || group.nodeIds.length === 0 ? recordRows(group, leftOutIds) : itemRows(group, reviewedIds, leftOutIds);
}

// Headings the write would create with nothing under them, from the decisions as they stand (never a finding stored when the file was read:
// "Create as new" fills a heading, excluding its last item empties it). The heading's own exclusion does not count, so a heading decided here
// stays, and one left out with its contents never appears.
function emptyHeadingIds(diff: ReadonlyArray<WizardEntry>): string[] {
  const byId = new Map(diff.map((entry) => [entry.localId, entry]));
  const filled = new Map<string, boolean>();
  for (const entry of diff) {
    if (entry.type !== 'Requirement') continue;
    let created = entry.action === 'create' && entry.excluded !== true;
    const seen = new Set<string>();
    let parent = entry.parentLocalId ? byId.get(entry.parentLocalId) : undefined;
    while (parent && !seen.has(parent.localId)) {
      seen.add(parent.localId);
      filled.set(parent.localId, (filled.get(parent.localId) ?? false) || created);
      if (parent.excluded === true) created = false;
      parent = parent.parentLocalId ? byId.get(parent.parentLocalId) : undefined;
    }
  }
  return diff.filter((entry) => entry.type !== 'Requirement' && entry.action === 'create' && filled.get(entry.localId) === false).map((entry) => entry.localId);
}

// Which of two steps naming one item keeps it: the one that offers more to do with it (Split, then Enter an ID), else any Fixes step over
// Warnings, else the earlier one.
function stepRank(draft: DraftStep): number {
  if (draft.id === 'readWrong' || draft.id === 'fix:requirement_holds_others') return 3;
  if (draft.id === 'fix:missing_source_reference') return 2;
  return draft.phase === 1 ? 1 : 0;
}

// Each item is asked about in one step, with every reason shown there. Only steps whose decision is the same (keep it or leave it out) are
// merged; the customer-link and figure steps ask other questions. A skip row takes the item out of Warnings, where keeping or excluding it
// means nothing, but not out of another Fixes step: approving the skip does not settle that finding, and the write waits for it.
function askOnce(drafts: DraftStep[]): void {
  const asks = drafts.filter((draft) => draft.id !== 'skips' && draft.id !== 'customerLinks' && draft.id !== 'figures');
  const keeper = new Map<string, DraftStep>();
  for (const draft of asks) {
    for (const row of draft.rows) {
      const held = keeper.get(row.id);
      if (row.target === 'item' && (!held || stepRank(draft) > stepRank(held))) keeper.set(row.id, draft);
    }
  }
  const extra = new Map<string, string[]>();
  // An item whose other Fixes finding is still open stays open in the step that keeps it: the write still waits for it.
  const stillOpen = new Set<string>();
  const skipped = new Set(drafts.find((draft) => draft.id === 'skips')?.rows.map((row) => row.id));
  for (const draft of asks) {
    draft.rows = draft.rows.filter((row) => {
      if (row.target !== 'item') return true;
      if (draft.phase === 2 && skipped.has(row.id)) return false;
      if (keeper.get(row.id) === draft) return true;
      if (draft.phase === 1 && !row.decided) stillOpen.add(row.id);
      extra.set(row.id, [...(extra.get(row.id) ?? []), ...(draft.reasons?.[row.id] ?? [draft.title])]);
      return false;
    });
  }
  for (const draft of asks) {
    draft.rows = draft.rows.map((row) => (row.target === 'item' && stillOpen.has(row.id) ? { ...row, decided: false } : row));
    for (const row of draft.rows) {
      const more = extra.get(row.id);
      if (more) draft.reasons = { ...draft.reasons, [row.id]: [...new Set([...(draft.reasons?.[row.id] ?? [draft.title]), ...more])] };
    }
  }
}

function pct(decided: number, total: number): number {
  return total === 0 ? 100 : Math.round((decided / total) * 100);
}

export function buildWizardModel<T extends WizardEntry>({ diff, kindGroups, reviewedIds, leftOutIds, warnings }: WizardInput<T>): WizardModel {
  const isLeftOut = (entry: T) => leftOutIds.has(entry.localId);
  const drafts: DraftStep[] = [];

  const openSkips = new Set(unapprovedSkipIds(diff, isLeftOut));
  drafts.push({
    id: 'skips',
    phase: 1,
    title: TITLES.skips,
    rows: diff.filter(isSkipRow).map((entry) => ({ id: entry.localId, target: 'item', decided: !openSkips.has(entry.localId) })),
  });

  const groupOf = (kind: string) => kindGroups.find((group) => group.kind === kind);
  for (const [id, kind, title] of [
    ['imported', IMPORTED_KIND, TITLES.imported],
    ['notChecked', NOT_CHECKED_KIND, TITLES.notChecked],
  ] as const) {
    const group = groupOf(kind);
    drafts.push({ id, phase: 1, title, kind, rows: group ? kindRows(group, reviewedIds, leftOutIds) : [] });
  }

  const openLinks = new Set(unchosenCustomerLinkIds(diff, isLeftOut));
  drafts.push({
    id: 'customerLinks',
    phase: 1,
    title: TITLES.customerLinks,
    rows: diff.filter(hasCustomerChoice).map((entry) => ({ id: entry.localId, target: 'item', decided: !openLinks.has(entry.localId) })),
  });

  const assetRows: DraftRow[] = [];
  for (const warning of warnings) {
    if (typeof warning === 'string' || warning.kind !== UNATTACHED_ASSETS_KIND) continue;
    const detail = warning.detail ?? {};
    const relevance = (detail.relevance ?? {}) as Record<string, unknown>;
    const open = new Set(unresolvedAssetIds(warning));
    const ids = [...((detail.figure_ids as unknown[]) ?? []), ...((detail.table_ids as unknown[]) ?? [])].filter(
      (id): id is string => typeof id === 'string' && relevance[id] !== 'decorative',
    );
    for (const id of ids) assetRows.push({ id, target: 'asset', decided: !open.has(id) });
  }
  drafts.push({ id: 'figures', phase: 1, title: TITLES.figures, rows: assetRows });

  const readWrong = readWrongStep(kindGroups, reviewedIds, leftOutIds);
  if (readWrong) drafts.push(readWrong.draft);

  for (const [group, prefix, phase] of [
    ['fix', 'fix', 1],
    ['review', 'warn', 2],
  ] as const) {
    for (const kindGroup of kindGroups) {
      if (kindGroup.group !== group || (group === 'review' && !isReviewStep(kindGroup)) || OWN_STEP_KINDS.has(kindGroup.kind) || readWrong?.kinds.has(kindGroup.kind)) continue;
      drafts.push({
        id: `${prefix}:${kindGroup.kind}`,
        phase,
        title: kindGroup.meta.title,
        kind: kindGroup.kind,
        asks: kindGroup.meta.asks,
        rows: kindRows(kindGroup, reviewedIds, leftOutIds),
      });
    }
  }

  // A split item stays listed, decided, so it can be undone after its finding is answered.
  const splitIds = diff.filter((entry) => entry.splitUndo).map((entry) => entry.localId);
  if (splitIds.length > 0) {
    let target = drafts.find((draft) => draft.id === 'readWrong' || draft.id === 'fix:requirement_holds_others');
    if (!target) {
      target = { id: 'fix:requirement_holds_others', phase: 1, title: TITLES.split, rows: [] };
      drafts.push(target);
    }
    const listed = new Set(target.rows.map((row) => row.id));
    // A row the step already holds keeps its own state: a finding that still names the item is not answered by the split.
    target.rows = [
      ...target.rows,
      ...splitIds.filter((id) => !listed.has(id)).map((id) => ({ id, target: 'item' as const, decided: true })),
    ];
  }

  const covered = coveredHeadingIds(diff);
  const emptyHeadings = emptyHeadingIds(diff);
  drafts.push({
    id: 'warn:headings_to_check',
    phase: 2,
    title: TITLES.headings,
    rows: emptyHeadings.map((id) => ({ id, target: 'item', decided: reviewedIds.has(id) || leftOutIds.has(id) })),
    reasons: Object.fromEntries(emptyHeadings.map((id) => [id, ['Every requirement under it is left out.']])),
  });

  // Headings the write leaves out have nothing to decide in any step.
  for (const draft of drafts) draft.rows = draft.rows.filter((row) => row.target !== 'item' || !covered.has(row.id));

  askOnce(drafts);

  drafts.push({
    id: 'final',
    phase: 3,
    title: TITLES.final,
    rows: diff
      .filter((entry) => entry.action === 'create' && !covered.has(entry.localId))
      .map((entry) => ({ id: entry.localId, target: 'item', decided: reviewedIds.has(entry.localId) || leftOutIds.has(entry.localId) })),
  });

  // An item decided in one step shows as decided earlier in every later step it appears in.
  const decidedBefore = new Set<string>();
  const steps: WizardStep[] = [];
  for (const draft of drafts) {
    if (draft.rows.length === 0) continue;
    const rows: WizardRow[] = draft.rows.map((row) => ({
      id: row.id,
      target: row.target,
      status: !row.decided ? 'open' : row.target === 'item' && decidedBefore.has(row.id) ? 'earlier' : 'here',
    }));
    for (const row of draft.rows) if (row.target === 'item' && row.decided) decidedBefore.add(row.id);
    const decided = rows.filter((row) => row.status !== 'open').length;
    const { id, phase, title, kind, reasons } = draft;
    steps.push({ id, phase, title, kind, reasons, rows, total: rows.length, decided, open: rows.length - decided });
  }

  const phases: WizardPhase[] = ([1, 2, 3] as const)
    .map((id) => {
      const inPhase = steps.filter((step) => step.phase === id);
      const total = inPhase.reduce((sum, step) => sum + step.total, 0);
      const decided = inPhase.reduce((sum, step) => sum + step.decided, 0);
      return { id, name: PHASE_NAMES[id], steps: inPhase, total, decided, open: total - decided };
    })
    .filter((phase) => phase.steps.length > 0);

  const total = steps.reduce((sum, step) => sum + step.total, 0);
  const decided = steps.reduce((sum, step) => sum + step.decided, 0);
  return { phases, steps, overall: { decided, total, pct: pct(decided, total) } };
}

// The step "Next" goes to: the next one after `currentId` with something open, then from the start; null when everything is decided.
export function nextOpenStep(model: WizardModel, currentId: WizardStepId): WizardStepId | null {
  const at = model.steps.findIndex((step) => step.id === currentId);
  const ordered = [...model.steps.slice(at + 1), ...model.steps.slice(0, Math.max(at, 0))];
  return ordered.find((step) => step.open > 0)?.id ?? null;
}

// What a decision button acts on (decision 16, no "tick first"): the selected open rows when any are selected, else every open row.
export function decisionTargets(openIds: ReadonlyArray<string>, selectedIds: ReadonlySet<string>): string[] {
  const selected = openIds.filter((id) => selectedIds.has(id));
  return selected.length > 0 ? selected : [...openIds];
}

// A decision's response holds only the entries it changed: each replaces the entry with its localId, in place. Pure.
export function mergeChangedEntries<T extends { localId: string; splitFromLocalId?: string }>(
  diff: ReadonlyArray<T>,
  entries: ReadonlyArray<T>,
  removedLocalIds: ReadonlyArray<string> = [],
): T[] {
  const changed = new Map(entries.map((entry) => [entry.localId, entry] as const));
  const known = new Set(diff.map((entry) => entry.localId));
  const removed = new Set(removedLocalIds);
  // An entry the decision added (a split) goes right after the one it came from.
  const added = entries.filter((entry) => !known.has(entry.localId));
  return diff
    .filter((entry) => !removed.has(entry.localId))
    .flatMap((entry) => [changed.get(entry.localId) ?? entry, ...added.filter((item) => item.splitFromLocalId === entry.localId)]);
}

// Final review's two groups: "Needs a look" (a grade below 50, an unmet condition, or an open warning naming the item), lowest grade first and
// ungraded last; and "No issues found". Both keep the tree's order otherwise. A warning is open while a record of a Fix or Check kind naming
// the item is not acknowledged; info notices never count.
export function finalGroups<T extends WizardEntry>(entries: ReadonlyArray<T>, kindGroups: ReadonlyArray<WarningKindGroup>): { needsLook: T[]; noIssues: T[] } {
  const warned = new Set<string>();
  for (const group of kindGroups) {
    if (group.group === 'info') continue;
    for (const record of group.records) if (record.acknowledged !== true) for (const id of record.nodeIds ?? []) warned.add(id);
  }
  const needsLook: T[] = [];
  const noIssues: T[] = [];
  for (const entry of entries) {
    const grade = entry.qualityScore;
    const low = typeof grade === 'number' && grade < 50;
    (low || failedCategoriesOf(entry).length > 0 || warned.has(entry.localId) ? needsLook : noIssues).push(entry);
  }
  const gradeKey = (entry: T) => (typeof entry.qualityScore === 'number' ? entry.qualityScore : Number.POSITIVE_INFINITY);
  needsLook.sort((a, b) => gradeKey(a) - gradeKey(b));
  return { needsLook, noIssues };
}

// Items that leave with the given ones: everything under a heading among them that is not already listed or left out. Said on the Exclude
// button, so excluding a heading is never a surprise.
export function underneathCount(
  ids: ReadonlyArray<string>,
  entries: ReadonlyMap<string, { localId: string; parentLocalId?: string | null }>,
  leftOutIds: ReadonlySet<string>,
): number {
  const chosen = new Set(ids);
  let count = 0;
  for (const entry of entries.values()) {
    if (chosen.has(entry.localId) || leftOutIds.has(entry.localId)) continue;
    const seen = new Set<string>();
    for (let parent = entry.parentLocalId; parent && !seen.has(parent); parent = entries.get(parent)?.parentLocalId) {
      if (chosen.has(parent)) {
        count += 1;
        break;
      }
      seen.add(parent);
    }
  }
  return count;
}
