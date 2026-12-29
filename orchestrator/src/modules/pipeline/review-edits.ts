// What each of the reviewer's edits does to the review tree. No I/O: the service checks what may be changed, ReviewStore saves. Each may change the
// tree it is given (the store copies it first) and returns the tree to store; a throw means nothing is saved.
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import type { DiscussionEntry, DryRunDiffEntry, SuggestionDecision, DiffRevision } from '../writeback/dry-run.service';
import { buildExclusionChecker } from './diff-summary';
import { canNest, canBeRoot } from './canNest';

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

export function setMetadata(diff: DryRunDiffEntry[], written: ReadonlySet<string>, patch: { requirementType?: string | null; discipline?: string | null; localIds?: string[] }): DryRunDiffEntry[] {
  const targetIds = patch.localIds ? new Set(patch.localIds) : null;
  const isExcluded = buildExclusionChecker(diff);
  return diff.map((entry) => {
    if (entry.type !== 'Requirement' || entry.action !== 'create') return entry;
    if (written.has(entry.localId)) return entry;
    if (targetIds !== null) {
      if (!targetIds.has(entry.localId)) return entry;
    } else if (isExcluded(entry)) {
      return entry;
    }
    return {
      ...entry,
      ...(patch.requirementType !== undefined ? { requirementType: patch.requirementType } : {}),
      ...(patch.discipline !== undefined ? { discipline: patch.discipline } : {}),
    };
  });
}

export function addEntry(diff: DryRunDiffEntry[], mode: string, input: { parentLocalId: string | null; type: string; title: string; description: string }): DryRunDiffEntry[] {
  let parentEntry: DryRunDiffEntry | undefined;
  if (input.parentLocalId !== null) {
    parentEntry = diff.find((entry) => entry.localId === input.parentLocalId);
    if (!parentEntry) throw new NotFoundException(`Diff entry ${input.parentLocalId} not found`);
  }

  if (mode === 'baseline') {
    // BASELINE has no root-creation concept -- every BASELINE item's type
    // is inherited from a real parent's own childType; there is no
    // top-level type to infer without one, so a null parentLocalId is
    // simply not a valid request here (the frontend's AddChildForm never
    // offers root placement in BASELINE mode -- see its own doc comment).
    if (!parentEntry) {
      throw new BadRequestException('a BASELINE job requires an existing parent to add a child under');
    }
    // A manually-added entry's childType is ALWAYS null (never recomputed
    // by ingestion -- see the newEntry literal below), so in BASELINE mode
    // the childType-equality check just below can never be satisfied by
    // any real type string. Without this explicit case the caller would
    // only ever see "does not match the required child type 'null'",
    // which reads as a caller bug rather than what it actually is: a
    // manually-added parent's allowed child type is fundamentally
    // undetermined in a BASELINE job (there's no per-node inference to
    // read a childType from). SURVEY mode has no such gap -- its branch
    // below validates by category via canNest, which manual parents
    // participate in exactly like any other node.
    if (parentEntry.isManual) {
      throw new BadRequestException('cannot add a child under a manually-added entry in a BASELINE job');
    }
    if (input.type !== parentEntry.childType) {
      throw new BadRequestException(`type '${input.type}' does not match the required child type '${parentEntry.childType}'`);
    }
  } else if (parentEntry) {
    // CR: reparent -- was a flat `['Epic','Feature','Requirement'].includes()`
    // membership check with no relationship to the parent's type at all,
    // e.g. a SURVEY job could add an Epic as a child of a Requirement. Now
    // routes through the same canNest tier rule the move endpoint uses, so
    // this path and moveDiffEntry share one definition of "valid parent."
    if (!canNest(input.type, parentEntry.type)) {
      throw new BadRequestException(`a ${input.type} cannot be added under a ${parentEntry.type}`);
    }
  } else {
    // CR: reparent -- root creation in SURVEY mode, mirroring
    // moveDiffEntry's own canBeRoot check (root_regrouping.py's rule: the
    // top category, or a Feature when the document has no Epic at all).
    const anyEpicExists = diff.some((entry) => entry.type === 'Epic');
    if (!canBeRoot(input.type, anyEpicExists)) {
      throw new BadRequestException(`a ${input.type} cannot be a top-level item here`);
    }
  }
  const sourceHash = createHash('sha256').update(input.description).digest('hex');
  const newEntry: DryRunDiffEntry = {
    localId: `manual-${diff.length}-${Date.now()}`,
    parentLocalId: input.parentLocalId,
    type: input.type,
    title: input.title,
    description: input.description,
    action: 'create',
    existingAdoId: null,
    similarity: null,
    sourceHash,
    customerId: null,
    seCoverageRef: null,
    tags: [],
    qualityScore: null,
    qualityIssues: [],
    childType: null,
    isManual: true,
  };
  const updated = [...diff, newEntry];
  return updated;
}

