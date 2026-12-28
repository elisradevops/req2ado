// What each of the reviewer's edits does to the review tree. No I/O: the service checks what may be changed, ReviewStore saves. Each may change the
// tree it is given (the store copies it first) and returns the tree to store; a throw means nothing is saved.
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import type { DiffRevision, DiscussionEntry, DryRunDiffEntry, SuggestionDecision } from '../writeback/dry-run.service';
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

// "To be discussed" entries one diff entry may carry (each becomes part of the work item's ADO Discussion comment).
const MAX_DISCUSSION_ENTRIES_PER_NODE = 20;

// A business impact is a sentence or two; the cap only stops a pasted document from landing in the field.
const MAX_IMPACT_CHARS = 4000;

// Identifies the text of an item (title and description), so an Undo can tell whether the item was edited since a suggestion was applied.
export function textHash(title: string, description: string): string {
  return createHash('sha256').update(`${title}\u0000${description}`).digest('hex');
}

export function wasGraded(entry: { qualityScore?: number | null; qualityChecks?: unknown[] | null }): boolean {
  return entry.qualityScore != null || entry.qualityChecks != null;
}

export interface EntryPatch {
  title?: string;
  description?: string;
  customerId?: string | null;
  tags?: string[];
  seCoverageRef?: string | null;
  requirementType?: string | null;
  discipline?: string | null;
  // Applying an assistant's suggestion: keep what it replaces (scores included) so Undo can put it back, and mark the suggestion accepted.
  snapshot?: boolean;
  suggestionId?: string;
}

export function setProposalAccepted(diff: DryRunDiffEntry[], localId: string, accepted: boolean): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  const entry = diff[index];
  if (!entry.proposal) throw new BadRequestException('this entry has no proposal');
  if (entry.proposal.kind !== 'criteria') throw new BadRequestException('only a criteria proposal can be accepted');
  if (entry.action !== 'create') throw new BadRequestException('only a create entry is written, so only it can accept a proposal');
  diff[index] = { ...entry, proposalAccepted: accepted };
  return diff;
}

export function setImpact(diff: DryRunDiffEntry[], localId: string, change: { text?: string; accepted?: boolean }): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  const entry = diff[index];
  if (!entry.impact) throw new BadRequestException('this entry has no business impact');
  if (entry.action !== 'create') throw new BadRequestException('only a create entry is written, so only it can carry a business impact');
  let next: DryRunDiffEntry = { ...entry };
  if (change.text !== undefined) {
    const text = change.text.trim();
    if (text.length > MAX_IMPACT_CHARS) throw new BadRequestException(`the business impact can be at most ${MAX_IMPACT_CHARS} characters`);
    next =
      text === ''
        ? { ...next, impact: null, impactAccepted: false }
        : { ...next, impact: { text, ...(text !== entry.impact.text || entry.impact.edited ? { edited: true } : {}) } };
  }
  if (change.accepted !== undefined && next.impact) next = { ...next, impactAccepted: change.accepted };
  diff[index] = next;
  return diff;
}

