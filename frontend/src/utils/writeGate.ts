import { kindMeta, kindProgress, type AckPolicy, type WarningKindGroup } from './warningKinds';

// The write gate: Write stays disabled while any "Fix before writing" kind is open. Pure, so the header, the sticky bar, the
// confirm dialog and the tests all read the same answer. One pass over the kinds; a kind's items are checked against a Set.
export interface WriteBlocker {
  kind: string;
  title: string;
  ackPolicy: AckPolicy;
  // Affected items that still need a decision (not reviewed, not excluded). Empty for a kind counted by its records.
  nodeIds: string[];
  // Items (or, for a kind without items, records) still to decide, and the kind's total.
  remaining: number;
  total: number;
}

export interface WriteGate {
  blocked: boolean;
  // Sum of `remaining` over the blockers (what the server counts).
  remaining: number;
  // What Write waits for, counted one way everywhere (the footer, its button and the announcements): distinct items still to decide
  // (an item listed by two kinds counts once; a kind without items counts its records), and confirmed conflicts still to acknowledge
  // (one per conflict, however many items it covers), with the items those conflicts cover.
  openItems: number;
  openConflicts: number;
  openConflictItems: number;
  blockers: WriteBlocker[];
  firstBlocker: WriteBlocker | null;
}

// `handledIds`: items the reviewer has decided on: marked reviewed, or excluded (an excluded item is not written, so its warning
// no longer reaches Azure DevOps). `unapprovedSkipIds`: items proposed to be skipped as duplicates of existing work items that the reviewer
// has not approved (see unapprovedSkipIds below); marking them reviewed does not decide them. The server holds the write to the same rule.
export function computeWriteGate(
  kindGroups: WarningKindGroup[],
  handledIds: ReadonlySet<string>,
  unapprovedSkipIds: ReadonlyArray<string> = [],
  // Items left out of the write; an `acknowledge` kind (a confirmed conflict) is decided by an acknowledgement or by one of its items
  // left out, never by the reviewed mark.
  leftOutIds: ReadonlySet<string> = new Set(),
): WriteGate {
  const blockers: WriteBlocker[] = [];
  let remaining = 0;
  for (const entry of kindGroups) {
    if (entry.group !== 'fix') continue;
    const progress = kindProgress(entry, handledIds, leftOutIds);
    if (!progress.trackable || progress.complete) continue;
    const byRecord = entry.meta.ackPolicy === 'acknowledge';
    const openRecords = byRecord
      ? entry.records.filter((record) => record.acknowledged !== true && !(record.nodeIds ?? []).some((nodeId) => leftOutIds.has(nodeId)))
      : [];
    const open = byRecord
      ? [...new Set(openRecords.flatMap((record) => record.nodeIds ?? []))]
      : entry.nodeIds.length > 0
        ? entry.nodeIds.filter((nodeId) => !handledIds.has(nodeId))
        : [];
    // An `acknowledge` kind counts its open findings (as the server does); the others count items, or records when they have none.
    const left = byRecord ? openRecords.length : entry.nodeIds.length > 0 ? open.length : progress.total - progress.reviewed;
    blockers.push({
      kind: entry.kind,
      title: entry.meta.title,
      ackPolicy: entry.meta.ackPolicy ?? 'per_item',
      nodeIds: open,
      remaining: left,
      total: progress.total,
    });
    remaining += left;
  }
  if (unapprovedSkipIds.length > 0) {
    blockers.push({
      kind: UNAPPROVED_DUPLICATE_SKIP,
      title: kindMeta(UNAPPROVED_DUPLICATE_SKIP).title,
      ackPolicy: 'per_item',
      nodeIds: [...unapprovedSkipIds],
      remaining: unapprovedSkipIds.length,
      total: unapprovedSkipIds.length,
    });
    remaining += unapprovedSkipIds.length;
  }
  const items = new Set<string>();
  let itemlessRecords = 0;
  let openConflicts = 0;
  const conflictItems = new Set<string>();
  for (const blocker of blockers) {
    if (blocker.ackPolicy === 'acknowledge') {
      openConflicts += blocker.remaining;
      for (const nodeId of blocker.nodeIds) conflictItems.add(nodeId);
    } else if (blocker.nodeIds.length > 0) {
      for (const nodeId of blocker.nodeIds) items.add(nodeId);
    } else {
      itemlessRecords += blocker.remaining;
    }
  }
  return {
    blocked: blockers.length > 0,
    remaining,
    openItems: items.size + itemlessRecords,
    openConflicts,
    openConflictItems: conflictItems.size,
    blockers,
    firstBlocker: blockers[0] ?? null,
  };
}

// "1 item to fix and 1 conflict to acknowledge": what Write waits for, in the gate's own counts.
export function blockedSummary(gate: Pick<WriteGate, 'openItems' | 'openConflicts'>): string {
  const parts: string[] = [];
  if (gate.openItems > 0) parts.push(`${gate.openItems.toLocaleString()} ${gate.openItems === 1 ? 'item' : 'items'} to fix`);
  if (gate.openConflicts > 0) parts.push(`${gate.openConflicts.toLocaleString()} ${gate.openConflicts === 1 ? 'conflict' : 'conflicts'} to acknowledge`);
  return parts.join(' and ');
}

export const UNAPPROVED_DUPLICATE_SKIP = 'duplicate_skip_unapproved';

interface SkipEntry {
  localId: string;
  action: string;
  skipApproved?: boolean;
  changedSinceWritten?: boolean;
  statement?: string | null;
}

// The proposed duplicate skips still waiting for the reviewer's approval: a skip that is left out of the write (itself or under an excluded
// parent, `isLeftOut`) is decided. Same rule as the server's write gate (orchestrator write-gate.ts).
export function unapprovedSkipIds<T extends SkipEntry>(diff: ReadonlyArray<T>, isLeftOut: (entry: T) => boolean): string[] {
  // A near-duplicate skip, or a canonical reading's identity match whose text changed since it was written (server: needsSkipApproval in
  // write-gate.ts). On the legacy path a changed match is a Check notice only.
  const needsApproval = (entry: T): boolean =>
    entry.action === 'dedup_skip' || (entry.action === 'reuse' && entry.changedSinceWritten === true && !!entry.statement);
  return diff.filter((entry) => needsApproval(entry) && entry.skipApproved !== true && !isLeftOut(entry)).map((entry) => entry.localId);
}

// Records of "Check" kinds the reviewer has not finished: the dialog's "N to check", read from the same progress the page banner uses, so
// deciding every item of a kind clears it in both places (a record's own `acknowledged` flag is only set by "Mark handled").
export function openReviewRecordCount(groups: ReadonlyArray<WarningKindGroup>, handledIds: ReadonlySet<string>): number {
  let open = 0;
  for (const group of groups) {
    if (group.group === 'review' && !kindProgress(group, handledIds).complete) open += group.records.length;
  }
  return open;
}
