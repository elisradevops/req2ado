import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DryRunDiffEntry, WarningRecord } from '../writeback/dry-run.service';

// "Split into two requirements" (Review wizard, owner decision 2026-12-28): an item that was read holding a second requirement is cut at the
// position the reviewer chose. Pure, like review-mutators.ts. Nothing of the text is lost: the second part is everything from the cut on,
// less its own code, which becomes its Customer ID.

type Warnings = (WarningRecord | string)[];
const HOLDS_OTHERS = 'requirement_holds_others';

export interface SplitUndo {
  // The item as it was, the item the split added, and what the split changed in the "holds other requirements" finding.
  original: DryRunDiffEntry;
  addedLocalId: string;
  record: WarningRecord | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

// A cut inside markup would break both halves.
function insideMarkup(text: string, at: number): boolean {
  const before = text.slice(0, at);
  if ((before.match(/<table\b/gi)?.length ?? 0) > (before.match(/<\/table>/gi)?.length ?? 0)) return true;
  const open = before.lastIndexOf('<');
  return open > before.lastIndexOf('>') && /^<\/?[a-z]/i.test(text.slice(open));
}

export function splitParts(text: string, at: number, customerId: string | null): { first: string; second: string } {
  if (!Number.isInteger(at) || at <= 0 || at >= text.length) throw new BadRequestException('choose where to cut inside the text');
  if (insideMarkup(text, at)) throw new BadRequestException('a table or tag cannot be cut in two: choose a place outside it');
  const first = text.slice(0, at).trimEnd();
  let second = text.slice(at).trim();
  if (customerId && second.startsWith(customerId)) second = second.slice(customerId.length).replace(/^[\s:.\-–)\]]+/, '');
  if (!first.trim() || !second) throw new BadRequestException('both parts need text');
  return { first, second };
}

// What was derived from the combined text is no longer true of either part.
function withoutDerived(entry: DryRunDiffEntry, text: string): DryRunDiffEntry {
  const next: DryRunDiffEntry & Record<string, unknown> = {
    ...entry,
    description: text,
    sourceHash: hash(`${entry.sourceHash}|split|${text}`),
    contentHash: null,
    qualityScore: null,
    qualityIssues: [],
    reviewed: false,
  };
  if (entry.statement) next.statement = text.split(/\r?\n\s*\r?\n/)[0];
  for (const key of [
    'qualityCategoryScores', 'qualityCategoryStatus', 'qualityChecks', 'qualityFailedCategories', 'qualityConfidence', 'qualityCategoryWeights',
    'qualityCategoryChecklist', 'proposedQualityScore', 'proposedQualityCategoryScores', 'proposedQualityChecks',
    'proposedQualityFailedCategories', 'suggestion', 'proposal', 'impact', 'groundingScore',
  ]) delete next[key];
  return next;
}

