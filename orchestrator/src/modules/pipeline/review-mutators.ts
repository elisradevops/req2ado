import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DryRunDiffEntry, TraceLink, WarningRecord } from '../writeback/dry-run.service';
import { buildExclusionChecker } from './diff-summary';
import { chooseCustomerLink } from './customer-links';
import { type AssetResolution, needsSkipApproval, UNATTACHED_ASSETS_KIND } from './write-gate';

// The reviewer's decisions as pure functions over the stored review tree (and the warnings, for assets and acknowledgements). Each takes many
// ids, so the per-item service methods and a bulk request run the same rule. No I/O: a caller reads what is already written (assertNotWritten)
// before, and runs side effects (the decision log, the audit) after its versioned write. The input is never changed; the result is a new array
// sharing the untouched entries. A throw means nothing is applied, and it carries the same exception and message the per-item method always had.

type Warnings = (WarningRecord | string)[];

// The job the decision is for, only to name it in a message.
export interface MutatorContext {
  jobId: string;
}

function indexOf(diff: DryRunDiffEntry[], localId: string): number {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  return index;
}

export function excludeEntries(diff: DryRunDiffEntry[], localIds: string[], excluded: boolean): DryRunDiffEntry[] {
  const next = [...diff];
  for (const localId of localIds) {
    const index = indexOf(next, localId);
    next[index] = { ...next[index], excluded };
  }
  return next;
}

// Advisory "I've checked these" flag. Never read by confirm() -- see DryRunDiffEntry.reviewed.
export function setReviewed(diff: DryRunDiffEntry[], localIds: string[], reviewed: boolean): DryRunDiffEntry[] {
  const wanted = new Set(localIds);
  const found = new Set<string>();
  const next = diff.map((entry) => {
    if (!wanted.has(entry.localId)) return entry;
    found.add(entry.localId);
    return !!entry.reviewed === reviewed ? entry : { ...entry, reviewed };
  });
  if (found.size !== wanted.size) {
    const missing = [...wanted].filter((localId) => !found.has(localId));
    throw new NotFoundException(`Diff entries not found: ${missing.slice(0, 5).join(', ')}`);
  }
  return next;
}

// `approved` true keeps each listed item skipped; false takes the approval back. Every listed id must be a skip still in the diff, or nothing
// changes: a bulk approval covers exactly the items the reviewer was shown, never a different set. `changed` counts the items that flipped.
export function setSkipApproval(diff: DryRunDiffEntry[], localIds: string[], approved: boolean): { diff: DryRunDiffEntry[]; changed: number } {
  const unique = [...new Set(localIds)];
  if (unique.length === 0) throw new BadRequestException('no items to decide');
  const next = [...diff];
  const indexById = new Map(next.map((entry, index) => [entry.localId, index]));
  for (const localId of unique) {
    const index = indexById.get(localId);
    if (index === undefined) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (!needsSkipApproval(next[index])) {
      throw new BadRequestException(`Diff entry ${localId} is not a skipped near-duplicate or an item changed since it was written`);
    }
  }
  let changed = 0;
  for (const localId of unique) {
    const index = indexById.get(localId)!;
    if ((next[index].skipApproved === true) !== approved) changed += 1;
    next[index] = { ...next[index], skipApproved: approved };
  }
  return { diff: next, changed };
}

// "Create as new item" on a skipped near-duplicate: the item becomes a plain create that remembers what it matched, so the choice can be
// undone. The existing item is never touched. `relateToExisting` adds a Related link to it, kept as a resolved trace link on the entry so the
// write, its retries and the write preview treat it like every other link; `linkTree: false` leaves the new item out of this job's
// parent/child links (see selectEntriesToLink).
export function overrideDuplicates(
  diff: DryRunDiffEntry[],
  localIds: string[],
  options: { linkTree: boolean; relateToExisting: boolean },
): DryRunDiffEntry[] {
  const next = [...diff];
  for (const localId of localIds) {
    const index = indexOf(next, localId);
    const entry = next[index];
    // A skipped near-duplicate, or a reuse flagged as changed since it was written (it matched an item by identity, but says something else
    // now: if it is really a different requirement, the reviewer can create it). A plain exact reuse is not offered.
    const changedMatch = entry.action === 'reuse' && entry.changedSinceWritten === true;
    if ((entry.action !== 'dedup_skip' && !changedMatch) || entry.existingAdoId === null) {
      throw new BadRequestException('only an item skipped as a near-duplicate, or one that changed since it was written, can be created anyway');
    }
    const alreadyRelated = (entry.traceLinks ?? []).some(
      (link) => link.referenceName === 'System.LinkTypes.Related' && link.targetKind === 'crossJob' && link.resolvedAdoId === entry.existingAdoId,
    );
    const related: TraceLink[] = options.relateToExisting && !alreadyRelated
      ? [{ sourceLocalId: entry.localId, referenceName: 'System.LinkTypes.Related', displayName: 'Related', targetKind: 'crossJob', resolvedAdoId: entry.existingAdoId, resolutionStatus: 'resolved' }]
      : [];
    // The skip's approval and its matched text belong to the skip, not to the item created in its place.
    const { skipApproved: _approval, matchedText: _matched, ...rest } = entry;
    next[index] = {
      ...rest,
      action: 'create',
      existingAdoId: null,
      similarity: null,
      duplicateOf: { existingAdoId: entry.existingAdoId, similarity: entry.similarity, ...(changedMatch ? { source: 'changed_since_written' as const } : {}) },
      duplicateOverride: { linkTree: options.linkTree, relateToExisting: options.relateToExisting },
      traceLinks: [...(entry.traceLinks ?? []), ...related],
    };
  }
  return next;
}