export function addDiscussionEntry(diff: DryRunDiffEntry[], localId: string, entry: { proposedTitle?: string; proposedDescription?: string }): DryRunDiffEntry[] {
  const index = diff.findIndex((e) => e.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  if (diff[index].action !== 'create') throw new BadRequestException('only create entries can carry a discussion');
  const existing = diff[index].discussion ?? [];
  if (existing.length >= MAX_DISCUSSION_ENTRIES_PER_NODE) {
    throw new BadRequestException(`an entry can carry at most ${MAX_DISCUSSION_ENTRIES_PER_NODE} discussion items`);
  }
  const added: DiscussionEntry = { id: randomUUID(), createdAt: new Date().toISOString() };
  if (entry.proposedTitle !== undefined) added.proposedTitle = entry.proposedTitle;
  if (entry.proposedDescription !== undefined) added.proposedDescription = entry.proposedDescription;
  diff[index] = { ...diff[index], discussion: [...existing, added] };
  return diff;
}

export function removeDiscussionEntry(diff: DryRunDiffEntry[], localId: string, entryId: string): DryRunDiffEntry[] {
  const index = diff.findIndex((e) => e.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  const existing = diff[index].discussion ?? [];
  if (!existing.some((d) => d.id === entryId)) throw new NotFoundException(`Discussion entry ${entryId} not found`);
  diff[index] = { ...diff[index], discussion: existing.filter((d) => d.id !== entryId) };
  return diff;
}

export function editEntry(diff: DryRunDiffEntry[], localId: string, patch: EntryPatch): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  if (diff[index].action !== 'create') {
    throw new BadRequestException('only create entries can be edited');
  }
  // A patch key present with an explicit `undefined` value (as sent by the
  // controller for a caller who never mentioned that field) must not
  // overwrite the existing value — only apply keys the caller actually set.
  const definedPatch: {
    title?: string;
    description?: string;
    customerId?: string | null;
    tags?: string[];
    seCoverageRef?: string | null;
    requirementType?: string | null;
    discipline?: string | null;
  } = {};
  if (patch.title !== undefined) definedPatch.title = patch.title;
  if (patch.description !== undefined) definedPatch.description = patch.description;
  if (patch.customerId !== undefined) {
    // Customer ID is a per-Requirement, document-derived attribute --
    // Epic/Feature must never carry one, matching the same type gate
    // confirm() itself enforces at ADO-write time (jobs.service.ts's
    // create-loop). Rejecting here, not silently ignoring, since a
    // caller attempting this is almost certainly a UI bug, not a
    // legitimate no-op.
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('customerId can only be set on a Requirement entry');
    }
    definedPatch.customerId = patch.customerId;
  }
  if (patch.tags !== undefined) {
    // Same reasoning and same rejection (not silent ignore) as customerId
    // immediately above -- classification is a per-Requirement attribute,
    // matching confirm()'s own Requirement-only write gate.
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('tags can only be set on a Requirement entry');
    }
    definedPatch.tags = patch.tags;
  }
  if (patch.seCoverageRef !== undefined) {
    // Same reasoning and same rejection as customerId/tags above.
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('seCoverageRef can only be set on a Requirement entry');
    }
    definedPatch.seCoverageRef = patch.seCoverageRef;
  }
  if (patch.requirementType !== undefined) {
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('requirementType can only be set on a Requirement entry');
    }
    definedPatch.requirementType = patch.requirementType;
  }
  if (patch.discipline !== undefined) {
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('discipline can only be set on a Requirement entry');
    }
    definedPatch.discipline = patch.discipline;
  }
  // CR-7d rescore: quality scoring judges `description` text only (see
  // ingestion's _apply_quality_scores) -- a title-only edit changes
  // nothing the score was judged against, so only a real description
  // change marks the gauge stale. Only meaningful for an entry that was
  // actually graded before (wasGraded) -- an Epic/Feature or
  // never-scored Requirement has nothing to go stale.
  const descriptionChanged =
    definedPatch.description !== undefined && definedPatch.description !== diff[index].description;
  const staleness = descriptionChanged && wasGraded(diff[index]) ? { qualityStale: true } : {};
  // The criteria were proposed for the previous text: a changed description withdraws their acceptance (the reviewer can accept again).
  const withdrawn = descriptionChanged && diff[index].proposalAccepted ? { proposalAccepted: false } : {};
  const previous = diff[index];
  const next = { ...previous, ...definedPatch, ...staleness, ...withdrawn };
  if (patch.snapshot && (definedPatch.title !== undefined || definedPatch.description !== undefined)) {
    next.previousRevision = {
      title: previous.title,
      description: previous.description,
      qualityScore: previous.qualityScore,
      qualityIssues: previous.qualityIssues,
      qualityCategoryScores: previous.qualityCategoryScores,
      qualityCategoryChecklist: previous.qualityCategoryChecklist,
      qualityCategoryStatus: previous.qualityCategoryStatus,
      qualityChecks: previous.qualityChecks ?? null,
      qualityFailedCategories: previous.qualityFailedCategories ?? null,
      qualityConfidence: previous.qualityConfidence,
      qualityStale: previous.qualityStale,
      afterHash: textHash(next.title, next.description),
      createdAt: new Date().toISOString(),
    } satisfies DiffRevision;
  }
  if (patch.suggestionId && previous.suggestion?.id === patch.suggestionId) {
    next.suggestion = { ...previous.suggestion, decision: 'accepted' };
  }
  diff[index] = next;
  return diff;
}

export function setSuggestion(diff: DryRunDiffEntry[], localId: string, title: string | null, description: string | null): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  if (diff[index].action !== 'create') throw new BadRequestException('only create entries can have a suggestion');
  diff[index] = {
    ...diff[index],
    suggestion: { id: randomUUID(), proposedTitle: title, proposedDescription: description, decision: 'pending', createdAt: new Date().toISOString() },
  };
  return diff;
}

export function decideSuggestion(diff: DryRunDiffEntry[], localId: string, decision: Exclude<SuggestionDecision, 'pending' | 'accepted'>, suggestionId?: string): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  const suggestion = diff[index].suggestion;
  if (!suggestion || (suggestionId !== undefined && suggestion.id !== suggestionId)) return diff;
  diff[index] = { ...diff[index], suggestion: { ...suggestion, decision } };
  return diff;
}

export function revertEntry(diff: DryRunDiffEntry[], localId: string): DryRunDiffEntry[] {
  const index = diff.findIndex((entry) => entry.localId === localId);
  if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
  const entry = diff[index];
  if (entry.action !== 'create') throw new BadRequestException('only create entries can be reverted');
  const revision = entry.previousRevision;
  if (!revision) throw new ConflictException('There is nothing to undo for this item.');
  if (textHash(entry.title, entry.description) !== revision.afterHash) {
    throw new ConflictException('This item was edited after the suggestion was applied, so it cannot be undone.');
  }
  const { afterHash: _afterHash, createdAt: _createdAt, ...restore } = revision;
  diff[index] = {
    ...entry,
    ...restore,
    previousRevision: null,
    suggestion: entry.suggestion ? { ...entry.suggestion, decision: 'pending' } : entry.suggestion,
  };
  return diff;
}