export function moveEntry(diff: DryRunDiffEntry[], localId: string, input: { parentLocalId: string | null; anchorLocalId?: string | null; placement?: 'before' | 'after' }): DryRunDiffEntry[] {
  const entry = diff.find((e) => e.localId === localId);
  if (!entry) throw new NotFoundException(`Diff entry ${localId} not found`);
  const newParent = input.parentLocalId !== null ? diff.find((e) => e.localId === input.parentLocalId) : null;
  if (input.parentLocalId !== null && !newParent) {
    throw new NotFoundException(`Diff entry ${input.parentLocalId} not found`);
  }

  // Cycle guard -- confirm()'s own isExcluded() walks parentLocalId
  // ancestry with no cycle check and would infinite-loop in production on
  // a cyclic tree; this is the one place a cycle could be introduced.
  if (input.parentLocalId !== null) {
    let cursor: DryRunDiffEntry | undefined = newParent ?? undefined;
    while (cursor) {
      if (cursor.localId === localId) {
        throw new BadRequestException('cannot move an item inside its own descendant');
      }
      cursor = cursor.parentLocalId ? diff.find((e) => e.localId === cursor!.parentLocalId) : undefined;
    }
  }

  // Tier rule -- same-tier (e.g. Epic under Epic) is intentionally
  // ALLOWED here (see DESIGN.md §11.5's `same tier` badge) even though
  // it's flagged client-side; only an actual tier violation is rejected.
  if (newParent) {
    if (!canNest(entry.type, newParent.type)) {
      throw new BadRequestException(`a ${entry.type} cannot be nested under a ${newParent.type}`);
    }
  } else {
    const anyEpicExists = diff.some((e) => e.type === 'Epic');
    if (!canBeRoot(entry.type, anyEpicExists)) {
      throw new BadRequestException(`a ${entry.type} cannot be a top-level item here`);
    }
  }

  const fromIndex = diff.indexOf(entry);
  diff.splice(fromIndex, 1);
  entry.parentLocalId = input.parentLocalId;

  let insertAt: number;
  if (input.anchorLocalId) {
    const anchorIndex = diff.findIndex((e) => e.localId === input.anchorLocalId);
    if (anchorIndex === -1) throw new NotFoundException(`Diff entry ${input.anchorLocalId} not found`);
    // CR: reparent review fix -- the anchor must actually be a sibling
    // under the requested parentLocalId. DiffTree.tsx always supplies a
    // real sibling as the anchor, so this wasn't reachable from the
    // shipped UI, but nothing previously stopped a malformed/stale
    // request from splicing an entry into an arbitrary array position
    // relative to unrelated nodes (harmless to tree structure -- render
    // groups strictly by parentLocalId -- but a confusing sibling order
    // for the true siblings).
    if (diff[anchorIndex].parentLocalId !== input.parentLocalId) {
      throw new BadRequestException(`Diff entry ${input.anchorLocalId} is not a sibling under the requested parent`);
    }
    insertAt = input.placement === 'before' ? anchorIndex : anchorIndex + 1;
  } else {
    // No explicit sibling anchor -- land after the new parent's last
    // existing child (or at the end, for a root move) rather than ahead
    // of siblings that were already there.
    let lastSiblingIndex = -1;
    diff.forEach((e, i) => {
      if (e.parentLocalId === input.parentLocalId) lastSiblingIndex = i;
    });
    insertAt = lastSiblingIndex === -1 ? diff.length : lastSiblingIndex + 1;
  }
  diff.splice(insertAt, 0, entry);

  return diff;
}

export function changeType(diff: DryRunDiffEntry[], localId: string, type: string): DryRunDiffEntry[] {
  const entry = diff.find((e) => e.localId === localId);
  if (!entry) throw new NotFoundException(`Diff entry ${localId} not found`);
  if (entry.type === type) return diff;
  if (entry.action !== 'create') {
    throw new BadRequestException(`Diff entry ${localId} is an existing work item; only an item this job creates can change type`);
  }
  const parent = entry.parentLocalId ? diff.find((e) => e.localId === entry.parentLocalId) : undefined;
  if (parent) {
    if (!canNest(type, parent.type)) throw new BadRequestException(`a ${type} cannot be nested under a ${parent.type}`);
  } else if (type !== 'Epic') {
    // The owner's ladder: only Epics are roots (a move may still use canBeRoot's no-Epic fallback; a type change does not).
    throw new BadRequestException(`a ${type} cannot be a top-level item here`);
  }
  const blocking = diff.filter((e) => e.parentLocalId === localId && !canNest(e.type, type));
  if (blocking.length > 0) {
    throw new BadRequestException(`a ${type} cannot hold the ${blocking[0].type} under it`);
  }
  const original = entry.retypedFrom ?? entry.type;
  entry.type = type;
  if (type === original) delete entry.retypedFrom;
  else entry.retypedFrom = original;
  return diff;
}
