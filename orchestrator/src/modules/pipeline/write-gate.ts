// The server side of the Write gate (DESIGN.md §11.3.6). The page blocks Write while a "Fix before writing" kind is open; this is the same
// decision made where it cannot be bypassed, so an API caller, a second tab or a stale page cannot write what the page would have refused.
//
// A kind is open until its items are decided: an item is decided when it is marked reviewed, left out of the write (excluded itself, below an
// excluded ancestor, or not in the selection the caller sent), or no longer in the diff. A kind whose value is missing from the source
// (COUNTED_ACK_KINDS) can instead be cleared by acknowledging every record of it (one counted acceptance). A kind with no items is cleared
// notice by notice. Acknowledging a per-item kind never clears it: only deciding its items does.
//
// The two lists below are the browser's (frontend/src/utils/warningKinds.ts: `group: 'fix'` and `ackPolicy: 'kind_counted'`); a test reads
// that file and fails if they drift.
export const FIX_WARNING_KINDS: ReadonlySet<string> = new Set([
  'missing_source_reference',
  'duplicate_customer_id',
  'parent_title_collision',
  'zero_nodes',
  'output_truncated',
  'dropped_row',
  'trace_link_write_failed',
  'rulebook_mismatch',
  'requirements_not_items',
  'requirement_holds_others',
  'item_crosses_heading',
  'text_unaccounted',
  // A canonical reading's paragraph in no item that states an obligation: one record each, acknowledged one by one (ACKNOWLEDGE_ONLY_KINDS).
  'obligation_unaccounted',
  // Confirmed conflicts only: two near-duplicate items the judge found state different values for the same parameter. Each item needs a
  // decision (reviewed, edited or left out); nothing is resolved automatically. Similarity alone never raises it (an unsure judgment is
  // conflict_judgment_skipped, a "Check" kind).
  'near_duplicate_conflict',
  // A canonical reading's item that could not be checked against Azure DevOps by its Customer ID (reconcileByCustomerId): decided per item.
  'identity_check_failed',
  // A canonical reading's uncoded item that matched nothing written, in a document imported before (holdUnreconciledIdentities).
  'identity_unreconciled',
  // An unapproved near-duplicate skip (UNAPPROVED_DUPLICATE_SKIP below).
  'duplicate_skip_unapproved',
  // A figure or table of a canonical reading that no item carries and the reviewer has not decided (UNRESOLVED_ASSET below).
  'asset_unresolved',
  // An item to create whose customer code several existing items carry, not yet chosen (UNCHOSEN_CUSTOMER_LINK above).
  'customer_link_unchosen',
]);

export const COUNTED_ACK_KINDS: ReadonlySet<string> = new Set(['missing_source_reference']);

// Kinds decided record by record, only on purpose: a record is open until the reviewer acknowledges it (for a confirmed conflict: keep
// both items as they are) or leaves one of its items out of the write. Marking an item reviewed is a general progress mark, not a
// decision about this finding, so it never clears one. The browser's list is `ackPolicy: 'acknowledge'` in warningKinds.ts.
export const ACKNOWLEDGE_ONLY_KINDS: ReadonlySet<string> = new Set(['near_duplicate_conflict', 'obligation_unaccounted']);

// Not a warning record: a 'dedup_skip' entry the reviewer has not approved. A skip leaves a requirement uncreated on a similarity match, so
// it needs an explicit decision -- approve the skip, create the item anyway, or leave it out -- and marking the item reviewed is not one.
// Counted from the diff itself (openFixItems), so a job whose warnings predate this rule is held to it too.
export const UNAPPROVED_DUPLICATE_SKIP = 'duplicate_skip_unapproved';

// Not a warning record either: an item to create whose customer code several existing items carry (a link with status 'needs_choice'). Linking to
// the wrong one is worse than not linking, so the reviewer chooses which (or none) before the write. Counted from the diff itself.
export const UNCHOSEN_CUSTOMER_LINK = 'customer_link_unchosen';

// Not a warning record either: a figure or table listed in an 'assets_unattached' record (a canonical reading's asset no item contains)
// that may hold requirement content and has no reviewer decision yet. Each needs one -- attach it to an item, or mark it not needed --
// and marking an item reviewed is not one. A figure ingestion marks "decorative" (judged not technical) is listed but never blocks.
// Counted from the record's own detail (relevance, resolutions), so undoing a decision reopens it.
export const UNRESOLVED_ASSET = 'asset_unresolved';
export const UNATTACHED_ASSETS_KIND = 'assets_unattached';

export interface AssetResolution {
  decision: 'attached' | 'not_needed';
  targetLocalId?: string;
  // For a table attached by hand: the table HTML appended to the target's description, so undoing it removes exactly that.
  appended?: string;
}

/** The asset ids of an 'assets_unattached' record that still need a reviewer decision. */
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

interface GateWarning {
  kind: string;
  severity?: string;
  nodeIds?: string[];
  raw?: string;
  acknowledged?: boolean;
  detail?: Record<string, unknown>;
}

interface GateEntry {
  localId: string;
  parentLocalId?: string | null;
  excluded?: boolean;
  reviewed?: boolean;
  action?: string;
  skipApproved?: boolean;
  changedSinceWritten?: boolean;
  statement?: string | null;
  traceLinks?: { resolutionStatus: string }[];
}