export function undoOverrides(diff: DryRunDiffEntry[], localIds: string[]): DryRunDiffEntry[] {
  const next = [...diff];
  for (const localId of localIds) {
    const index = indexOf(next, localId);
    const { duplicateOf, duplicateOverride, ...entry } = next[index];
    if (!duplicateOf || !duplicateOverride) throw new BadRequestException('this item was not created anyway');
    next[index] = {
      ...entry,
      action: duplicateOf.source === 'changed_since_written' ? 'reuse' : 'dedup_skip',
      existingAdoId: duplicateOf.existingAdoId,
      similarity: duplicateOf.similarity,
      // Only the Related link the override added goes (none when it was not asked for); every other link on the entry stays.
      traceLinks: (entry.traceLinks ?? []).filter(
        (link) => !(duplicateOverride.relateToExisting && link.referenceName === 'System.LinkTypes.Related' && link.targetKind === 'crossJob' && link.resolvedAdoId === duplicateOf.existingAdoId),
      ),
    };
  }
  return next;
}

// The reviewer's choice among the existing items that carry a customer code a row names (customer-links.ts): the items to link, or none (empty
// `adoIds`). A code several items carry blocks the write until it is chosen (write-gate.ts); the choice can be made again until the write.
export function chooseCustomerLinks(diff: DryRunDiffEntry[], items: { localId: string; code: string; adoIds: number[] }[]): DryRunDiffEntry[] {
  const next = [...diff];
  for (const { localId, code, adoIds } of items) {
    const index = indexOf(next, localId);
    try {
      next[index] = { ...next[index], traceLinks: chooseCustomerLink(next[index].traceLinks ?? [], { code, adoIds }) };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'that choice cannot be made');
    }
  }
  return next;
}

export type AssetDecision = 'attach' | 'not_needed' | 'undo';

