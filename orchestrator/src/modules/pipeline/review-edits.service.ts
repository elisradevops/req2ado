// The reviewer's decisions on a job waiting for review: what may still be changed, the change itself (review-edits.ts, review-mutators.ts) and its audit line.
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import * as edits from './review-edits';
import type { McpClient } from './mcp.client';
import { ReviewStore } from './review-store';
import { AdoFieldResolver } from './ado-fields';
import type { DryRunDiffEntry, SuggestionDecision, WarningRecord } from '../writeback/dry-run.service';
import { acknowledgeRecords, chooseCustomerLinks, excludeEntries, overrideDuplicates, resolveAssets, setReviewed, setSkipApproval, undoOverrides } from './review-mutators';
import { reviewChanges } from './review-log';
import { ACKNOWLEDGE_ONLY_KINDS, COUNTED_ACK_KINDS } from './write-gate';
import { setReviewerOutcomes } from './dedup-decision-log';

// How a counted acceptance reads on the audit trail, per kind (the kinds are write-gate's COUNTED_ACK_KINDS).
const COUNTED_ACCEPTANCE_LABELS: Record<string, { singular: string; plural: string; without: string }> = {
  missing_source_reference: { singular: 'requirement', plural: 'requirements', without: 'without a Customer ID' },
};

// How an acknowledgement of an ACKNOWLEDGE_ONLY_KINDS finding reads on the audit trail (counted in records: one per finding).
const ACKNOWLEDGEMENT_LABELS: Record<string, { singular: string; plural: string; accepted: string; undone: string }> = {
  near_duplicate_conflict: {
    singular: 'conflict',
    plural: 'conflicts',
    accepted: 'both items of each are kept as they are',
    undone: 'open again',
  },
};

