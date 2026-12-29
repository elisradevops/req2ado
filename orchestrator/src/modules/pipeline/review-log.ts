import { coveredHeadingIds } from './diff-summary';
import { csvCell } from './csv-cell';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrismaClient } from '@prisma/client';
import type { DryRunDiffEntry, WarningRecord } from '../writeback/dry-run.service';

// The lasting review record (see ReviewLog in the Prisma schema). Decisions are not reported by each route: they are read from what a save
// changed, so no route that edits the review can be missed. Who did it comes from the request (review-actor.interceptor.ts).

export interface ReviewActor {
  userId: string;
  userName: string;
}
export const reviewActor = new AsyncLocalStorage<ReviewActor>();

export interface ReviewJob {
  id: string;
  userId?: string | null;
  originalFilename?: string | null;
  sourceHash?: string | null;
  areaPath?: string | null;
}

export interface ReviewEvent {
  event: 'decision' | 'write_approved' | 'note' | 'written' | 'write_failed' | 'rejected';
  localId: string | null;
  itemTitle: string | null;
  customerId: string | null;
  decision: string;
  reviewed?: boolean | null;
  adoId?: number | null;
}

type Warnings = (WarningRecord | string)[];
type Entry = DryRunDiffEntry & { excluded?: boolean; reviewed?: boolean; skipApproved?: boolean; customerIdFill?: { value: string } };

