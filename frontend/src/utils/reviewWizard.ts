import { failedCategoriesOf } from './diffFlagging';
import { acknowledgementClears, kindProgress, type WarningKindGroup } from './warningKinds';
import type { WarningRecord } from './warnings';
import { UNATTACHED_ASSETS_KIND, unapprovedSkipIds, unchosenCustomerLinkIds, unresolvedAssetIds } from './writeGate';

// The review wizard's model (plan P2 C2, decisions 1-17): three phases (Fixes, Warnings, Final review), each a list of steps, each step a list
// of rows (an item, a figure or table, or one finding). Everything is read from the job as it stands -- the diff, the warnings, what is
// reviewed and what is left out -- with the same rules the write gate and the page use (writeGate.ts, warningKinds.ts), so the wizard can
// never disagree with them. A step's total is fixed for the job: a decision moves a row from open to decided, it never removes it, so counts
// do not jump. An item left out leaves the work of every later step: there it shows as decided earlier, never as open. Pure.

export type WizardStepId = 'skips' | 'imported' | 'notChecked' | 'customerLinks' | 'figures' | `fix:${string}` | `warn:${string}` | 'final';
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
  rows: WizardRow[];
  total: number;
  decided: number;
  open: number;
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
  statement?: string | null;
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
  skips: 'Skips to approve',
  imported: 'Imported before, not matched',
  notChecked: 'Not checked by Customer ID',
  customerLinks: 'Choose the customer requirement to link',
  figures: 'Figures and tables to place',
  final: 'Final items review',
} as const;

const IMPORTED_KIND = 'identity_unreconciled';
const NOT_CHECKED_KIND = 'identity_check_failed';
// Kinds with a step of their own (above), so never a generic one.
const OWN_STEP_KINDS = new Set([IMPORTED_KIND, NOT_CHECKED_KIND, UNATTACHED_ASSETS_KIND]);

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
  rows: DraftRow[];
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

  for (const [group, prefix, phase] of [
    ['fix', 'fix', 1],
    ['review', 'warn', 2],
  ] as const) {
    for (const kindGroup of kindGroups) {
      if (kindGroup.group !== group || OWN_STEP_KINDS.has(kindGroup.kind)) continue;
      drafts.push({ id: `${prefix}:${kindGroup.kind}`, phase, title: kindGroup.meta.title, kind: kindGroup.kind, rows: kindRows(kindGroup, reviewedIds, leftOutIds) });
    }
  }

  drafts.push({
    id: 'final',
    phase: 3,
    title: TITLES.final,
    rows: diff
      .filter((entry) => entry.action === 'create')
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
    steps.push({ id: draft.id, phase: draft.phase, title: draft.title, kind: draft.kind, rows, total: rows.length, decided, open: rows.length - decided });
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
export function mergeChangedEntries<T extends { localId: string }>(diff: ReadonlyArray<T>, entries: ReadonlyArray<T>): T[] {
  const changed = new Map(entries.map((entry) => [entry.localId, entry] as const));
  return diff.map((entry) => changed.get(entry.localId) ?? entry);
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