export function splitRequirement(
  diff: DryRunDiffEntry[],
  warnings: Warnings,
  input: { localId: string; at: number; customerId: string | null },
): { diff: DryRunDiffEntry[]; warnings: Warnings } {
  const index = diff.findIndex((entry) => entry.localId === input.localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${input.localId} not found`);
  // Split and undo go by localId, so an item sharing its ID with another cannot be split safely.
  if (diff.filter((entry) => entry.localId === input.localId).length > 1) {
    throw new ConflictException('two items in this job share one internal ID, so this one cannot be split: run the job again');
  }
  const original = diff[index] as DryRunDiffEntry & { splitUndo?: SplitUndo; excluded?: boolean };
  if (original.type !== 'Requirement' || original.action !== 'create') throw new BadRequestException('only a new requirement can be split');
  if (original.excluded) throw new BadRequestException('this item is left out: include it first');
  if (original.splitUndo) throw new ConflictException('this item was already split: split the second part, or undo the split first');
  const customerId = input.customerId?.trim() || null;
  if (customerId && diff.some((entry) => entry.localId !== input.localId && entry.customerId === customerId)) {
    throw new ConflictException(`${customerId} is already another item in this job`);
  }
  const { first, second } = splitParts(original.description, input.at, customerId);

  let addedLocalId = `${input.localId}-split`;
  while (diff.some((entry) => entry.localId === addedLocalId)) addedLocalId += '2';

  // The finding's codes that now sit in the second part go with it; the one that became its Customer ID is answered.
  const found = warnings.find(
    (warning): warning is WarningRecord => typeof warning !== 'string' && warning.kind === HOLDS_OTHERS && warning.nodeIds.includes(input.localId),
  );
  let nextWarnings = warnings;
  if (found) {
    const byItem = { ...((found.detail?.byItem ?? {}) as Record<string, string[]>) };
    const held = byItem[input.localId] ?? [];
    const moved = held.filter((code) => code !== customerId && second.includes(code));
    const kept = held.filter((code) => code !== customerId && !second.includes(code));
    delete byItem[input.localId];
    if (kept.length > 0) byItem[input.localId] = kept;
    if (moved.length > 0) byItem[addedLocalId] = moved;
    const nodeIds = [
      ...found.nodeIds.filter((id) => id !== input.localId),
      ...(kept.length > 0 ? [input.localId] : []),
      ...(moved.length > 0 ? [addedLocalId] : []),
    ];
    const updated: WarningRecord = { ...found, nodeIds, detail: { ...found.detail, byItem } };
    nextWarnings = warnings.flatMap((warning) => (warning === found ? (nodeIds.length > 0 ? [updated] : []) : [warning]));
  }

  // Each customer link follows the part that names its requirement; otherwise it stays on the first, as figures and tables do.
  const links = original.traceLinks ?? [];
  const goesSecond = (link: (typeof links)[number]) => {
    const code = (link as { targetCustomerId?: string | null }).targetCustomerId;
    return !!code && second.includes(code) && !first.includes(code);
  };
  const title = original.description.startsWith(original.title) ? second.split(/\r?\n/)[0].slice(0, 120) : original.title;

  const added = {
    ...withoutDerived(original, second),
    localId: addedLocalId,
    title,
    customerId,
    similarity: null,
    existingAdoId: null,
    // Figures, tables and parked discussion notes stay with the first part: copied, each would be written twice.
    figureIds: [],
    tableIds: [],
    uncaptionedFigureIds: [],
    insignificantFigureIds: [],
    detachedFigureIds: [],
    discussion: [],
    traceLinks: links.filter(goesSecond),
    splitFromLocalId: input.localId,
    matchedBy: customerId ? undefined : original.matchedBy,
    needsIdentityDecision: customerId ? false : original.needsIdentityDecision,
  } as DryRunDiffEntry;
  const firstEntry = {
    ...withoutDerived(original, first),
    traceLinks: links.filter((link) => !goesSecond(link)),
    splitUndo: { original, addedLocalId, record: found ?? null } satisfies SplitUndo,
  } as DryRunDiffEntry;

  return { diff: [...diff.slice(0, index), firstEntry, added, ...diff.slice(index + 1)], warnings: nextWarnings };
}

export function unsplitRequirement(diff: DryRunDiffEntry[], warnings: Warnings, localId: string): { diff: DryRunDiffEntry[]; warnings: Warnings } {
  const entry = diff.find((e) => e.localId === localId) as (DryRunDiffEntry & { splitUndo?: SplitUndo }) | undefined;
  if (!entry?.splitUndo) throw new NotFoundException(`Item ${localId} was not split`);
  const { original, addedLocalId, record } = entry.splitUndo;
  if ((diff.find((e) => e.localId === addedLocalId) as { splitUndo?: SplitUndo } | undefined)?.splitUndo) {
    throw new ConflictException('the second part was split again: undo that split first');
  }
  // A figure or table attached after the split is not in the saved item: undoing would drop it while it still counts as placed.
  const before = new Set([...(original.figureIds ?? []), ...(original.uncaptionedFigureIds ?? []), ...(original.tableIds ?? [])]);
  const attachedSince = warnings.some(
    (warning) =>
      typeof warning !== 'string' &&
      warning.kind === 'assets_unattached' &&
      Object.entries((warning.detail?.resolutions ?? {}) as Record<string, { decision?: string; targetLocalId?: string }>).some(
        ([assetId, r]) => r.decision === 'attached' && (r.targetLocalId === addedLocalId || (r.targetLocalId === localId && !before.has(assetId))),
      ),
  );
  if (attachedSince) throw new ConflictException('a figure or table was attached after the split: undo that first (Figures and tables)');
  const nextDiff = diff.filter((e) => e.localId !== addedLocalId).map((e) => (e === entry ? original : e));
  let nextWarnings = warnings;
  if (record) {
    const rest = warnings.filter((warning) => typeof warning === 'string' || warning.kind !== HOLDS_OTHERS || warning.raw !== record.raw);
    const current = warnings.find((warning): warning is WarningRecord => typeof warning !== 'string' && warning.kind === HOLDS_OTHERS && warning.raw === record.raw);
    const byItem = { ...((current?.detail?.byItem ?? {}) as Record<string, string[]>) };
    delete byItem[addedLocalId];
    byItem[localId] = ((record.detail?.byItem ?? {}) as Record<string, string[]>)[localId] ?? [];
    const nodeIds = [...new Set([...(current?.nodeIds ?? []).filter((id) => id !== addedLocalId), localId])];
    nextWarnings = [...rest, { ...record, ...current, nodeIds, detail: { ...record.detail, ...current?.detail, byItem } }];
  }
  return { diff: nextDiff, warnings: nextWarnings };
}