export class ReviewEditsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly mcpClient: McpClient,
    private readonly adoFields: AdoFieldResolver,
    private readonly review: ReviewStore,
  ) {}

  // Before a split gives a new item a Customer ID: nothing in Azure DevOps may carry it already, or the write would make a second copy. A
  // check that cannot run refuses too. A project without a Customer ID field has nothing to match.
  async assertCustomerIdFree(id: string, localId: string, customerId: string | null, credential?: { orgUrl: string; pat: string }): Promise<void> {
    const value = customerId?.trim();
    if (!value) return;
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    const entries = (job.dryRunDiff as unknown as DryRunDiffEntry[] | null) ?? [];
    const type = entries.find((entry) => entry.localId === localId)?.type ?? 'Requirement';
    const project = job.adoProject ?? job.areaPath.split('\\')[0];
    let ids: number[];
    try {
      const categories = (await this.mcpClient.discoverWorkItemTypeCategories(project, credential)) as unknown as Record<string, string | undefined>;
      const field = await this.adoFields.customerIdField(new Map(), categories[type] ?? type, project, credential);
      if (field === null) return;
      ids = await this.mcpClient.queryIds({ [field]: value }, project, credential);
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility; the caller gets a plain refusal
      console.error(`Customer ID check for a split of job ${id} failed:`, error);
      throw new ServiceUnavailableException(`Could not check Azure DevOps for ${value}, so nothing was split. Try again.`);
    }
    if (ids.length > 0) throw new ConflictException(`${value} is already in Azure DevOps (#${ids[0]}), so it cannot be given to a new item`);
  }

  async setDiffEntryExcluded(id: string, localId: string, excluded: boolean): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => excludeEntries(diff, [localId], excluded));
  }

  // "Create as new item" on a skipped near-duplicate: the item becomes a plain create that remembers what it matched, so the choice can be
  // undone. The existing item is never touched. `relateToExisting` adds a Related link to it, kept as a resolved trace link on the entry so the
  // write, its retries and the write preview treat it like every other link; `linkTree: false` leaves the new item out of this job's
  // parent/child links (see selectEntriesToLink).
  async overrideDuplicate(id: string, localId: string, options: { linkTree: boolean; relateToExisting: boolean }): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    const updated = await this.review.mutateDiff(id, (diff) => overrideDuplicates(diff, [localId], options));
    // The decision log learns what the reviewer chose (best-effort: never fails the action).
    await setReviewerOutcomes(this.prisma, id, { createdAnyway: [localId] });
    return updated;
  }

  // The reviewer's explicit decision on proposed near-duplicate skips: no item is left uncreated on a similarity match alone (write-gate.ts).
  // `approved` true keeps each listed item skipped; false takes the approval back, and the write is blocked again until it is decided.
  // Every listed id must be a skip still in the diff and not yet written, or nothing changes: a bulk approval covers exactly the items
  // the reviewer was shown, never a different set.
  async setDuplicateSkipApproval(id: string, localIds: string[], approved: boolean): Promise<{ dryRunDiff: DryRunDiffEntry[]; changed: number }> {
    const unique = [...new Set(localIds)];
    if (unique.length === 0) throw new BadRequestException('no items to decide');
    for (const localId of unique) await this.review.assertNotWritten(id, localId);
    let changed = 0;
    const dryRunDiff = await this.review.mutateDiff(id, (diff) => {
      const result = setSkipApproval(diff, unique, approved);
      changed = result.changed;
      return result.diff;
    });
    // The decision log learns what the reviewer chose (best-effort: never fails the action).
    await setReviewerOutcomes(this.prisma, id, approved ? { keptSkipped: unique } : { undone: unique });
    return { dryRunDiff, changed };
  }

  // The reviewer's choice among the existing items that carry a customer code a row names (customer-links.ts): the items to link, or none.
  // A code several items carry blocks the write until it is chosen (write-gate.ts); the choice can be made again until the write.
  async chooseCustomerLink(id: string, localId: string, code: string, adoIds: number[]): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => chooseCustomerLinks(diff, [{ localId, code, adoIds }]));
  }

  // The reviewer's opt-in to fill an existing item's empty Customer ID (owner decision 2026-12-17): the value to write, or null to take it back.
  // Only an item that already exists can be filled, and only where the project has a Customer ID field. It is written at the write, and only if
  // the field is still empty then.
  async setCustomerIdFill(id: string, localId: string, value: string | null): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    const trimmed = value === null ? null : value.trim();
    if (trimmed !== null && (trimmed === '' || trimmed.length > 255)) throw new BadRequestException('the Customer ID to write must be 1 to 255 characters');
    return this.review.mutateDiff(id, (diff) => {
      const index = diff.findIndex((entry) => entry.localId === localId);
      if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      const entry = diff[index];
      if (trimmed !== null) {
        if ((entry.action !== 'reuse' && entry.action !== 'dedup_skip') || entry.existingAdoId === null) {
          throw new BadRequestException('only an item that already exists in Azure DevOps can have its Customer ID filled');
        }
        if (!entry.customerIdField) throw new BadRequestException('this project has no Customer ID field to fill');
      }
      const { customerIdFill: _was, ...rest } = entry;
      diff[index] = trimmed === null ? rest : { ...rest, customerIdFill: { value: trimmed } };
      return diff;
    });
  }

  async undoDuplicateOverride(id: string, localId: string): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    const updated = await this.review.mutateDiff(id, (diff) => undoOverrides(diff, [localId]));
    await setReviewerOutcomes(this.prisma, id, { undone: [localId] });
    return updated;
  }

  // Reviewer correction of figure placement before the write. The figure keeps its list kind (captioned stays captioned, an uncaptioned one
  // takes its insignificant marker along). A null target marks it detached on the source entry (`detachedFigureIds`, the lists stay as they are),
  // so it is never attached automatically and the choice is undoable: a target equal to the source re-attaches a detached figure, or attaches
  // one judged decorative (its insignificant marker is cleared). Moving a detached
  // figure elsewhere clears the marker. The stored bytes are not touched. Entry descriptions are not edited.
  // The reviewer's decision about a figure or table of a canonical reading that no item carries (an 'assets_unattached' record): attach it
  // to an item (a figure to its figure list, uploaded at the write like any other; a table written into the item's description as the table
  // itself), mark it not needed (kept, not written), or undo either. The decision is stored on the record (detail.resolutions), so it
  // survives reopening the job and the Write gate counts it (write-gate.ts UNRESOLVED_ASSET); undo reopens it. Attaching an asset that is
  // already attached moves it. The record and the review tree change in one versioned write, so neither can be left half-done.
  async resolveAsset(
    id: string,
    assetId: string,
    decision: 'attach' | 'not_needed' | 'undo',
    targetLocalId: string | null,
  ): Promise<{ warnings: (WarningRecord | string)[]; dryRunDiff: DryRunDiffEntry[] }> {
    if (decision === 'attach') {
      if (!targetLocalId) throw new BadRequestException('targetLocalId is required to attach an asset');
      await this.review.assertNotWritten(id, targetLocalId);
    }
    const next = await this.review.mutateState(id, (state) => resolveAssets(state, [{ assetId, decision, targetLocalId }], { jobId: id }));
    return { warnings: next.warnings, dryRunDiff: next.diff };
  }

  async moveFigure(id: string, sourceLocalId: string, figureId: string, targetLocalId: string | null): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, sourceLocalId);
    if (targetLocalId !== null) await this.review.assertNotWritten(id, targetLocalId);
    return this.review.mutateDiff(id, (diff) => edits.moveFigure(diff, sourceLocalId, figureId, targetLocalId));
  }

  // A table the reading attached to one item, moved by the reviewer to another (and back, the same way): its id, and its exact HTML in the
  // written description, go with it, so what Azure DevOps receives follows the decision. Only items this job creates take a table.
  async moveTable(id: string, sourceLocalId: string, tableId: string, targetLocalId: string): Promise<DryRunDiffEntry[]> {
    if (targetLocalId === sourceLocalId) throw new BadRequestException('the table is already on this entry');
    await this.review.assertNotWritten(id, sourceLocalId);
    await this.review.assertNotWritten(id, targetLocalId);
    return this.review.mutateDiff(id, (diff) => edits.moveTable(diff, sourceLocalId, tableId, targetLocalId));
  }

  // The review gate for a generated section (proposed acceptance criteria): it reaches ADO only while accepted, and the default is not
  // written. Only a criteria proposal on an entry confirm() would create can be accepted -- a needs-input note is informational.
  async setProposalAccepted(id: string, localId: string, accepted: boolean): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.setProposalAccepted(diff, localId, accepted));
  }

  /**
   * The reviewer's decision on an entry's business impact: `text` replaces the drafted text (marking it edited; an empty text removes the
   * draft and withdraws it), `accepted` decides whether confirm() writes it. Create entries only -- only they are written -- and only an
   * entry that has an impact.
   */
  async setImpact(id: string, localId: string, change: { text?: string; accepted?: boolean }): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.setImpact(diff, localId, change));
  }

  // "To be discussed": parks a proposed rewrite for the work item's ADO Discussion (written by confirm() as System.History). The entry's
  // own title/description stay as extracted, so no quality-stale/proposal side effects. Create entries only -- only they are written.
  async addDiscussionEntry(
    id: string,
    localId: string,
    entry: { proposedTitle?: string; proposedDescription?: string },
  ): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.addDiscussionEntry(diff, localId, entry));
  }

  async removeDiscussionEntry(id: string, localId: string, entryId: string): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.removeDiscussionEntry(diff, localId, entryId));
  }

  // Advisory "I've checked these" flag, set in bulk so marking 80 items is
  // one request and one version bump instead of 80 racing read-modify-writes.
  // Never read by confirm() -- see DryRunDiffEntry.reviewed.
  async setDiffEntriesReviewed(id: string, localIds: string[], reviewed: boolean): Promise<DryRunDiffEntry[]> {
    return this.review.mutateDiff(id, (diff) => setReviewed(diff, localIds, reviewed));
  }

  // Marks integrity warnings as handled. Addressed by `kind` (plus, to ack a
  // single record, its `raw` text) rather than by array index: the warnings
  // array is also rewritten elsewhere (a trace-link retry drops/shrinks its
  // own record), which would shift indices under a client holding a stale
  // view. A legacy plain-string warning can't carry the flag and is skipped.
  // Same version/status-guarded retry loop as mutateDiffVersioned, so it
  // can't clobber -- or be clobbered by -- a concurrent diff edit.
  async setWarningsAcknowledged(
    id: string,
    input: { kind: string; raws?: string[]; acknowledged: boolean },
  ): Promise<(WarningRecord | string)[]> {
    const saved = await this.review.versionedSave(id, (job) => {
      const warnings = (job.warnings as (WarningRecord | string)[] | null) ?? [];
      const before = structuredClone(warnings);
      const acknowledged = acknowledgeRecords(warnings, input, { jobId: id });
      const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
      return {
        data: { warnings: acknowledged.warnings as any },
        events: () => reviewChanges({ diff, warnings: before }, { diff, warnings: acknowledged.warnings }),
        result: acknowledged,
      };
    }, `Job ${id}'s warnings were changed by another request while this edit was being applied -- please retry.`);
    const { warnings: next, changedRecords, changedNodeIds } = saved;
    if (changedRecords > 0) {
      if (ACKNOWLEDGE_ONLY_KINDS.has(input.kind)) await this.auditAcknowledgement(id, input.kind, input.acknowledged, changedRecords);
      else await this.auditCountedAcceptance(id, input.kind, input.acknowledged, changedNodeIds.length || changedRecords);
    }
    return next;
  }

  // A counted acceptance ("write these without a Customer ID") is a decision about many items at once, so it is on the audit trail: how many, and
  // whether it was taken back. Best effort: the acknowledgement is already stored, and a missing audit line must not undo or fail it. Public for the review-decisions service.
  async auditCountedAcceptance(id: string, kind: string, accepted: boolean, count: number): Promise<void> {
    const label = COUNTED_ACK_KINDS.has(kind) ? COUNTED_ACCEPTANCE_LABELS[kind] : undefined;
    if (!label) return;
    const noun = count === 1 ? label.singular : label.plural;
    const message = accepted
      ? `Accepted ${count} ${noun} ${label.without}: they will be written without one.`
      : `Acceptance undone: ${count} ${noun} ${label.without} (open again).`;
    try {
      await this.prisma.auditEntry.create({ data: { jobId: id, message } });
    } catch {
      // Best effort, as described above.
    }
  }

  // An acknowledged conflict is a decision to write both items as they are: on the audit trail, like a counted acceptance. Best effort. Public for the review-decisions service.
  async auditAcknowledgement(id: string, kind: string, acknowledged: boolean, count: number): Promise<void> {
    const label = ACKNOWLEDGEMENT_LABELS[kind];
    if (!label) return;
    const noun = count === 1 ? label.singular : label.plural;
    const message = acknowledged ? `Acknowledged ${count} ${noun}: ${label.accepted}.` : `Acknowledgement undone: ${count} ${noun} (${label.undone}).`;
    try {
      await this.prisma.auditEntry.create({ data: { jobId: id, message } });
    } catch {
      // Best effort, as for a counted acceptance.
    }
  }

  async setRequirementMetadata(
    id: string,
    patch: { requirementType?: string | null; discipline?: string | null; localIds?: string[] },
  ): Promise<DryRunDiffEntry[]> {
    const written = await this.prisma.createdItemMapping.findMany({ where: { jobId: id }, select: { localId: true } });
    const writtenSet = new Set(written.map((m) => m.localId));
    return this.review.mutateDiff(id, (diff) => edits.setMetadata(diff, writtenSet, patch));
  }

  async editDiffEntry(
    id: string,
    localId: string,
    patch: edits.EntryPatch,
  ): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.editEntry(diff, localId, patch));
  }

  /**
   * Keeps the assistant's newest suggestion with the item (DESIGN.md §11.4.6), so it survives closing the chat and stepping to another item.
   * Only the newest is kept: a new one replaces the old.
   */
  async setSuggestion(
    id: string,
    localId: string,
    input: { proposedTitle?: string | null; proposedDescription?: string | null },
  ): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    const title = input.proposedTitle?.trim() ? input.proposedTitle : null;
    const description = input.proposedDescription?.trim() ? input.proposedDescription : null;
    if (title === null && description === null) throw new BadRequestException('proposedTitle or proposedDescription is required');
    return this.review.mutateDiff(id, (diff) => edits.setSuggestion(diff, localId, title, description));
  }

  /**
   * Records what the reviewer did with the item's suggestion (rejected, or parked in the Discussion). An accept is recorded by the edit that
   * applies it. A decision for a suggestion that has since been replaced is ignored, never applied to the newer one.
   */
  async decideSuggestion(id: string, localId: string, decision: Exclude<SuggestionDecision, 'pending' | 'accepted'>, suggestionId?: string): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.decideSuggestion(diff, localId, decision, suggestionId));
  }

  /**
   * Undo of an applied suggestion: puts back the text AND the scores it replaced, from the saved revision, and makes the suggestion pending again.
   * Refused once the item has been edited since: an undo must never overwrite the reviewer's later work.
   */
  async revertDiffEntry(id: string, localId: string): Promise<DryRunDiffEntry[]> {
    await this.review.assertNotWritten(id, localId);
    return this.review.mutateDiff(id, (diff) => edits.revertEntry(diff, localId));
  }

  async addDiffEntry(
    id: string,
    input: { parentLocalId: string | null; type: string; title: string; description: string },
  ): Promise<DryRunDiffEntry[]> {
    return this.review.mutateDiff(id, (diff, job) => edits.addEntry(diff, job.mode, input));
  }

  // Reparent (parentLocalId alone) and/or reorder among siblings
  // (anchorLocalId + placement, parentLocalId unchanged for a pure reorder).
  // Every check below is local to dryRunDiff plus two Prisma reads (the
  // already-linked mapping guard and the version-guarded row read, which
  // re-reads on a lost concurrency race) -- no MCP client call, so this
  // endpoint still has no network round-trip and no 500 surface. See
  // DESIGN.md §11.5 for the UI this backs.
  async moveDiffEntry(
    id: string,
    localId: string,
    input: { parentLocalId: string | null; anchorLocalId?: string | null; placement?: 'before' | 'after' },
  ): Promise<DryRunDiffEntry[]> {
    // Two distinct rules here, not one -- audited end-to-end (see DESIGN.md
    // §11.5's "already in ADO" badge) to confirm this is the complete
    // policy, not just what happened to be reachable:
    //
    // 1. REJECT a move that would be CONTRADICTED by a write this job
    //    already made. `mapping.linked` means a prior confirm attempt on
    //    THIS job already ran linkParentChild for this localId under its
    //    OLD parent -- linkParentChild only ever does op:'add' on
    //    /relations/-, there is no remove path anywhere in the MCP server,
    //    so a new parentLocalId here could never actually reach ADO on a
    //    resumed confirm. Reject rather than let the tree silently diverge
    //    from what confirm() will really do.
    // 2. ALLOW, and label in the UI, a move that can never reach ADO at
    //    all. A 'reuse'/'dedup_skip' entry (existingAdoId set) has no
    //    CreatedItemMapping row -- THIS job never created or linked it --
    //    so `mapping` is null and this check is a no-op for it. That's
    //    intentional, not an oversight: confirm()'s own toLink filter
    //    (this same file) unconditionally excludes both actions from
    //    linkParentChild -- ADO enforces at most one Parent relation per
    //    work item (confirmed live: re-adding one 400s with TF401349), and
    //    a matched item's real position is not this job's to re-assert.
    //    The move is still allowed to persist in dryRunDiff because it's a
    //    legitimate, real thing for a reviewer to want: reorganizing this
    //    REVIEW tree for their own reading, independent of whether ADO's
    //    real hierarchy moves with it. See DiffTree.tsx's badge for the one
    //    thing this move DOES still affect for real: a brand-new item
    //    placed as this entry's child links for real, on confirm.
    //
    // SWEEP.md 8a: hoisted above the version-guarded read below because
    // that guard's mutator is synchronous and because this lookup is keyed
    // on { jobId, localId } alone -- it does not depend on the diff array,
    // so issuing it once rather than once per retry attempt changes nothing
    // about what it checks.
    const mapping = await this.prisma.createdItemMapping.findUnique({
      where: { jobId_localId: { jobId: id, localId } },
    });
    if (mapping?.linked) {
      throw new ConflictException(`Diff entry ${localId} is already linked in Azure DevOps and cannot be reparented`);
    }

    return this.review.mutateDiff(id, (diff) => edits.moveEntry(diff, localId, input));
  }

  /**
   * The reviewer changes an item's type within the ladder (owner decision, 2026-11-25): only to a type the item's parent allows for it
   * (canNest; at the top only an Epic) and that allows each of its children, only for an item this job will create (a reused or skipped item is an
   * existing work item, not this job's to retype), and never once this job has written it. The entry keeps the type it had first
   * (`retypedFrom`), so Undo is the same call back to it, which clears the mark.
   */
  async changeDiffEntryType(id: string, localId: string, type: string): Promise<DryRunDiffEntry[]> {
    if (type !== 'Epic' && type !== 'Feature' && type !== 'Requirement') {
      throw new BadRequestException("type must be 'Epic', 'Feature' or 'Requirement'");
    }
    const mapping = await this.prisma.createdItemMapping.findUnique({ where: { jobId_localId: { jobId: id, localId } } });
    if (mapping) {
      throw new ConflictException(`Diff entry ${localId} is already written to Azure DevOps and its type cannot be changed`);
    }
    return this.review.mutateDiff(id, (diff) => edits.changeType(diff, localId, type));
  }
}
