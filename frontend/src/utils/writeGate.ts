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
  // Figures and tables no item carries that still need a decision (unresolvedAssetCount): counted like records, not items.
  unresolvedAssets = 0,
  // Items to create whose customer code several existing items carry, not yet chosen (unchosenCustomerLinkIds below).
  unchosenCustomerLinks: ReadonlyArray<string> = [],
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
  if (unchosenCustomerLinks.length > 0) {
    blockers.push({
      kind: UNCHOSEN_CUSTOMER_LINK,
      title: kindMeta(UNCHOSEN_CUSTOMER_LINK).title,
      ackPolicy: 'per_item',
      nodeIds: [...unchosenCustomerLinks],
      remaining: unchosenCustomerLinks.length,
      total: unchosenCustomerLinks.length,
    });
    remaining += unchosenCustomerLinks.length;
  }
  if (unresolvedAssets > 0) {
    blockers.push({
      kind: UNRESOLVED_ASSET,
      title: kindMeta(UNRESOLVED_ASSET).title,
      ackPolicy: 'per_item',
      nodeIds: [],
      remaining: unresolvedAssets,
      total: unresolvedAssets,
    });
    remaining += unresolvedAssets;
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
/**
 * The item Write takes the reviewer to first (#7): the first item of the first blocker, by its title, with the blocker as the reason. Null
 * without one (nothing blocks, the blocker has no items, or the item is not in the diff).
 */
export function firstBlockedItem(
  gate: Pick<WriteGate, 'firstBlocker'>,
  titleOf: (localId: string) => string | undefined,
): { title: string; reason: string } | null {
  const blocker = gate.firstBlocker;
  const id = blocker?.nodeIds[0];
  const title = id !== undefined ? titleOf(id)?.trim() : undefined;
  return blocker && title ? { title, reason: blocker.title } : null;
}

export function blockedSummary(gate: Pick<WriteGate, 'openItems' | 'openConflicts'>): string {
  const parts: string[] = [];
  if (gate.openItems > 0) parts.push(`${gate.openItems.toLocaleString()} ${gate.openItems === 1 ? 'item' : 'items'} to fix`);
  if (gate.openConflicts > 0) parts.push(`${gate.openConflicts.toLocaleString()} ${gate.openConflicts === 1 ? 'conflict' : 'conflicts'} to acknowledge`);
  return parts.join(' and ');
}

export const UNAPPROVED_DUPLICATE_SKIP = 'duplicate_skip_unapproved';

// Not a warning record: an item to create whose customer code several existing items carry (a link with status 'needs_choice'). Linking to the wrong one
// is worse than not linking, so the reviewer chooses which (or none) before the write. Counted from the diff itself; the server holds the write to the same
// rule (orchestrator write-gate.ts UNCHOSEN_CUSTOMER_LINK).
export const UNCHOSEN_CUSTOMER_LINK = 'customer_link_unchosen';

// A figure or table of a canonical reading that no item carries ('assets_unattached'), may hold requirement content, and has no reviewer
// decision yet (attach it, or mark it not needed). Counted from the record's own detail, as the server counts it (write-gate.ts
// unresolvedAssetIds); a figure judged decorative is listed but never blocks.
export const UNRESOLVED_ASSET = 'asset_unresolved';
export const UNATTACHED_ASSETS_KIND = 'assets_unattached';

export interface AssetResolution {
  decision: 'attached' | 'not_needed';
  targetLocalId?: string;
  appended?: string;
}

export function unresolvedAssetIds(record: { detail?: Record<string, unknown> }): string[] {
  const detail = record.detail ?? {};
  const ids = [
    ...(Array.isArray(detail.figure_ids) ? (detail.figure_ids as unknown[]) : []),
    ...(Array.isArray(detail.table_ids) ? (detail.table_ids as unknown[]) : []),
  ].filter((id): id is string => typeof id === 'string');
  const relevance = (detail.relevance ?? {}) as Record<string, unknown>;
  const resolutions = (detail.resolutions ?? {}) as Record<string, AssetResolution | undefined>;
  return ids.filter((id) => relevance[id] !== 'decorative' && !resolutions[id]);
}

export function unresolvedAssetCount(warnings: ReadonlyArray<{ kind: string; detail?: Record<string, unknown> } | string>): number {
  return warnings.reduce(
    (sum, warning) => sum + (typeof warning !== 'string' && warning.kind === UNATTACHED_ASSETS_KIND ? unresolvedAssetIds(warning).length : 0),
    0,
  );
}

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

interface CustomerLinkEntry {
  localId: string;
  action: string;
  traceLinks?: { resolutionStatus: string; origin?: string; candidates?: unknown[] }[];
}

// A link that waits for the reviewer's choice: a customer code several existing items carry, with its candidates. Any other 'needs_choice'
// link has nothing to choose from (the server's chooseCustomerLink refuses it) and is never written, so it cannot hold the write. One rule
// for this gate, the wizard's customer-link rows and the server (write-gate.ts awaitsCustomerChoice).
export function awaitsCustomerChoice(link: { resolutionStatus: string; origin?: string; candidates?: unknown[] }): boolean {
  return link.resolutionStatus === 'needs_choice' && link.origin === 'customer_code' && (link.candidates?.length ?? 0) > 0;
}

// The items to create that still need a choice of customer link, unless left out of the write (itself or under an excluded parent, `isLeftOut`). An item that
// already exists is never created, so its customer link is never written and never held. Same rule as the server (write-gate.ts openFixItems).
export function unchosenCustomerLinkIds<T extends CustomerLinkEntry>(diff: ReadonlyArray<T>, isLeftOut: (entry: T) => boolean): string[] {
  return diff
    .filter((entry) => entry.action === 'create' && !isLeftOut(entry) && (entry.traceLinks ?? []).some(awaitsCustomerChoice))
    .map((entry) => entry.localId);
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