/**
 * An entry that leaves a requirement uncreated on a match the reviewer has to confirm: a near-duplicate skip (a similarity match), or, for
 * a canonical reading's item (it carries its statement), an identity match whose text changed since it was written (the same source item
 * now says something else, so it may be a different requirement). Both are written as "already exists" only once approved. On the legacy
 * path a changed identity match stays what it was (W1, D-W1b): a Check notice, never a Write blocker. An unchanged match needs nothing.
 */
export function needsSkipApproval(entry: { action?: string; changedSinceWritten?: boolean; statement?: string | null }): boolean {
  return entry.action === 'dedup_skip' || (entry.action === 'reuse' && entry.changedSinceWritten === true && !!entry.statement);
}

export interface OpenFixItems {
  remaining: number;
  blockers: { kind: string; remaining: number }[];
}

// A link that waits for the reviewer's choice: a customer code several existing items carry, with its candidates. Any other 'needs_choice'
// link has nothing to choose from (chooseCustomerLink refuses it) and is never written, so holding the write on it would block it for good.
// The frontend's write gate and review wizard use the same rule (writeGate.ts awaitsCustomerChoice).
export function awaitsCustomerChoice(link: { resolutionStatus?: string; origin?: string; candidates?: unknown[] }): boolean {
  return link.resolutionStatus === 'needs_choice' && link.origin === 'customer_code' && (link.candidates?.length ?? 0) > 0;
}

export function openFixItems(
  warnings: ReadonlyArray<GateWarning | string>,
  diff: ReadonlyArray<GateEntry>,
  selectedLocalIds?: ReadonlyArray<string>,
): OpenFixItems {
  const byId = new Map(diff.map((entry) => [entry.localId, entry]));
  const excludedCache = new Map<string, boolean>();
  // An entry is left out of the write when it, or any ancestor, is excluded (confirm drops the whole subtree). Set before recursing, so a
  // malformed parent cycle terminates.
  const isExcluded = (entry: GateEntry): boolean => {
    const cached = excludedCache.get(entry.localId);
    if (cached !== undefined) return cached;
    excludedCache.set(entry.localId, false);
    const parent = entry.parentLocalId ? byId.get(entry.parentLocalId) : undefined;
    const result = !!entry.excluded || (parent ? isExcluded(parent) : false);
    excludedCache.set(entry.localId, result);
    return result;
  };
  const selected = selectedLocalIds ? new Set(selectedLocalIds) : null;
  // Left out of the write: not in the diff, excluded (itself or through an ancestor), or not in the caller's selection.
  const isLeftOut = (localId: string): boolean => {
    const entry = byId.get(localId);
    if (!entry) return true;
    return isExcluded(entry) || (selected !== null && !selected.has(localId));
  };
  const isDecided = (localId: string): boolean => {
    const entry = byId.get(localId);
    return isLeftOut(localId) || !!entry?.reviewed;
  };

  const recordsByKind = new Map<string, GateWarning[]>();
  for (const warning of warnings) {
    if (typeof warning === 'string' || !FIX_WARNING_KINDS.has(warning.kind) || warning.severity === 'auto_fixed') continue;
    const list = recordsByKind.get(warning.kind) ?? [];
    list.push(warning);
    recordsByKind.set(warning.kind, list);
  }

  const blockers: { kind: string; remaining: number }[] = [];
  for (const [kind, records] of recordsByKind) {
    const nodeIds = [...new Set(records.flatMap((record) => record.nodeIds ?? []))];
    let remaining: number;
    if (ACKNOWLEDGE_ONLY_KINDS.has(kind)) {
      remaining = records.filter((record) => record.acknowledged !== true && !(record.nodeIds ?? []).some(isLeftOut)).length;
    } else if (nodeIds.length > 0) {
      const countedAndAccepted = COUNTED_ACK_KINDS.has(kind) && records.every((record) => record.acknowledged === true);
      remaining = countedAndAccepted ? 0 : nodeIds.filter((localId) => !isDecided(localId)).length;
    } else {
      remaining = records.filter((record) => record.acknowledged !== true).length;
    }
    if (remaining > 0) blockers.push({ kind, remaining });
  }
  // The selection is not consulted: it lists the items to create, and a skip is never created, so leaving it out of a selection is no
  // decision about it.
  const unapprovedSkips = diff.filter((entry) => needsSkipApproval(entry) && entry.skipApproved !== true && !isExcluded(entry)).length;
  if (unapprovedSkips > 0) blockers.push({ kind: UNAPPROVED_DUPLICATE_SKIP, remaining: unapprovedSkips });
  // A customer link is written from an item this job creates, so only a created item that is written is held to it.
  const unchosenLinks = diff.filter((entry) => entry.action === 'create' && !isLeftOut(entry.localId) && (entry.traceLinks ?? []).some(awaitsCustomerChoice)).length;
  if (unchosenLinks > 0) blockers.push({ kind: UNCHOSEN_CUSTOMER_LINK, remaining: unchosenLinks });
  // The selection is not consulted either: an asset no item carries is decided on its own, whatever is written.
  const unresolvedAssets = warnings.reduce(
    (sum, warning) => sum + (typeof warning !== 'string' && warning.kind === UNATTACHED_ASSETS_KIND ? unresolvedAssetIds(warning).length : 0),
    0,
  );
  if (unresolvedAssets > 0) blockers.push({ kind: UNRESOLVED_ASSET, remaining: unresolvedAssets });
  return { remaining: blockers.reduce((sum, blocker) => sum + blocker.remaining, 0), blockers };
}
