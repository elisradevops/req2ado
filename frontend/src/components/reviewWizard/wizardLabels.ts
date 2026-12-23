import type { ButtonVariant } from '../../ui/Button';
import type { WizardModel, WizardPhase, WizardStep, WizardStepId } from '../../utils/reviewWizard';

// The review wizard's words and colours (plan decisions 4, 14 and 16), copied from the prototype
// (docs/review-wizard-prototype-2026-12-22.dc.html). Pure.

export type DecisionKind =
  | 'approve'
  | 'create'
  | 'reviewed'
  | 'keep'
  | 'link'
  | 'nolink'
  | 'attach'
  | 'notneeded'
  | 'exclude'
  | 'approveFinal'
  | 'excludeFinal';

// What a decision means for the write: goes to Azure DevOps, an existing item is used, left out, or deliberately nothing.
export type Meaning = 'write' | 'reuse' | 'out' | 'none';
export type MeaningTone = 'ok' | 'info' | 'danger' | 'neutral';

export const DECISION_MEANING: Record<DecisionKind, Meaning> = {
  approve: 'reuse',
  create: 'write',
  reviewed: 'write',
  keep: 'write',
  link: 'write',
  attach: 'write',
  approveFinal: 'write',
  exclude: 'out',
  excludeFinal: 'out',
  nolink: 'none',
  notneeded: 'none',
};

export const MEANING_TONE: Record<Meaning, MeaningTone> = { write: 'ok', reuse: 'info', out: 'danger', none: 'neutral' };

// Decision 14: the step's buttons by variant; meaning colours live on the decided chips only.
export const DECISION_VARIANT: Record<DecisionKind, ButtonVariant> = {
  approve: 'primary',
  reviewed: 'primary',
  keep: 'primary',
  link: 'primary',
  attach: 'primary',
  approveFinal: 'primary',
  create: 'outline',
  nolink: 'outline',
  notneeded: 'outline',
  exclude: 'danger',
  excludeFinal: 'danger',
};

const LABEL: Record<DecisionKind, string> = {
  approve: 'Approve skip',
  create: 'Create as new',
  reviewed: 'Mark reviewed to create',
  keep: 'Keep',
  link: 'Link',
  nolink: "Don't link",
  attach: 'Attach each to its item',
  notneeded: 'Mark not needed',
  exclude: 'Exclude',
  approveFinal: 'Approve',
  excludeFinal: 'Exclude',
};

// The label a decided row's chip carries, when it is not built from the row (create, link, attach).
const DECIDED_LABEL: Partial<Record<DecisionKind, string>> = { approveFinal: 'Approved', excludeFinal: 'Excluded' };

export function decidedLabel(kind: DecisionKind): string {
  return DECIDED_LABEL[kind] ?? LABEL[kind];
}

// The buttons a step offers, in the prototype's order.
export function decisionsOf(stepId: WizardStepId): DecisionKind[] {
  if (stepId === 'skips') return ['approve', 'create'];
  if (stepId === 'customerLinks') return ['link', 'nolink'];
  if (stepId === 'figures') return ['attach', 'notneeded'];
  if (stepId === 'final') return ['approveFinal', 'excludeFinal'];
  if (stepId.startsWith('warn:')) return ['keep', 'exclude'];
  return ['exclude', 'reviewed'];
}

// Decision 16: what a button acts on, said in its label. Nothing for a single open row with nothing selected.
export function scopeSuffix(targetCount: number, selectedCount: number): string {
  if (selectedCount > 0) return `${targetCount} selected`;
  return targetCount === 1 ? '' : `all ${targetCount}`;
}

export function decisionButtonLabel(kind: DecisionKind, targetCount: number, selectedCount: number): string {
  if (kind === 'attach') {
    if (selectedCount === 0 && targetCount === 1) return 'Attach to its item';
    return `Attach ${selectedCount > 0 ? `${targetCount} selected` : `all ${targetCount}`}, each to its item`;
  }
  const scope = scopeSuffix(targetCount, selectedCount);
  return scope ? `${LABEL[kind]} · ${scope}` : LABEL[kind];
}

const STEP_HINT: Partial<Record<WizardStepId, string>> = {
  skips: 'Use Compare on a row to see it next to the existing item.',
  figures: 'Each goes to the item in its "Goes to" box.',
};

// The "Do this now" card of a step that decides its open rows (decision 3 and 16). Its title says the step's own two choices, for this row,
// all N or the N selected (owner, 2026-12-23: never a bare "Decide").
interface ChoiceWords {
  one: string; // "this item" / "this figure or table"
  many: string; // "items" / "figures and tables"
  first: (who: string, plural: boolean) => string;
  second: (plural: boolean) => string;
}
const CHOICES: Record<'skips' | 'figures' | 'warn' | 'item', ChoiceWords> = {
  skips: {
    one: 'this item',
    many: 'items',
    first: (who, plural) => `Skip ${who} because ${plural ? 'they already exist' : 'it already exists'}`,
    second: (plural) => `create ${plural ? 'them' : 'it'} as new`,
  },
  figures: {
    one: 'this figure or table',
    many: 'figures and tables',
    first: (who, plural) => `Attach ${who} to ${plural ? 'their items' : 'its item'}`,
    second: (plural) => `mark ${plural ? 'them' : 'it'} not needed`,
  },
  warn: {
    one: 'this item',
    many: 'items',
    first: (who) => `Keep ${who} as written`,
    second: (plural) => `exclude ${plural ? 'them' : 'it'}`,
  },
  item: {
    one: 'this item',
    many: 'items',
    first: (who, plural) => `Create ${who} as ${plural ? 'they are' : 'it is'}`,
    second: (plural) => `exclude ${plural ? 'them' : 'it'}`,
  },
};