export function reviewRows(job: ReviewJob, actor: ReviewActor, events: ReviewEvent[]) {
  return events.map((event) => ({
    jobId: job.id,
    ownerId: job.userId ?? null,
    fileName: job.originalFilename ?? '',
    fileHash: job.sourceHash ?? '',
    areaPath: job.areaPath ?? '',
    userId: actor.userId,
    userName: actor.userName,
    ...event,
  }));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const of = (entry: Entry, decision: string): ReviewEvent => ({
  event: 'decision',
  localId: entry.localId,
  itemTitle: entry.title ?? null,
  customerId: entry.customerId ?? null,
  decision,
});

function entryChanges(was: Entry, is: Entry): ReviewEvent[] {
  const decisions: string[] = [];
  const flag = (key: 'excluded' | 'reviewed' | 'skipApproved', on: string, off: string) => {
    if ((was[key] === true) !== (is[key] === true)) decisions.push(is[key] === true ? on : off);
  };
  flag('excluded', 'Excluded', 'Included again');
  flag('reviewed', 'Marked reviewed', 'Review undone');
  flag('skipApproved', 'Skip approved', 'Skip approval undone');
  if (!same(was.duplicateOverride, is.duplicateOverride)) {
    decisions.push(is.duplicateOverride ? `Create as new (matched #${is.duplicateOf?.existingAdoId})` : 'Create as new undone');
  } else if (!same(was.traceLinks, is.traceLinks)) {
    decisions.push('Customer requirement link changed');
  }
  if (!same(was.customerIdFill, is.customerIdFill)) {
    decisions.push(is.customerIdFill ? `Customer ID to fill: ${is.customerIdFill.value}` : 'Customer ID fill taken back');
  }
  // A split, or its undo, says so once: the text and links it changed are that decision.
  const split = (entry: Entry) => Boolean((entry as { splitUndo?: unknown }).splitUndo);
  if (split(was) !== split(is)) return [of(is, split(is) ? 'Split into two requirements' : 'Split undone')];
  if (was.title !== is.title) decisions.push('Title edited');
  if (was.description !== is.description) decisions.push('Text edited');
  if ((was.customerId ?? null) !== (is.customerId ?? null)) decisions.push(`Customer ID changed to ${is.customerId ?? 'none'}`);
  if (was.type !== is.type) decisions.push(`Type changed to ${is.type}`);
  if ((was.parentLocalId ?? null) !== (is.parentLocalId ?? null)) decisions.push('Moved');
  const assets = (entry: Entry) => [entry.figureIds, entry.tableIds, entry.detachedFigureIds];
  if (!same(assets(was), assets(is))) decisions.push('Figures or tables changed');
  return decisions.map((decision) => of(is, decision));
}

interface Resolution {
  decision?: string;
  targetLocalId?: string | null;
}

function warningChanges(before: Warnings, after: Warnings, diff: Map<string, Entry>): ReviewEvent[] {
  const events: ReviewEvent[] = [];
  const old = new Map(before.filter((w): w is WarningRecord => typeof w !== 'string').map((w) => [`${w.kind}|${w.raw}`, w]));
  for (const warning of after) {
    if (typeof warning === 'string') continue;
    const was = old.get(`${warning.kind}|${warning.raw}`);
    if (!was) continue;
    if ((was.acknowledged === true) !== (warning.acknowledged === true)) {
      const decision = `${warning.acknowledged === true ? 'Accepted' : 'Acceptance undone'}: ${warning.kind}`;
      const named = (warning.nodeIds ?? []).flatMap((id) => diff.get(id) ?? []);
      if (named.length === 0) events.push({ event: 'decision', localId: null, itemTitle: null, customerId: null, decision });
      else events.push(...named.map((entry) => of(entry, decision)));
    }
    const resolutions = (record: WarningRecord) => (record.detail?.resolutions ?? {}) as Record<string, Resolution>;
    const [r0, r1] = [resolutions(was), resolutions(warning)];
    for (const asset of new Set([...Object.keys(r0), ...Object.keys(r1)])) {
      if (same(r0[asset], r1[asset])) continue;
      const target = r1[asset]?.targetLocalId ? diff.get(r1[asset].targetLocalId as string) : undefined;
      const what = !r1[asset] ? 'decision undone' : target ? 'attached' : 'not needed';
      const event = { event: 'decision' as const, localId: null, itemTitle: null, customerId: null, decision: `Figure or table ${asset}: ${what}` };
      events.push(target ? of(target, event.decision) : event);
    }
  }
  return events;
}

// What one save changed, as decisions. `before` and `after` are the stored review; nothing of the requirement text is carried over.
export function reviewChanges(
  before: { diff: DryRunDiffEntry[]; warnings?: Warnings },
  after: { diff: DryRunDiffEntry[]; warnings?: Warnings },
): ReviewEvent[] {
  const was = new Map((before.diff as Entry[]).map((entry) => [entry.localId, entry]));
  const is = new Map((after.diff as Entry[]).map((entry) => [entry.localId, entry]));
  const events: ReviewEvent[] = [];
  for (const entry of is.values()) {
    const old = was.get(entry.localId);
    const bySplit = (entry as { splitFromLocalId?: string }).splitFromLocalId;
    events.push(...(old ? entryChanges(old, entry) : [of(entry, bySplit ? 'Added by splitting' : 'Added by hand')]));
  }
  for (const entry of was.values()) if (!is.has(entry.localId)) events.push(of(entry, 'Removed'));
  events.push(...warningChanges(before.warnings ?? [], after.warnings ?? before.warnings ?? [], is));
  return events;
}

// The notices that ask for no decision, kept so a requirement that never became an item can still be traced. Codes and counts only.
const NOTE_KINDS = new Set(['text_unaccounted', 'requirements_not_items', 'lines_beside_requirements', 'obligation_unaccounted']);
export function noteEvents(warnings: Warnings): ReviewEvent[] {
  return warnings.flatMap((warning): ReviewEvent[] => {
    if (typeof warning === 'string' || !NOTE_KINDS.has(warning.kind)) return [];
    const detail = (warning.detail ?? {}) as { codes?: unknown; count?: unknown };
    const codes = Array.isArray(detail.codes) ? detail.codes.filter((c): c is string => typeof c === 'string') : [];
    const what = codes.length > 0 ? codes.join(', ') : typeof detail.count === 'number' ? String(detail.count) : '';
    return [{ event: 'note', localId: null, itemTitle: null, customerId: null, decision: what ? `${warning.kind}: ${what}` : warning.kind }];
  });
}

const PLANNED: Record<string, string> = { create: 'Will be created', reuse: 'Existing item kept', dedup_skip: 'Skipped as existing' };

// One row per item as it stood when the write was approved, or the job rejected.
export function closingEvents(
  diff: DryRunDiffEntry[],
  event: 'write_approved' | 'rejected',
  isLeftOut: (entry: DryRunDiffEntry) => boolean,
): ReviewEvent[] {
  const covered = coveredHeadingIds(diff);
  return (diff as Entry[]).map((entry) => ({
    ...of(entry, event === 'rejected' ? 'Rejected: nothing written' : isLeftOut(entry) ? 'Left out' : covered.has(entry.localId) ? 'Not created: everything under it already exists' : (PLANNED[entry.action] ?? entry.action)),
    event,
    reviewed: entry.reviewed === true,
    adoId: entry.existingAdoId ?? null,
  }));
}

export interface ReviewLogQuery {
  jobId?: string;
  // Set for a caller who is not an administrator: only their own jobs' rows.
  ownerId?: string;
}

export const REVIEW_LOG_MAX_ROWS = 100_000;

export async function listReviewLog(prisma: Pick<PrismaClient, 'reviewLog'>, query: ReviewLogQuery) {
  return prisma.reviewLog.findMany({
    where: { ...(query.jobId ? { jobId: query.jobId } : {}), ...(query.ownerId ? { ownerId: query.ownerId } : {}) },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    take: REVIEW_LOG_MAX_ROWS,
  });
}

const CSV_COLUMNS = [
  'at', 'userName', 'event', 'decision', 'itemTitle', 'customerId', 'reviewed', 'adoId', 'fileName', 'areaPath', 'jobId', 'localId', 'userId', 'fileHash',
] as const;

// With a byte order mark, so Excel reads Hebrew titles correctly.
export function reviewLogCsv(rows: Record<string, unknown>[]): string {
  return '\uFEFF' + [CSV_COLUMNS.join(','), ...rows.map((row) => CSV_COLUMNS.map((column) => csvCell(row[column])).join(','))].join('\r\n');
}
