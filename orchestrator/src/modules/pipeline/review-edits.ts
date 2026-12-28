// What each of the reviewer's edits does to the review tree. No I/O: the service checks what may be changed, ReviewStore saves. Each may change the
// tree it is given (the store copies it first) and returns the tree to store; a throw means nothing is saved.
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DryRunDiffEntry } from '../writeback/dry-run.service';
import { buildExclusionChecker } from './diff-summary';

export function moveFigure(diff: DryRunDiffEntry[], sourceLocalId: string, figureId: string, targetLocalId: string | null): DryRunDiffEntry[] {
  const sourceIndex = diff.findIndex((entry) => entry.localId === sourceLocalId);
  if (sourceIndex === -1) throw new NotFoundException(`Diff entry ${sourceLocalId} not found`);
  const source = diff[sourceIndex];
  const captioned = (source.figureIds ?? []).includes(figureId);
  const uncaptioned = (source.uncaptionedFigureIds ?? []).includes(figureId);
  if (!captioned && !uncaptioned) throw new BadRequestException('figure not on this entry');
  const without = (ids: string[] | undefined): string[] => (ids ?? []).filter((candidate) => candidate !== figureId);
  const withFigure = (ids: string[] | undefined): string[] => [...new Set([...(ids ?? []), figureId])];
  const wasInsignificant = (source.insignificantFigureIds ?? []).includes(figureId);

  const wasDetached = (source.detachedFigureIds ?? []).includes(figureId);

  if (targetLocalId === null) {
    diff[sourceIndex] = { ...source, detachedFigureIds: withFigure(source.detachedFigureIds) };
    return diff;
  }
  if (targetLocalId === sourceLocalId) {
    // Re-attach a figure the reviewer detached, or attach one the vision model judged decorative (owner, 2026-12-23: a misjudged
    // diagram must not stay hidden): clearing the marker makes it written like any uncaptioned figure; "Don't attach" undoes it.
    if (!wasDetached && !wasInsignificant) throw new BadRequestException('the figure is already on this entry');
    diff[sourceIndex] = {
      ...source,
      detachedFigureIds: without(source.detachedFigureIds),
      ...(wasDetached ? {} : { insignificantFigureIds: without(source.insignificantFigureIds) }),
    };
    return diff;
  }
  const targetIndex = diff.findIndex((entry) => entry.localId === targetLocalId);
  if (targetIndex === -1) throw new NotFoundException(`Diff entry ${targetLocalId} not found`);
  if (buildExclusionChecker(diff)(diff[targetIndex])) throw new BadRequestException(`Diff entry ${targetLocalId} is excluded, so it cannot take a figure`);
  if (diff[targetIndex].action === 'reuse' || diff[targetIndex].action === 'dedup_skip') {
    throw new BadRequestException('Figures are not attached automatically to items that already exist');
  }

  diff[sourceIndex] = {
    ...source,
    figureIds: without(source.figureIds),
    uncaptionedFigureIds: without(source.uncaptionedFigureIds),
    insignificantFigureIds: without(source.insignificantFigureIds),
    detachedFigureIds: without(source.detachedFigureIds),
  };
  const target = diff[targetIndex];
  diff[targetIndex] = {
    ...target,
    ...(captioned ? { figureIds: withFigure(target.figureIds) } : {}),
    ...(uncaptioned ? { uncaptionedFigureIds: withFigure(target.uncaptionedFigureIds) } : {}),
    ...(uncaptioned && wasInsignificant ? { insignificantFigureIds: withFigure(target.insignificantFigureIds) } : {}),
    // Arriving here is an explicit attach: a stale marker on the target must not hide it.
    ...(target.detachedFigureIds ? { detachedFigureIds: without(target.detachedFigureIds) } : {}),
  };
  return diff;
}

export function moveTable(diff: DryRunDiffEntry[], sourceLocalId: string, tableId: string, targetLocalId: string): DryRunDiffEntry[] {
  const sourceIndex = diff.findIndex((entry) => entry.localId === sourceLocalId);
  if (sourceIndex === -1) throw new NotFoundException(`Diff entry ${sourceLocalId} not found`);
  const source = diff[sourceIndex];
  const html = source.tableHtml?.[tableId];
  if (!(source.tableIds ?? []).includes(tableId) || !html) {
    throw new BadRequestException('this table is not written in this entry, so it cannot be moved');
  }
  if (!source.description.includes(html)) {
    throw new ConflictException('this entry\'s description was edited and no longer holds the table as written: move it by editing the text');
  }
  const targetIndex = diff.findIndex((entry) => entry.localId === targetLocalId);
  if (targetIndex === -1) throw new NotFoundException(`Diff entry ${targetLocalId} not found`);
  const target = diff[targetIndex];
  if (buildExclusionChecker(diff)(target)) throw new BadRequestException(`Diff entry ${targetLocalId} is excluded, so it cannot take a table`);
  // An item that already exists is not written, so a table moved there would never reach Azure DevOps: only the item a table was
  // moved away from takes it back (Undo).
  const movingBack = source.tableMovedFrom?.[tableId] === targetLocalId;
  if ((target.action === 'reuse' || target.action === 'dedup_skip') && !movingBack) {
    throw new BadRequestException('Tables are not written into items that already exist');
  }
  if ((target.tableIds ?? []).includes(tableId)) throw new BadRequestException('the target entry already has this table');
  const { [tableId]: _moved, ...rest } = source.tableHtml ?? {};
  const { [tableId]: _origin, ...sourceOrigins } = source.tableMovedFrom ?? {};
  const withoutTable = source.description.includes(`\n\n${html}`) ? source.description.replace(`\n\n${html}`, '') : source.description.replace(html, '');
  diff[sourceIndex] = {
    ...source,
    tableIds: (source.tableIds ?? []).filter((candidate) => candidate !== tableId),
    tableHtml: rest,
    tableMovedFrom: sourceOrigins,
    description: withoutTable.trim(),
  };
  const { [tableId]: _stale, ...targetOrigins } = target.tableMovedFrom ?? {};
  diff[targetIndex] = {
    ...target,
    tableIds: [...(target.tableIds ?? []), tableId],
    tableHtml: { ...(target.tableHtml ?? {}), [tableId]: html },
    // Where the table came from, so Undo can take it back there; a table moved back home has no origin left.
    tableMovedFrom: movingBack ? targetOrigins : { ...targetOrigins, [tableId]: sourceLocalId },
    description: [target.description, html].filter(Boolean).join('\n\n'),
  };
  return diff;
}