export function nowCardText(stepId: WizardStepId, openCount: number, selectedCount: number): { title: string; hint: string } {
  const words = CHOICES[stepId === 'skips' ? 'skips' : stepId === 'figures' ? 'figures' : stepId.startsWith('warn:') ? 'warn' : 'item'];
  const stepHint = STEP_HINT[stepId] ?? '';
  const join = (...parts: string[]) => parts.filter(Boolean).join(' ');
  const say = (who: string, plural: boolean) => `${words.first(who, plural)}, or ${words.second(plural)}`;
  if (selectedCount > 0)
    return { title: say(`the ${selectedCount} selected`, true), hint: join('The rest stay for later. Click a row again to leave it out.', stepHint) };
  if (openCount === 1) return { title: say(words.one, false), hint: stepHint };
  return { title: say(`all ${openCount} ${words.many}`, true), hint: join('To decide only some, click their rows first.', stepHint) };
}

// The server decision that takes a decided item back to open (review-decisions, by localIds).
export type ItemUndo = 'include' | 'unreviewed' | 'unapprove_skip' | 'undo_create_as_new';

export interface DecidedItem {
  kind: DecisionKind;
  label: string;
  // null: nothing in this step can take it back (left out with its parent).
  undo: ItemUndo | null;
}

interface DecidableEntry {
  excluded?: boolean;
  reviewed?: boolean;
  skipApproved?: boolean;
  duplicateOf?: { existingAdoId: number } | null;
  duplicateOverride?: { linkTree: boolean; relateToExisting: boolean } | null;
}

// What an item row decided in this step shows, read from the item as it stands. `leftOut`: excluded itself or with an ancestor.
export function decidedOfItem(stepId: WizardStepId, entry: DecidableEntry, leftOut: boolean): DecidedItem {
  const final = stepId === 'final';
  if (leftOut) {
    const kind = final ? 'excludeFinal' : 'exclude';
    return { kind, label: decidedLabel(kind), undo: entry.excluded === true ? 'include' : null };
  }
  if (stepId === 'skips') {
    if (entry.duplicateOverride && entry.duplicateOf) {
      const { linkTree, relateToExisting } = entry.duplicateOverride;
      const label = ['Create as new', linkTree ? '' : 'outside the tree', relateToExisting ? `Related to WI-${entry.duplicateOf.existingAdoId}` : '']
        .filter(Boolean)
        .join(', ');
      return { kind: 'create', label, undo: 'undo_create_as_new' };
    }
    return { kind: 'approve', label: decidedLabel('approve'), undo: 'unapprove_skip' };
  }
  const kind: DecisionKind = final ? 'approveFinal' : stepId.startsWith('warn:') ? 'keep' : 'reviewed';
  return { kind, label: decidedLabel(kind), undo: 'unreviewed' };
}

// A decided finding's Undo: unacknowledge it (the acknowledgement route), or bring back the items that were excluded themselves.
export type RecordUndo = { unacknowledge: string[] } | { include: string[] };

export interface DecidedRecord {
  kind: DecisionKind;
  label: string;
  undo: RecordUndo | null;
}

// What a finding row decided in this step shows: acknowledged reads the step's approving decision; decided by one of its items being left
// out reads Exclude, undone by including the items that were excluded themselves (an item left out with its parent is taken back there).
export function decidedOfRecord(
  stepId: WizardStepId,
  record: { raw: string; nodeIds?: string[]; acknowledged?: boolean },
  leftOutIds: ReadonlySet<string>,
  excludedIds: ReadonlySet<string>,
): DecidedRecord {
  if (record.acknowledged === true) {
    const kind: DecisionKind = stepId.startsWith('warn:') ? 'keep' : 'reviewed';
    return { kind, label: decidedLabel(kind), undo: { unacknowledge: [record.raw] } };
  }
  const nodeIds = record.nodeIds ?? [];
  const include = nodeIds.filter((id) => leftOutIds.has(id) && excludedIds.has(id));
  return { kind: 'exclude', label: decidedLabel('exclude'), undo: include.length > 0 ? { include } : null };
}

// The Review page's way into the wizard (U3, decision 10). Prototype: the phase chips' status, the Write bar's wizardCta and barNext.
export function phaseChipStatus(phase: WizardPhase): string {
  if (phase.open === 0) return 'Done';
  return phase.id === 3 ? `${phase.open.toLocaleString()} to review` : `${phase.open.toLocaleString()} left`;
}

export function reviewCtaLabel(model: WizardModel): string {
  const fixesOpen = model.phases.find((phase) => phase.id === 1)?.open ?? 0;
  const verb = model.overall.decided === 0 ? 'Start review' : 'Continue review';
  return fixesOpen > 0 ? `${verb} · ${fixesOpen.toLocaleString()} to fix` : verb;
}

export function firstOpenStep(model: WizardModel): WizardStep | null {
  return model.steps.find((step) => step.open > 0) ?? null;
}