// The reviewer's decision about a figure or table of a canonical reading that no item carries (an 'assets_unattached' record): attach it to an
// item (a figure to its figure list, uploaded at the write like any other; a table written into the item's description as the table itself),
// mark it not needed (kept, not written), or undo either. The decision is stored on the record (detail.resolutions), so it survives reopening
// the job and the Write gate counts it (write-gate.ts UNRESOLVED_ASSET); undo reopens it. Attaching an asset that is already attached moves it.
// The items apply in order, each to the state the one before left.
export function resolveAssets(
  state: { diff: DryRunDiffEntry[]; warnings: Warnings },
  items: { assetId: string; decision: AssetDecision; targetLocalId?: string | null }[],
  context: MutatorContext,
): { diff: DryRunDiffEntry[]; warnings: Warnings } {
  const diff = [...state.diff];
  let warnings = [...state.warnings];
  for (const { assetId, decision, targetLocalId } of items) {
    if (decision === 'attach' && !targetLocalId) throw new BadRequestException('targetLocalId is required to attach an asset');
    const index = warnings.findIndex((warning) => {
      if (typeof warning === 'string' || warning.kind !== UNATTACHED_ASSETS_KIND) return false;
      const ids = [...((warning.detail?.figure_ids as unknown[]) ?? []), ...((warning.detail?.table_ids as unknown[]) ?? [])];
      return ids.includes(assetId);
    });
    if (index === -1) throw new NotFoundException(`No figure or table ${assetId} is waiting for a decision on job ${context.jobId}`);
    const record = warnings[index] as WarningRecord;
    const detail = record.detail ?? {};
    const isTable = ((detail.table_ids as unknown[]) ?? []).includes(assetId);
    const resolutions = { ...((detail.resolutions ?? {}) as Record<string, AssetResolution>) };
    const current = resolutions[assetId];

    const detachFrom = (resolution: AssetResolution | undefined): void => {
      if (resolution?.decision !== 'attached' || !resolution.targetLocalId) return;
      const at = diff.findIndex((entry) => entry.localId === resolution.targetLocalId);
      if (at === -1) return; // the item is gone from the tree: nothing carries the asset any more
      const entry = diff[at];
      const without = (ids: string[] | undefined): string[] | undefined => (ids ? ids.filter((candidate) => candidate !== assetId) : ids);
      diff[at] = isTable
        ? {
            ...entry,
            tableIds: without(entry.tableIds),
            description: resolution.appended ? entry.description.replace(`\n\n${resolution.appended}`, '').replace(resolution.appended, '') : entry.description,
          }
        : {
            ...entry,
            figureIds: without(entry.figureIds),
            uncaptionedFigureIds: without(entry.uncaptionedFigureIds),
            insignificantFigureIds: without(entry.insignificantFigureIds),
          };
    };

    if (decision === 'undo') {
      if (!current) throw new BadRequestException(`${assetId} has no decision to undo`);
      detachFrom(current);
      delete resolutions[assetId];
    } else if (decision === 'not_needed') {
      detachFrom(current);
      resolutions[assetId] = { decision: 'not_needed' };
    } else {
      const at = diff.findIndex((entry) => entry.localId === targetLocalId);
      if (at === -1) throw new NotFoundException(`Diff entry ${targetLocalId} not found`);
      if (buildExclusionChecker(diff)(diff[at])) throw new BadRequestException(`Diff entry ${targetLocalId} is excluded, so it cannot take a figure or table`);
      if (diff[at].action === 'reuse' || diff[at].action === 'dedup_skip') {
        throw new BadRequestException('Figures and tables are not attached to items that already exist');
      }
      detachFrom(current);
      const target = diff[at];
      const withId = (ids: string[] | undefined): string[] => [...new Set([...(ids ?? []), assetId])];
      if (isTable) {
        const html = ((detail.table_html ?? {}) as Record<string, unknown>)[assetId];
        if (typeof html !== 'string' || !html) throw new BadRequestException(`The content of table ${assetId} is not available, so it cannot be written`);
        diff[at] = { ...target, tableIds: withId(target.tableIds), description: [target.description, html].filter(Boolean).join('\n\n') };
        resolutions[assetId] = { decision: 'attached', targetLocalId: targetLocalId as string, appended: html };
      } else {
        const captioned = ((detail.figure_captioned ?? {}) as Record<string, unknown>)[assetId] === true;
        diff[at] = captioned
          ? { ...target, figureIds: withId(target.figureIds) }
          : { ...target, uncaptionedFigureIds: withId(target.uncaptionedFigureIds) };
        resolutions[assetId] = { decision: 'attached', targetLocalId: targetLocalId as string };
      }
    }
    const nextWarnings = [...warnings];
    nextWarnings[index] = { ...record, detail: { ...detail, resolutions } };
    warnings = nextWarnings;
  }
  return { diff, warnings };
}

// Sets the acknowledged flag on every record of `kind` (or only those whose raw text is listed). A legacy plain-string warning can't carry the
// flag and is skipped. Reports what flipped, for the audit line the caller writes after its versioned write.
export function acknowledgeRecords(
  warnings: Warnings,
  input: { kind: string; raws?: string[]; acknowledged: boolean },
  context: MutatorContext,
): { warnings: Warnings; changedRecords: number; changedNodeIds: string[] } {
  const rawFilter = input.raws ? new Set(input.raws) : null;
  let matched = 0;
  // The items whose record actually flipped, for the audit line of a counted acceptance.
  const changedNodeIds = new Set<string>();
  let changedRecords = 0;
  const next = warnings.map((warning) => {
    if (typeof warning === 'string' || warning.kind !== input.kind) return warning;
    if (rawFilter && !rawFilter.has(warning.raw)) return warning;
    matched += 1;
    if (!!warning.acknowledged === input.acknowledged) return warning;
    changedRecords += 1;
    for (const nodeId of warning.nodeIds ?? []) changedNodeIds.add(nodeId);
    return { ...warning, acknowledged: input.acknowledged };
  });
  if (matched === 0) throw new NotFoundException(`No ${input.kind} warning found on job ${context.jobId}`);
  return { warnings: next, changedRecords, changedNodeIds: [...changedNodeIds] };
}
