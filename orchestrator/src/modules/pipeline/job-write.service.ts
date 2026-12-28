// The Write: what it will do (preview), the checks and the claim (confirm), and the writing to Azure DevOps (performWrite).
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { Job, PrismaClient } from '@prisma/client';
import { CONFIRM_FAILED_PREFIX, confirmedMessage, confirmFailedMessage, linkedInsteadMessage, startStateNote } from './write-outcome';
import { createHash } from 'crypto';
import type { McpClient } from './mcp.client';
import { ReviewStore } from './review-store';
import { buildDedupUpsertItem, type DedupUpsertItem } from './dedup-upsert';
import { AdoFieldResolver, formatSourceRef, resolveClassificationValue, resolveStatedValue, systemTagsValue } from './ado-fields';
import type { IngestionHttpClient } from './ingestion-http.client';
import { idempotencyMapKey, type IdempotencyService } from '../writeback/idempotency.service';
import { type DiscussionEntry, type DryRunDiffEntry, type WarningRecord, parentPathsOf } from '../writeback/dry-run.service';
import { mapWithConcurrency, type SettledResult } from './map-with-concurrency';
import { pairOrphans, type OrphanCandidate } from './write-orphans';
import { buildExclusionChecker } from './diff-summary';
import { closingEvents, noteEvents, reviewRows, type ReviewEvent } from './review-log';
import { buildWritePreview, checkExternalParentRoots, findOrphanedSelections, findUnknownSelections, planHasWork, selectEntriesToCreate, selectEntriesToLink, selectTraceLinks, type WritePlanEntry, type WritePreview } from './write-plan';
import { openFixItems } from './write-gate';
import { resolveExternalParentById } from './external-parent';
import { composeAdoDescriptionHtml, composeAdoDiscussionHtml, composeImpactHtml, type DiffImpact } from './description-html';
import type { JobEventsPublisher, JobStage } from './job-events.publisher';
import { attachFigures } from './figure-attach';
import { setReviewerOutcomes } from './dedup-decision-log';
import { storedBusinessImpactField } from './target-profile';
import type { WriteResult, WriteRunner } from './job.types';

export class JobWriteService {
  private dedupUpsertRetryDelaysMs: number[] = [2000, 5000];

  constructor(
    private readonly prisma: PrismaClient,
    private readonly mcpClient: McpClient,
    private readonly idempotencyService: IdempotencyService,
    private readonly ingestionClient: IngestionHttpClient,
    private readonly writeConcurrency: number,
    private readonly adoFields: AdoFieldResolver,
    private readonly review: ReviewStore,
    private readonly jobEventsPublisher: JobEventsPublisher | undefined,
    private readonly writeRunner: WriteRunner | undefined,
  ) {}

  /** Publishes a stage for the job's open pages; a failure is logged and swallowed, because the event only informs and must never fail a write. */
  private async publishStageQuietly(id: string, stage: JobStage): Promise<void> {
    try {
      await this.jobEventsPublisher?.publish(id, stage);
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
      console.error(`Publishing ${stage} for job ${id} failed:`, error);
    }
  }

  // Writes the Customer IDs the reviewer opted in for into existing items, after the items and links: one best-effort call per item that never
  // overwrites, and a note in the audit of what happened to each. A failure here never undoes a write whose items and links already succeeded.
  private async fillCustomerIds<T extends { action: string; existingAdoId: number | null; customerIdField?: string; customerIdFill?: { value: string } }>(
    id: string,
    diff: T[],
    isExcluded: (entry: T) => boolean,
    credential: { orgUrl: string; pat: string } | undefined,
  ): Promise<void> {
    for (const entry of diff) {
      if (!entry.customerIdFill || !entry.customerIdField || entry.existingAdoId === null || isExcluded(entry)) continue;
      if (entry.action !== 'reuse' && entry.action !== 'dedup_skip') continue;
      let message: string;
      try {
        const result = await this.mcpClient.setFieldIfEmpty(entry.existingAdoId, entry.customerIdField, entry.customerIdFill.value, credential);
        message =
          result === 'filled'
            ? `Customer ID of #${entry.existingAdoId} set to ${entry.customerIdFill.value}.`
            : result === 'already_set'
              ? `Customer ID of #${entry.existingAdoId} was not filled: it already had a value.`
              : `Customer ID of #${entry.existingAdoId} was not filled: the item kept changing.`;
      } catch (error) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
        console.error(`Customer ID fill failed for #${entry.existingAdoId}:`, error);
        message = `Customer ID of #${entry.existingAdoId} could not be filled.`;
      }
      try {
        await this.prisma.auditEntry.create({ data: { jobId: id, message } });
      } catch {
        // the note is a courtesy: never fail the write over it
      }
    }
  }

  // What confirm() would do for this job right now, computed by the same rules confirm() uses (write-plan.ts). Read-only. Items and parent links a
  // failed earlier attempt already wrote are counted as done, as a retry would treat them. Trace links that succeeded are not recorded, so a
  // retry re-plans them (backlog item 33).
  async getWritePreview(id: string, selectedLocalIds?: string[]): Promise<(WritePreview & { diffVersion: number; destinationVersion: number }) | null> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) return null;
    const diff = ((job.dryRunDiff as unknown as WritePlanEntry[] | null) ?? []);
    const mappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
    this.assertValidSelection(diff, new Map(mappings.map((m) => [m.localId, m.adoWorkItemId] as const)), selectedLocalIds);
    // A figure file is deleted once uploaded, so the rows still stored are exactly the attachments a confirm() would upload.
    const figureFiles = await this.prisma.jobFigureFile.findMany({ where: { jobId: id }, select: { figureId: true } });
    const preview = buildWritePreview(diff, {
      resumedAdoIdByLocalId: new Map(mappings.map((m) => [m.localId, m.adoWorkItemId] as const)),
      alreadyLinkedLocalIds: new Set(mappings.filter((m) => m.linked).map((m) => m.localId)),
      pendingFigureIds: new Set(figureFiles.map((f) => f.figureId)),
      externalParentAdoId: job.parentWorkItemId ?? null,
    }, selectedLocalIds);
    // Plan S2: the versions of the plan this summary describes; the page sends them back with the write it approves.
    return { ...preview, diffVersion: job.diffVersion ?? 0, destinationVersion: job.destinationVersion ?? 0 };
  }

  // The same check for confirm() and the write preview: a selection must name only rows of the diff, and must not keep a new child while
  // leaving out its new parent (the child would be written with no parent link).
  private assertValidSelection(diff: WritePlanEntry[], resumedAdoIdByLocalId: Map<string, number>, selectedLocalIds?: string[]): void {
    if (selectedLocalIds === undefined) return;
    const unknown = findUnknownSelections(diff, selectedLocalIds);
    if (unknown.length > 0) {
      throw new BadRequestException(`selectedLocalIds names rows that are not in the diff: ${unknown.slice(0, 5).join(', ')}`);
    }
    const orphaned = findOrphanedSelections(diff, buildExclusionChecker(diff), { resumedAdoIdByLocalId, selectedLocalIds });
    if (orphaned.length > 0) {
      throw new BadRequestException(`selectedLocalIds keeps rows whose new parent is not selected: ${orphaned.slice(0, 5).join(', ')}`);
    }
  }

  // Write-time re-check. Another job's confirm may have written an item between the moment this diff was built and now (two proposals of the same
  // file waiting for review side by side, which is what a batch produces), and the diff cannot know. Every entry still marked `create` is looked up
  // by its source hash; a hit whose Azure DevOps item still exists becomes a `reuse` of it, so it is linked and not created twice. Skipped: an item
  // this job already wrote (a retry after a partial write), and one the reviewer chose to create anyway. A hit is never trusted blindly: the dry run
  // verifies its matches against Azure DevOps, so this does too, and a mapping whose item was deleted is forgotten, not linked. Best effort and
  // fail-open in every step (a lookup or verification error means "create as planned"). Returns how many were linked.
  // An item an earlier job wrote under a position identity two items of its file shared (before 2026-12-14 those identities could collide;
  // ingestion now gives such items identities of their own). The old identity cannot say which of the two items it was, so creating them
  // again could duplicate one, and reusing it could take one for the other. The write is refused before anything is claimed, naming the
  // items, so the reviewer excludes the ones already in Azure DevOps (or deletes the old copy) and writes again. A lookup failure refuses too:
  // a duplicate is never written silently.
  private async refuseAmbiguousEarlierWrites(
    diff: WritePlanEntry[],
    areaPath: string,
    selectedLocalIds: string[] | undefined,
    credential: { orgUrl: string; pat: string } | undefined,
  ): Promise<void> {
    const isExcluded = buildExclusionChecker(diff);
    const selected = selectedLocalIds ? new Set(selectedLocalIds) : null;
    const legacyOf = (entry: WritePlanEntry): string | null => {
      const ref = (entry as { sourceRef?: { documentPath?: string; startOffset?: number; endOffset?: number } | null }).sourceRef;
      if (!ref || typeof ref.documentPath !== 'string' || typeof ref.startOffset !== 'number' || typeof ref.endOffset !== 'number') return null;
      const legacy = createHash('sha256').update(`${ref.documentPath}\u0000${ref.startOffset}\u0000${ref.endOffset}`).digest('hex');
      return legacy !== (entry as { sourceHash?: string }).sourceHash ? legacy : null;
    };
    const candidates = diff
      .filter((entry) => entry.action === 'create' && !isExcluded(entry as never) && (selected === null || selected.has(entry.localId)) && !String(entry.localId).startsWith('synth_'))
      .map((entry) => ({ entry, legacy: legacyOf(entry) }))
      .filter((c): c is { entry: WritePlanEntry; legacy: string } => c.legacy !== null);
    // Only an identity two entries shared: the ones ingestion disambiguated.
    const count = new Map<string, number>();
    for (const c of candidates) count.set(c.legacy, (count.get(c.legacy) ?? 0) + 1);
    const ambiguous = candidates.filter((c) => (count.get(c.legacy) ?? 0) > 1);
    if (ambiguous.length === 0) return;
    let found: Map<string, number>;
    let existing: Set<number>;
    try {
      found = await this.idempotencyService.lookupMany(ambiguous.map((c) => ({ sourceHash: c.legacy, areaPath })));
      const ids = [...new Set(ambiguous.map((c) => found.get(idempotencyMapKey(c.legacy, areaPath))).filter((id): id is number => id !== undefined))];
      if (ids.length === 0) return;
      existing = new Set((await this.mcpClient.getWorkItemsBatch(ids, credential)).map((item) => item.id));
    } catch (error) {
      throw new ConflictException({
        statusCode: 409,
        code: 'earlier_write_unchecked',
        message: `Could not check whether an earlier write of this file already created some of these items (${error instanceof Error ? error.message : String(error)}). Nothing was written; try again.`,
      });
    }
    const hits = ambiguous.filter((c) => {
      const id = found.get(idempotencyMapKey(c.legacy, areaPath));
      return id !== undefined && existing.has(id);
    });
    if (hits.length === 0) return;
    const items = hits.map((c) => ({ localId: c.entry.localId, title: c.entry.title, customerId: (c.entry as { customerId?: string | null }).customerId ?? null, earlierAdoId: found.get(idempotencyMapKey(c.legacy, areaPath)) }));
    throw new ConflictException({
      statusCode: 409,
      code: 'ambiguous_earlier_write',
      message:
        `${hits.length} ${hits.length === 1 ? 'item' : 'items'} may already be in Azure DevOps from an earlier write of this file, but which item ` +
        `it was cannot be told apart (${items.map((i) => (i.customerId ? `${i.customerId}` : `"${i.title}"`) + ` → #${i.earlierAdoId}`).join(', ')}). ` +
        'Nothing was written. Check those work items in Azure DevOps, exclude the items already there from this write, then write again.',
      items,
    });
  }

  private async linkItemsWrittenByAnotherJob(
    diff: { localId: string; type?: string; action: string; existingAdoId: number | null; sourceHash: string; identityHashV2?: string | null; duplicateOf?: unknown }[],
    isExcluded: (entry: never) => boolean,
    areaPath: string,
    selectedLocalIds: string[] | undefined,
    alreadyWrittenLocalIds: ReadonlySet<string>,
    credential: { orgUrl: string; pat: string } | undefined,
    ownAdoIds: ReadonlySet<number> = new Set(),
  ): Promise<number> {
    const selected = selectedLocalIds ? new Set(selectedLocalIds) : null;
    const candidates = diff.filter(
      (entry) =>
        entry.action === 'create' &&
        !!entry.sourceHash &&
        entry.duplicateOf === undefined &&
        !alreadyWrittenLocalIds.has(entry.localId) &&
        !isExcluded(entry as never) &&
        (selected === null || selected.has(entry.localId)),
    );
    if (candidates.length === 0) return 0;
    const warn = (message: string, error: unknown): void => {
      // eslint-disable-next-line no-console -- no structured logger in this service
      console.warn(`${message}: ${error instanceof Error ? error.message : String(error)}`);
    };
    let found: Map<string, number>;
    try {
      // Both identities, as the dry run does: the position hash, and for a Requirement the v2 hash, so a renamed or shifted copy of the same
      // file confirmed by another job is found too.
      found = await this.idempotencyService.lookupMany(
        candidates.flatMap((entry) => [
          { sourceHash: entry.sourceHash, areaPath },
          ...(entry.type === 'Requirement' && entry.identityHashV2 ? [{ sourceHash: entry.identityHashV2, areaPath }] : []),
        ]),
      );
    } catch (error) {
      warn('Write-time duplicate re-check skipped', error);
      return 0;
    }
    // An identity two entries of this diff share names neither of them, and an item this job created (a retry after a partial write) was
    // written for another of its own entries, never by another job (owner acceptance run 2026-12-14: on a retry, a requirement whose
    // position identity another row shared was linked to that row's item and never created, and the write reported success).
    const shared = new Map<string, number>();
    for (const entry of diff) {
      for (const key of [entry.sourceHash, entry.type === 'Requirement' ? entry.identityHashV2 : null]) {
        if (key) shared.set(key, (shared.get(key) ?? 0) + 1);
      }
    }
    const trusted = (key: string | null | undefined): number | undefined => {
      if (!key || (shared.get(key) ?? 0) > 1) return undefined;
      const id = found.get(idempotencyMapKey(key, areaPath));
      return id !== undefined && !ownAdoIds.has(id) ? id : undefined;
    };
    // The item another job wrote for this entry: by its position hash first, then (a Requirement) by its v2 identity.
    const matchOf = (entry: (typeof candidates)[number]): number | undefined =>
      trusted(entry.sourceHash) ?? (entry.type === 'Requirement' ? trusted(entry.identityHashV2) : undefined);
    const hits = candidates.filter((entry) => matchOf(entry) !== undefined);
    if (hits.length === 0) return 0;
    const ids = [...new Set(hits.map((entry) => matchOf(entry) as number))];
    let stillExisting: Set<number>;
    try {
      stillExisting = new Set((await this.mcpClient.getWorkItemsBatch(ids, credential)).map((item) => item.id));
    } catch (error) {
      warn('Write-time duplicate re-check could not confirm the matched items still exist, so it created them as planned', error);
      return 0;
    }
    for (const id of ids) {
      if (stillExisting.has(id)) continue;
      // The mapping points at an item that was deleted in Azure DevOps: forget it, as the dry run does, so it never matches again.
      await this.idempotencyService.deleteByAdoWorkItemId(id).catch((error) => warn('Could not forget a stale mapping', error));
    }
    let linked = 0;
    for (const entry of hits) {
      const existing = matchOf(entry) as number;
      if (!stillExisting.has(existing)) continue;
      entry.action = 'reuse';
      entry.existingAdoId = existing;
      linked += 1;
    }
    return linked;
  }

  /**
   * On a retry after an interrupted Write: finds the items Azure DevOps created for it that no job recorded, records them for their planned
   * items, and returns localId -> Azure DevOps id, so the create loop skips them. Only when this job has a Write behind it that was
   * interrupted (an audit entry says so); a first Write never searches. A failure is reported on the job's audit trail and the Write goes on
   * creating everything, as before this check existed.
   */
  private async keepItemsOfInterruptedWrite(
    id: string,
    job: Job,
    toCreate: readonly { localId: string; type: string; title: string }[],
    realType: (type: string) => string,
    project: string,
    credential: { orgUrl: string; pat: string } | undefined,
  ): Promise<Map<string, number>> {
    const none = new Map<string, number>();
    let windowStart: Date | undefined;
    try {
      const interrupted = await this.prisma.auditEntry.count({
        where: { jobId: id, OR: [{ message: { startsWith: CONFIRM_FAILED_PREFIX } }, { message: { startsWith: 'Write interrupted' } }] },
      });
      if (interrupted === 0) return none;
      windowStart = (await this.prisma.jobEvent.findFirst({ where: { jobId: id, phase: 'writing' }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }))?.createdAt;
    } catch {
      // Whether a Write was interrupted cannot be read: treated as a first Write.
      return none;
    }
    if (!windowStart) return none;
    try {
      const entries = toCreate.map((entry) => ({ localId: entry.localId, type: realType(entry.type), title: entry.title }));
      const searches = [...new Map(entries.map((entry) => [`${entry.type}|${entry.title}`, { type: entry.type, title: entry.title }] as const)).values()];
      const settled = await mapWithConcurrency(searches, this.writeConcurrency, async (search) =>
        this.mcpClient.searchWorkItems({ project, titleEquals: search.title, types: [search.type], areaPath: job.areaPath, top: 10 }, credential),
      );
      const found: number[][] = [];
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        found.push(result.value);
      }
      const ids = [...new Set(found.flat())];
      if (ids.length === 0) return none;
      const items = await this.mcpClient.getWorkItemsBatch(ids, credential);
      const recorded = await this.prisma.createdItemMapping.findMany({ where: { adoWorkItemId: { in: ids } }, select: { adoWorkItemId: true } });
      const candidates: OrphanCandidate[] = items.map((item) => {
        const created = item.fields['System.CreatedDate'];
        const createdAt = created ? new Date(created) : null;
        return {
          id: item.id,
          type: item.fields['System.WorkItemType'] ?? item.type,
          title: item.fields['System.Title'] ?? '',
          areaPath: item.fields['System.AreaPath'] ?? '',
          createdAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : null,
        };
      });
      const kept = pairOrphans(entries, candidates, { areaPath: job.areaPath, windowStart, mappedAdoIds: new Set(recorded.map((row) => row.adoWorkItemId)) });
      for (const [localId, adoWorkItemId] of kept) {
        await this.prisma.createdItemMapping.upsert({
          where: { jobId_localId: { jobId: id, localId } },
          create: { jobId: id, localId, adoWorkItemId },
          update: { adoWorkItemId },
        });
      }
      if (kept.size > 0) {
        await this.prisma.auditEntry.create({
          data: {
            jobId: id,
            message: `${kept.size} ${kept.size === 1 ? 'item' : 'items'} created by the interrupted write ${kept.size === 1 ? 'was' : 'were'} found and kept, not created again: ${[...kept.values()].map((adoId) => `#${adoId}`).join(', ')}.`,
          },
        });
      }
      return kept;
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility; the audit entry below tells the person
      console.warn(`Job ${id}: could not check for items the interrupted write had already created: ${error instanceof Error ? error.message : String(error)}`);
      await this.prisma.auditEntry
        .create({ data: { jobId: id, message: 'Write continues without it: could not check for items the interrupted write had already created, so an item it created last may exist twice in Azure DevOps (check by title).' } })
        .catch(() => undefined);
      return none;
    }
  }

  /**
   * The dedup index upsert is by item id, so repeating it is safe. A transient failure (the embedding service restarting, a model being
   * loaded) is retried a few times before the caller records that the index may be only partly updated.
   */
  private async upsertDedupWithRetry(items: DedupUpsertItem[], userId: string | undefined): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.ingestionClient.upsertDedupEntriesBatch(items, userId);
        return;
      } catch (error) {
        const pause = this.dedupUpsertRetryDelaysMs[attempt];
        if (pause === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  private static sameMappingSnapshot(
    a: { localId: string; adoWorkItemId: number; linked: boolean }[],
    b: { localId: string; adoWorkItemId: number; linked: boolean }[],
  ): boolean {
    if (a.length !== b.length) return false;
    const byLocalId = new Map(b.map((m) => [m.localId, m] as const));
    return a.every((m) => {
      const other = byLocalId.get(m.localId);
      return !!other && other.adoWorkItemId === m.adoWorkItemId && other.linked === m.linked;
    });
  }

  async confirm(
    id: string,
    credential?: { orgUrl: string; pat: string },
    // Row-level deselect: when provided, only 'create' entries whose localId
    // is in this set are written -- everything else (reuse/dedup_skip
    // entries, which never trigger a create anyway) is unaffected. Omitted
    // entirely (not just empty) means "select all", matching the previous
    // all-or-nothing behavior byte-for-byte for every existing caller. This
    // is independent of, and additive with, the persistent `excluded` flag
    // set via setDiffEntryExcluded below -- either mechanism can drop a node.
    selectedLocalIds?: string[],
    // Plan S2: the review the person approved (the diff and destination versions their page showed). A different current version means
    // the plan changed after they looked: nothing is written, and they are asked to check and approve again.
    approved?: { diffVersion: number; destinationVersion: number },
    // Who confirms: the write worker resolves this user's credential (never carried in the queue). Required when a WriteRunner is set.
    userId?: string,
  ): Promise<WriteResult> {
    // Everything that can reject the request runs BEFORE the claim below: a throw after the claim and before the try (which reverts the status)
    // would leave the job stuck in 'writing'. The claim then pins the diffVersion read here, so a diff edit landing in between is not written.
    const toConfirm = await this.prisma.job.findUnique({ where: { id } });
    if (!toConfirm) throw new Error(`Job ${id} not found`);
    if (toConfirm.status !== 'diff_ready') throw new ConflictException(`Job ${id} is not in a confirmable state`);
    if (approved && (approved.diffVersion !== toConfirm.diffVersion || approved.destinationVersion !== (toConfirm.destinationVersion ?? 0))) {
      const destinationChanged = approved.destinationVersion !== (toConfirm.destinationVersion ?? 0);
      throw new ConflictException({
        code: destinationChanged ? 'destination_changed' : 'review_changed',
        message: destinationChanged
          ? 'Where the items land changed since you reviewed: check and approve again.'
          : 'The proposed items changed since you reviewed: check and approve again.',
        diffVersion: toConfirm.diffVersion,
        destinationVersion: toConfirm.destinationVersion ?? 0,
      });
    }
    // Loaded once up front (see the resume comment below): what was already durably written before this call started.
    const existingMappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
    const resumedAdoIdByLocalId = new Map(existingMappings.map((m) => [m.localId, m.adoWorkItemId]));
    const alreadyLinkedLocalIds = new Set(existingMappings.filter((m) => m.linked).map((m) => m.localId));
    const plannedDiff = (toConfirm.dryRunDiff as unknown as WritePlanEntry[] | null) ?? [];
    this.assertValidSelection(plannedDiff, resumedAdoIdByLocalId, selectedLocalIds);
    // The Write gate, where it cannot be bypassed (DESIGN.md §11.3.6): a first write is refused while a "Fix before writing" item is open.
    // Before the claim below, so a refusal leaves the job untouched. Not applied once part of the job is written: a resume finishes what was
    // already approved, and its warnings were weighed at the first write.
    if (existingMappings.length === 0) {
      const gate = openFixItems((toConfirm.warnings as unknown as (WarningRecord | string)[] | null) ?? [], plannedDiff, selectedLocalIds);
      if (gate.remaining > 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'fix_before_writing',
          message: `${gate.remaining} ${gate.remaining === 1 ? 'item' : 'items'} to fix before writing.`,
          remaining: gate.remaining,
          blockers: gate.blockers,
        });
      }
    }
    if (existingMappings.length === 0) {
      await this.refuseAmbiguousEarlierWrites(plannedDiff, toConfirm.areaPath, selectedLocalIds, credential);
    }
    if (toConfirm.parentWorkItemId != null) {
      const targetProject = toConfirm.adoProject ?? toConfirm.areaPath.split('\\')[0];
      const preCheckExclusion = buildExclusionChecker(plannedDiff);
      const rootCheck = checkExternalParentRoots(plannedDiff, preCheckExclusion, toConfirm.parentWorkItemId, selectedLocalIds);
      const roots = rootCheck.status === 'ok' ? rootCheck.roots : [];
      const rootTypes = roots.map((root) => root.type);
      const parentCheck = await resolveExternalParentById(
        this.mcpClient,
        toConfirm.parentWorkItemId,
        targetProject,
        toConfirm.areaPath,
        credential,
        // One check covers every root: an Epic root needs an Epic parent, any other root an Epic or a Feature, so an Epic among them decides.
        rootTypes.includes('Epic') ? 'Epic' : (rootTypes[0] ?? 'Epic'),
      );
      if (!parentCheck.item || !parentCheck.item.eligible) {
        throw new ConflictException(
          parentCheck.error ??
            parentCheck.item?.ineligibleReason ??
            `Parent work item #${toConfirm.parentWorkItemId} could not be verified.`,
        );
      }
      // A reused top-level item already has a parent of its own in Azure DevOps: it must be this one, or the job would claim a link it cannot make.
      const reusedRoots = roots.filter((root) => (root.action === 'reuse' || root.action === 'dedup_skip') && root.existingAdoId !== null);
      if (reusedRoots.length > 0) {
        const existingItems = await this.mcpClient.getWorkItemsBatch(
          reusedRoots.map((root) => root.existingAdoId as number),
          credential,
        );
        for (const root of reusedRoots) {
          const existing = existingItems.find((item) => item.id === root.existingAdoId);
          if (existing && existing.parentId !== null && existing.parentId !== toConfirm.parentWorkItemId) {
            throw new ConflictException(
              `Existing root "${(root as { title?: string }).title ?? root.localId}" (#${root.existingAdoId}) is already linked to parent #${existing.parentId}, not #${toConfirm.parentWorkItemId}.`,
            );
          }
        }
      }
    }
    let plan = buildWritePreview(
      plannedDiff,
      { resumedAdoIdByLocalId, alreadyLinkedLocalIds, externalParentAdoId: toConfirm.parentWorkItemId ?? null },
      selectedLocalIds,
    );
    // Nothing to create or link, and nothing written before (a resume that only has to finish is allowed): the figure files are the last thing
    // that can still make this a real write, so they are only read when everything else comes up empty.
    if (!planHasWork(plan) && plan.alreadyWritten === 0) {
      const figureFiles = await this.prisma.jobFigureFile.findMany({ where: { jobId: id }, select: { figureId: true } });
      plan = buildWritePreview(
        plannedDiff,
        {
          resumedAdoIdByLocalId,
          alreadyLinkedLocalIds,
          pendingFigureIds: new Set(figureFiles.map((f) => f.figureId)),
          externalParentAdoId: toConfirm.parentWorkItemId ?? null,
        },
        selectedLocalIds,
      );
      if (!planHasWork(plan)) throw new BadRequestException('Nothing to write: no work item to create, link or attach');
    }
    // Atomic claim: findUnique+update raced two concurrent confirms
    // (two tabs, a client timeout+retry, or an automation caller) past the
    // status check before either wrote 'writing', so both built identical
    // toCreate sets and both wrote the same items to ADO. updateMany's
    // where-clause is evaluated by Postgres as part of the single UPDATE,
    // so only the first caller's claim can ever match count: 1.
    const claim = await this.review.saveReviewed(toConfirm, {
      where: { id, status: 'diff_ready', diffVersion: toConfirm.diffVersion, destinationVersion: toConfirm.destinationVersion ?? 0 },
      data: { status: 'writing' },
    }, () => {
      const entries = plannedDiff as unknown as DryRunDiffEntry[];
      const excluded = buildExclusionChecker(plannedDiff);
      const selected = selectedLocalIds ? new Set(selectedLocalIds) : null;
      const leftOut = (entry: DryRunDiffEntry) =>
        excluded(entry as unknown as WritePlanEntry) || (selected !== null && entry.action === 'create' && !selected.has(entry.localId));
      return [
        ...closingEvents(entries, 'write_approved', leftOut),
        ...noteEvents((toConfirm.warnings as unknown as (WarningRecord | string)[] | null) ?? []),
      ];
    });
    if (claim.count === 0) {
      throw new ConflictException(`Job ${id} changed or is no longer confirmable; review the diff and confirm again`);
    }
    // The diff is final from here: tell the decision log what the reviewer did with each skip (left alone, or created anyway). Best-effort.
    const reviewed = plannedDiff as unknown as { localId: string; action: string; duplicateOf?: unknown }[];
    await setReviewerOutcomes(this.prisma, id, {
      keptSkipped: reviewed.filter((entry) => entry.action === 'dedup_skip').map((entry) => entry.localId),
      createdAnyway: reviewed.filter((entry) => entry.action === 'create' && entry.duplicateOf !== undefined).map((entry) => entry.localId),
    });
    // The mappings validated above were read BEFORE the claim: a concurrent confirm that wrote some items, failed and reset the job to diff_ready
    // (the failure path does not bump diffVersion) would still let this claim succeed on a stale snapshot and re-create those items in ADO.
    // Re-read after the claim and bail out (back to diff_ready, no audit entry, no 'writing' event) if anything differs; any error here also reverts.
    // Everything from the claim to the main try below reverts the same way (no audit entry) and rethrows the original error.
    // A revert that itself fails (DB down) must never mask the original error: it is logged and the caller rethrows the original. When the 'writing'
    // event already went out, a successful revert is announced with 'diff_ready' (best-effort) so the UI does not stay on 'writing'.
    let writingPublished = false;
    const revertClaim = async () => {
      try {
        await this.prisma.job.updateMany({ where: { id, status: 'writing' }, data: { status: 'diff_ready' } });
      } catch (revertError) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
        console.error(`Reverting job ${id} to diff_ready failed:`, revertError);
        return;
      }
      if (!writingPublished) return;
      try {
        await this.jobEventsPublisher?.publish(id, 'diff_ready');
      } catch (publishError) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
        console.error(`Publishing diff_ready for job ${id} failed:`, publishError);
      }
    };
    let job: Job;
    try {
      const claimedMappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
      if (!JobWriteService.sameMappingSnapshot(existingMappings, claimedMappings)) {
        throw new ConflictException(`Job ${id}'s written items changed while confirming; confirm again`);
      }
      const reread = await this.prisma.job.findUnique({ where: { id } });
      if (!reread) throw new Error(`Job ${id} not found`);
      job = reread;
    // Previously confirm() had no JobEventsPublisher at all -- structurally
    // incapable of publishing anything, and JobDetail.tsx had no render
    // branch for status === 'writing' either (contrast with the explicit
    // 'pending' branch), so a job mid real-ADO-write showed NOTHING in the
    // UI for however long the create/link/trace-link phases below took.
    await this.jobEventsPublisher?.publish(id, 'writing');
    writingPublished = true;
    } catch (error) {
      await revertClaim();
      throw error;
    }

    // BE-016: the Write itself runs in the write worker, so this request answers now instead of holding a connection open for minutes
    // (an idle proxy cut it mid-write, and an orchestrator restart stopped the write). The page follows it on the job's event stream:
    // 'succeeded', or 'diff_ready' with "Confirm failed (safe to retry)" in the audit log, both published by performWrite below.
    if (this.writeRunner) {
      if (!userId) {
        await revertClaim();
        throw new Error(`Job ${id}: a queued Write needs the confirming user`);
      }
      try {
        await this.writeRunner.enqueue({ jobId: id, userId, ...(selectedLocalIds ? { selectedLocalIds } : {}) });
      } catch (error) {
        await revertClaim();
        // eslint-disable-next-line no-console -- operational visibility; the caller gets a plain refusal
        console.error(`Queueing the write for job ${id} failed:`, error);
        throw new ServiceUnavailableException('The write could not be started. Nothing was written; try again.');
      }
      return { status: 'writing', createdCount: 0, queued: true };
    }
    return this.performWrite(id, credential, selectedLocalIds, { job, resumedAdoIdByLocalId, alreadyLinkedLocalIds, plannedDiff, revertClaim });
  }

  // What a write actually did, one row per item, under the name of whoever approved it. Best effort: the items are already in Azure
  // DevOps (or the write already failed), so a failure to record it is logged and changes nothing.
  private async recordWritten(
    job: Job,
    event: 'written' | 'write_failed',
    diff: readonly { localId: string; action: string; existingAdoId?: number | null }[],
  ): Promise<void> {
    try {
      const approved = await this.prisma.reviewLog.findFirst({ where: { jobId: job.id, event: 'write_approved' }, orderBy: { at: 'desc' } });
      if (!approved) return;
      const approvedRows = await this.prisma.reviewLog.findMany({ where: { jobId: job.id, event: 'write_approved', at: approved.at } });
      const mappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: job.id } });
      const adoIds = new Map(mappings.map((mapping) => [mapping.localId, mapping.adoWorkItemId]));
      // A planned create that the Write linked to an item another job had written has no mapping of its own, and is not a failure.
      const linked = new Map(diff.flatMap((entry) => (entry.action === 'reuse' && entry.existingAdoId ? [[entry.localId, entry.existingAdoId] as const] : [])));
      const events: ReviewEvent[] = approvedRows.flatMap((row): ReviewEvent[] => {
        const linkedTo = row.decision === 'Will be created' && !adoIds.has(row.localId ?? '') ? linked.get(row.localId ?? '') : undefined;
        const adoId = linkedTo ?? ((row.localId && adoIds.get(row.localId)) || row.adoId);
        const create = row.decision === 'Will be created' && linkedTo === undefined;
        const failed = create && !adoIds.has(row.localId ?? '');
        if (event === 'write_failed' && !failed) return [];
        const decision = failed ? 'Not created: the write failed' : create ? 'Created' : linkedTo ? 'Linked to an existing item' : row.decision;
        const { localId, itemTitle, customerId, reviewed } = row;
        return [{ event: failed ? 'write_failed' : 'written', localId, itemTitle, customerId, reviewed, decision, adoId: failed ? null : adoId }];
      });
      if (events.length > 0) await this.prisma.reviewLog.createMany({ data: reviewRows(job, approved, events) });
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
      console.error(`Recording the write of job ${job.id} in the review record failed:`, error);
    }
  }

  /**
   * The Write of a claimed job (status 'writing'): creates, links, trace links, figures, then 'succeeded'; on failure back to 'diff_ready',
   * safe to retry (CreatedItemMapping records every item already written). Called by confirm() itself without a WriteRunner, else by the
   * write worker (write.processor.ts), which passes no `prepared` and has everything read again here. A job no longer in 'writing' (its
   * Write already finished, or was put back) is left alone.
   */
  async performWrite(
    id: string,
    credential: { orgUrl: string; pat: string } | undefined,
    selectedLocalIds: string[] | undefined,
    prepared?: {
      job: Job;
      resumedAdoIdByLocalId: Map<string, number>;
      alreadyLinkedLocalIds: Set<string>;
      plannedDiff: WritePlanEntry[];
      revertClaim: () => Promise<void>;
    },
  ): Promise<WriteResult> {
    let job: Job;
    let resumedAdoIdByLocalId: Map<string, number>;
    let alreadyLinkedLocalIds: Set<string>;
    let plannedDiff: WritePlanEntry[];
    let revertClaim: () => Promise<void>;
    if (prepared) {
      ({ job, resumedAdoIdByLocalId, alreadyLinkedLocalIds, plannedDiff, revertClaim } = prepared);
    } else {
      const loaded = await this.prisma.job.findUnique({ where: { id } });
      if (!loaded || loaded.status !== 'writing') return { status: loaded?.status ?? 'missing', createdCount: 0, skipped: true };
      job = loaded;
      const mappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
      resumedAdoIdByLocalId = new Map(mappings.map((m) => [m.localId, m.adoWorkItemId]));
      alreadyLinkedLocalIds = new Set(mappings.filter((m) => m.linked).map((m) => m.localId));
      // The claim pinned diffVersion, so the job's diff is the one confirm() checked.
      plannedDiff = (job.dryRunDiff as unknown as WritePlanEntry[] | null) ?? [];
      revertClaim = async () => {
        try {
          await this.prisma.job.updateMany({ where: { id, status: 'writing' }, data: { status: 'diff_ready' } });
        } catch (revertError) {
          // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
          console.error(`Reverting job ${id} to diff_ready failed:`, revertError);
          return;
        }
        await this.publishStageQuietly(id, 'diff_ready');
      };
    }

    // Each diff entry carries its own sourceHash (per-node content hash),
    // NOT job.sourceHash (a whole-file hash) — see DryRunDiffEntry's doc
    // comment for why recording at job-level granularity silently broke
    // re-run idempotency (found via the golden E2E script: job #2's re-run
    // always showed 'create' since the recorded key never matched the
    // per-node key diff() looks up by).
    const diff = job.dryRunDiff as {
      localId: string;
      parentLocalId: string | null;
      type: string;
      title: string;
      description: string;
      action: string;
      existingAdoId: number | null;
      sourceHash: string;
      customerId: string | null;
      // Carried through from ingestion (see DryRunDiffEntry.seCoverageRef).
      // Always null coming out of ingestion; a reviewer-editable manual
      // forward reference, written to ADO below (see
      // resolveSeCoverageRefField) only once an operator configures a real
      // candidate field name -- see se-coverage-ref-fields.ts's own doc
      // comment. Declared here for the SAME reason as figureIds' own doc
      // comment below: omitting a field here silently drops it on the
      // `{...diff[index]}`-style rewrites this file does elsewhere.
      seCoverageRef: string | null;
      // Carried through from ingestion (see DryRunDiffEntry). sourceRef is
      // written to ADO below (see resolveSourceRefField); tags feeds
      // System.Tags directly. Both optional/nullable: manually-added entries
      // (addDiffEntry) and older-shaped fixtures may omit either entirely.
      sourceRef?: { documentPath: string; startOffset: number; endOffset: number; page: number | null } | null;
      tags?: string[];
      // What the file states (see DryRunDiffEntry): written to System.Tags and the Requirement Type field. Absent on older diffs.
      fileTags?: string[];
      requirementType?: string | null;
      discipline?: string | null;
      excluded?: boolean;
      traceLinks?: {
        sourceLocalId: string;
        referenceName: string;
        targetKind: 'intraJob' | 'crossJob';
        targetLocalId?: string;
        targetCustomerId?: string;
        resolvedAdoId?: number;
        resolutionStatus: 'resolved' | 'unresolved' | 'pending';
      }[];
      // Carried through from ingestion (see DryRunTreeNode.figureIds) --
      // JobFigureFile rows this entry's created/resolved work item should
      // get as ADO attachments, see the attach phase near the end of this
      // method. Optional/nullable: older/mocked diff shapes predate this.
      figureIds?: string[];
      // Carried through from ingestion (see DryRunDiffEntry.tableIds/
      // uncaptionedFigureIds) -- not consumed anywhere in this method today,
      // but must still be declared on this inline type: omitting a field
      // here silently drops it on the `{...diff[index]}`-style rewrites this
      // file does elsewhere (same class of bug figureIds itself previously
      // hit, see DryRunDiffEntry.figureIds' own doc comment).
      tableIds?: string[];
      uncaptionedFigureIds?: string[];
      discussion?: DiscussionEntry[];
      // W1 (see DryRunDiffEntry): recorded beside sourceHash so a follow-up file matches by identity v2 and can tell a changed item.
      identityHashV2?: string | null;
      contentHash?: string | null;
      backfillIdentityV2?: boolean;
      // Set when the reviewer chose "Create as new item" for an entry that matched an existing one: it is a plain create apart from that item.
      duplicateOf?: { existingAdoId: number; similarity: number | null; source?: 'changed_since_written' };
      writtenContentHash?: string | null;
      // The business impact and the reviewer's decision on it (DryRunDiffEntry.impact): written to the field Start chose when accepted.
      impact?: DiffImpact | null;
      impactAccepted?: boolean;
      // Grading by KB conditions (DryRunDiffEntry).
      qualityScore?: number | null;
      qualityCategoryScores?: Record<string, number> | null;
      qualityChecks?: { category: string; question: string; verdict: string; condition?: string; source?: string }[] | null;
      qualityFailedCategories?: string[] | null;
      qualityStale?: boolean;
    }[];

    // Excluding an entry excludes its whole subtree too, even if a descendant itself isn't marked excluded. One walker (diff-summary.ts), shared
    // with the pre-confirm summary and the write preview, so none of them can disagree with this write.
    let isExcluded: (entry: (typeof diff)[number]) => boolean;
    try {
      isExcluded = buildExclusionChecker(diff);
    } catch (error) {
      await revertClaim();
      throw error;
    }

    // Resume support (P4b, previously "not yet built" -- see this method's
    // old catch-block comment): a durable local-id -> ADO-id mapping,
    // written immediately after each create/link succeeds (not batched at
    // the end), so a failure partway through THIS call, or a prior call
    // that already got partway through, leaves correct state for a safe
    // retry. Loaded once up front; `resumedAdoIdByLocalId`/
    // `alreadyLinkedLocalIds` reflect what was already durably written
    // before this call started.
    // (read before the status claim, above)

    // Tree order from ingestion (parents appear before children — see
    // tree_builder.py's stack-based construction) means a single left-to-right
    // pass is sufficient: every entry's parentLocalId, if non-null, already
    // has its ADO id in this map by the time we reach the child.
    const adoIdByLocalId = new Map<string, number>(resumedAdoIdByLocalId);
    // Figures attach only to items this job creates or resumes, never to reuse/dedup_skip entries (their ids are only a similarity match;
    // resolvedAdoIdByLocalId is deliberately not merged here). Created ids are added as each create succeeds. buildWritePreview mirrors this.
    const figureEligibleAdoIdByLocalId = new Map<string, number>(resumedAdoIdByLocalId);
    // Customer ID's real ref name is runtime-verified, not hardcoded
    // (docs/architecture.md's "Customer ID Field Resolution") — cached for
    // this confirm() call so discoverFields is called at most once. Only
    // ever resolved for the Requirement type; see the create-loop gate below.
    const customerIdFieldByType = new Map<string, string | null>();
    // Same runtime-verified, per-type, cached-once resolution for the source
    // traceability field (see resolveSourceRefField's doc comment).
    const sourceRefFieldByType = new Map<string, string | null>();
    // Same runtime-verified, per-type, cached-once resolution for the SE
    // coverage reference field (see resolveSeCoverageRefField's doc
    // comment) -- empty candidate list by default, so this resolves null
    // on every org until explicitly configured.
    const seCoverageRefFieldByType = new Map<string, string | null>();
    // Same pattern again for requirement classification -- see
    // resolveRequirementTypeField's own doc comment for why this ALSO
    // carries allowedValues, not just a field name.
    const requirementTypeFieldByType = new Map<string, { referenceName: string; allowedValues: string[] } | null>();
    const disciplineFieldByType = new Map<string, { referenceName: string; allowedValues: string[] } | null>();
    // Requirements whose tags carried at least one category the resolved
    // field's real allowedValues couldn't represent -- collected across the
    // whole create loop into ONE warning below, matching this codebase's
    // established one-per-run dedup convention (see traceLinkFailures'
    // own warning below).
    const unmappableClassificationLocalIds: string[] = [];
    const unmappableDisciplineLocalIds: string[] = [];
    // Requirements that carried an extracted customerId but whose project
    // exposes no candidate Customer ID field at all (NEW-06 correction):
    // previously dropped silently, same "drop, don't tag" precedent as
    // sourceRef/seCoverageRef -- but unlike those two, a MISSING Customer ID
    // field is itself worth a reviewer's attention (it's the one traceability
    // value the customer spec calls out by name), so this is collected the
    // same way unmappableClassificationLocalIds is, into one combined
    // warning below rather than silence.
    const customerIdFieldMissingLocalIds: string[] = [];
    // The business-impact field Start chose for this job (Job.targetProfile, target-profile.ts), checked once against the Requirement type's
    // fields as they are now (`undefined` until checked, null when it is gone). Accepted impacts that could not be written, for one warning.
    const impactChoice = storedBusinessImpactField(job.targetProfile);
    let impactField: string | null | undefined;
    const impactNotWrittenLocalIds: string[] = [];
    // Backs fieldsFor()'s per-confirm()-call memo of ado_discover_fields_detailed
    // -- shared by resolveCustomerIdField/resolveSourceRefField above (and
    // the classification field resolver) so each work-item type triggers at
    // most one ADO round-trip total, not one per field concept.
    const fieldsByType = new Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>();
    let createdCount = 0;
    let linkedInsteadCount = 0;
    // Types whose items started in their own default state because the job's chosen state is not in their workflow (see startStateByType).
    const startStateNotes: string[] = [];

    // A failure anywhere below previously left the job stuck in 'writing'
    // forever -- confirm()'s own guard requires 'diff_ready', so no retry
    // was ever possible again without a manual DB fix. Now that
    // CreatedItemMapping durably records every create/link as it happens
    // (see above), a retry is ALWAYS safe regardless of createdCount: the
    // toCreate/toLink filters below skip anything already durably recorded,
    // so reverting to 'diff_ready' can no longer re-create an already-
    // written item (see the catch block at the end of this method).
    // Collected during the create loop below, upserted into the dedup
    // vector store in ONE batched call after the loop finishes -- previously
    // each newly-created item triggered its own /dedup/upsert call (one
    // embed() round-trip per item) inline in the loop.
    const dedupUpsertItems: DedupUpsertItem[] = [];
    // Section paths for the index entries of the items written below (C4), from the whole planned diff.
    const writtenPaths = parentPathsOf(plannedDiff as unknown as DryRunDiffEntry[]);

    // Task 2: populated by the trace-link phase's per-link catch below, read
    // after the whole try block succeeds to append a WarningRecord (2c) to
    // the same job.update that flips status to 'succeeded'. Declared out
    // here (not inside the try) specifically so it survives past the try
    // block's closing brace into that final success-path code.
    const traceLinkFailures: { sourceLocalId: string; sourceAdoId: number; targetAdoId: number; referenceName: string }[] = [];

    try {
      // Split into 'already resolved' (reuse/dedup_skip, cheap+sync) vs
      // 'needs a real create' -- the two are handled by completely
      // different phases below.
      // The rules live in write-plan.ts so the pre-write preview uses the same ones.
      linkedInsteadCount = await this.linkItemsWrittenByAnotherJob(
        diff,
        isExcluded,
        job.areaPath,
        selectedLocalIds,
        new Set(resumedAdoIdByLocalId.keys()),
        credential,
        new Set(resumedAdoIdByLocalId.values()),
      );
      const { toCreate, resolvedAdoIdByLocalId } = selectEntriesToCreate(diff, isExcluded, { resumedAdoIdByLocalId, selectedLocalIds });
      for (const [localId, adoId] of resolvedAdoIdByLocalId) adoIdByLocalId.set(localId, adoId);

      // Confirmed real bug: entry.type ("Epic"/"Feature"/"Requirement", ingestion's
      // own internal category vocabulary) was previously sent AS-IS to ADO as the
      // literal work-item type name -- correct only for a CMMI process template.
      // Agile's Requirement-category type is "User Story", Scrum's is "Product
      // Backlog Item", Basic's is "Issue" -- every one of those would 404 against
      // `_apis/wit/workitems/$Requirement`. Resolved ONCE per confirm() call (only
      // when there's actually something to create -- a resume/retry with nothing
      // left to write skips this ADO round-trip entirely, same as before this
      // existed) via ADO's own universal work-item-type-category concept, which
      // exists identically across every process template. `realType` is used at
      // every point below that sends a type name to ADO (discoverFields via
      // resolveCustomerIdField/resolveSourceRefField, createWorkItem) -- entry.type
      // itself stays the internal category label everywhere else (map keys,
      // sourceRefFieldByType, etc.), since translation only matters at the ADO
      // wire boundary.
      // Explicit column, not areaPath.split('\\')[0] -- the derivation is a
      // correct VALUE but recomputing it per call site is exactly how this
      // project param went missing from several ADO write operations in the
      // first place (see Job.adoProject's own schema.prisma doc comment).
      // Hard-fail rather than falling back to any global/derived default:
      // this is the write path, and the migration backfilled every
      // historical row, so a null here means a genuinely inconsistent row,
      // not an ordinary one.
      if (!job.adoProject) {
        throw new Error(`Job ${id} has no adoProject set -- cannot write to ADO without a resolved target project`);
      }
      const project = job.adoProject;
      let realType: (type: string) => string = (type) => type;
      if (toCreate.length > 0) {
        await this.jobEventsPublisher?.publishNarration(id, {
          phase: 'writing',
          writeSubPhase: 'discover_types',
          blocksDone: 0,
          blocksTotal: toCreate.length,
          message: 'Resolving work-item type/field configuration for this project',
        });
        const workItemTypeCategories = await this.mcpClient.discoverWorkItemTypeCategories(project, credential);
        realType = (type: string): string => workItemTypeCategories[type as keyof typeof workItemTypeCategories] ?? type;
      }

      // A retry first keeps the items the interrupted Write created but never recorded (write-orphans.ts), so they are not created twice.
      if (toCreate.length > 0) {
        const kept = await this.keepItemsOfInterruptedWrite(id, job, toCreate, realType, project, credential);
        for (const [localId, adoId] of kept) {
          adoIdByLocalId.set(localId, adoId);
          figureEligibleAdoIdByLocalId.set(localId, adoId);
          resumedAdoIdByLocalId.set(localId, adoId);
        }
        if (kept.size > 0) toCreate.splice(0, toCreate.length, ...toCreate.filter((entry) => !kept.has(entry.localId)));
      }

      // Pre-resolve every distinct type's Customer ID field BEFORE the
      // concurrent create phase below -- discoverFields is idempotent, so a
      // race between concurrent creates of the same type would only be
      // wasteful (not incorrect), but resolving up front avoids that
      // entirely and keeps customerIdFieldByType's "at most once per type"
      // guarantee exact even under concurrency.
      // Requirement-only: Customer ID is a per-Requirement, document-derived
      // attribute (see ingestion/app/leveling/id_hierarchy.py) -- Epic/
      // Feature never carry one, and this gate is what stops them from ever
      // triggering a discoverFields round-trip or receiving the field/tag
      // below.
      for (const entry of toCreate) {
        if (entry.type === 'Requirement' && entry.customerId != null && !customerIdFieldByType.has(entry.type)) {
          customerIdFieldByType.set(entry.type, await this.adoFields.customerIdField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.sourceRef != null && !sourceRefFieldByType.has(entry.type)) {
          sourceRefFieldByType.set(entry.type, await this.adoFields.sourceRefField(fieldsByType, realType(entry.type), project, credential));
        }
        // Requirement-only, same reasoning as Customer ID above.
        if (entry.type === 'Requirement' && entry.seCoverageRef != null && !seCoverageRefFieldByType.has(entry.type)) {
          seCoverageRefFieldByType.set(entry.type, await this.adoFields.seCoverageRefField(fieldsByType, realType(entry.type), project, credential));
        }
        // Requirement-only, same reasoning as Customer ID above: classification
        // (entry.tags) is a per-Requirement attribute (see Phase 3's ingestion-side
        // enforcement) -- Epic/Feature never carry one and never trigger this
        // round-trip. BASELINE jobs never carry tags at all (tree_builder.py
        // never assigns them), so this is a no-op there without needing a
        // separate mode check.
        if (entry.type === 'Requirement' && ((entry.tags?.length ?? 0) > 0 || entry.requirementType) && !requirementTypeFieldByType.has(entry.type)) {
          requirementTypeFieldByType.set(entry.type, await this.adoFields.requirementTypeField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.type === 'Requirement' && entry.discipline && !disciplineFieldByType.has(entry.type)) {
          disciplineFieldByType.set(entry.type, await this.adoFields.disciplineField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.type === 'Requirement' && entry.impactAccepted && entry.impact && impactChoice && impactField === undefined) {
          const available = await this.adoFields.fieldsFor(fieldsByType, realType(entry.type), project, credential);
          impactField = available.some((f) => f.referenceName === impactChoice.referenceName) ? impactChoice.referenceName : null;
        }
      }

      // The state each created item starts in, per type, from THIS project's own workflow for that type. An empty job state means "Default": no
      // System.State is sent and Azure DevOps uses the type's default. A chosen state a type does not have is not sent for that type either
      // (Azure DevOps refuses the whole create), so that type starts in its default state, and the write says so. A lookup that fails sends the
      // chosen state as it was: without the type's states there is nothing to check it against.
      const startStateByType = new Map<string, string | undefined>();
      if (job.state) {
        for (const type of new Set(toCreate.map((entry) => entry.type))) {
          const adoType = realType(type);
          try {
            const allowed = await this.mcpClient.readStates(adoType, project, credential);
            const match = allowed.find((name) => name.toLowerCase() === job.state.toLowerCase());
            startStateByType.set(type, match);
            if (match === undefined) {
              startStateNotes.push(startStateNote(job.state, adoType, allowed));
            }
          } catch (error) {
            startStateByType.set(type, job.state);
            // eslint-disable-next-line no-console -- no structured logger in this service
            console.warn(`Could not read the states of ${adoType} to check "${job.state}": ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      // Every create is fully independent of every other create (fields
      // are self-contained; parent linking is a separate phase below that
      // only starts once ALL creates have finished) -- safe to run with
      // bounded concurrency instead of the previous one-ADO-round-trip-at-
      // a-time sequential loop. Concurrency is grouped by parent so that
      // document-order siblings never race each other -- see the grouping
      // immediately below this section. mapWithConcurrency preserves array
      // order in its results regardless of completion order.
      // Unconditional kick-off, even when toCreate is empty -- without this,
      // the frontend ticker sat frozen on 'discover_types' (or a stale
      // "creating -- N of N" from a PRIOR confirm() attempt on a resumed
      // job) for however long this phase actually took, since the first
      // 'create' narration below only fires once item #1 finishes.
      let createProgress = 0;
      await this.jobEventsPublisher?.publishNarration(id, {
        phase: 'writing',
        writeSubPhase: 'create',
        blocksDone: 0,
        blocksTotal: toCreate.length,
        message: `Creating work items in ADO -- 0 of ${toCreate.length}`,
      });
      const createOneWorkItem = async (entry: (typeof toCreate)[number]): Promise<{ id: number }> => {
        const fields: Record<string, string> = {
          'System.Title': entry.title,
          'System.Description': composeAdoDescriptionHtml(entry),
          'System.AreaPath': job.areaPath,
        };
        const startState = startStateByType.get(entry.type);
        if (startState) fields['System.State'] = startState;
        if (job.iterationPath) {
          fields['System.IterationPath'] = job.iterationPath;
        }
        // Reviewer-parked rewrites go to the ADO Discussion, never into System.Description (BASELINE keeps the description verbatim). The
        // grading stays in req2ado: nothing of it is written to Azure DevOps (owner decision 2026-12-17).
        const history = entry.discussion?.length ? composeAdoDiscussionHtml(entry.discussion) : '';
        if (history) {
          fields['System.History'] = history;
        }
        // Requirement-only, per the gate above -- Epic/Feature never reach
        // here even when entry.customerId happens to be non-null (belt-and-
        // suspenders: ingestion's own enforcement pass already nulls it out
        // for non-Requirement nodes, see model.py's /level exit pass).
        // No System.Tags fallback when this org's process template exposes
        // no candidate field: a customer requirement's own source reference
        // is metadata, not a required field, and a free-text tag stamp
        // (`CustomerId:<value>`) turned out not to be a usable reference for
        // anyone reading it in ADO -- confirmed via a corrected audit
        // finding, not a guess. Left off entirely, same "traceability
        // metadata, not a hard failure" precedent resolveCustomerIdField's
        // own doc comment already establishes for the no-candidate-field case
        // -- but (NEW-06 correction) queued for the one combined warning
        // below instead of dropped in total silence: unlike sourceRef/
        // seCoverageRef, a missing Customer ID field is exactly the gap this
        // customer's own spec asks to be told about, not just tolerated.
        if (entry.type === 'Requirement' && entry.customerId != null) {
          const customerIdField = customerIdFieldByType.get(entry.type);
          if (customerIdField !== null && customerIdField !== undefined) {
            fields[customerIdField] = entry.customerId;
          } else {
            customerIdFieldMissingLocalIds.push(entry.localId);
          }
        }
        // Same "resolve a real field or drop it, never tag" rule as Customer
        // ID above -- NOT appended to System.Description either: that's
        // rejected elsewhere in this file as violating BASELINE's
        // verbatim-fidelity guarantee (see resolveSourceRefField's own doc
        // comment).
        if (entry.sourceRef != null) {
          const sourceRefField = sourceRefFieldByType.get(entry.type);
          if (sourceRefField !== null && sourceRefField !== undefined) {
            fields[sourceRefField] = formatSourceRef(entry.sourceRef);
          }
        }
        // SE coverage reference -- same "resolve a real field or drop it,
        // never tag" rule. Resolves to null on every org until
        // SE_COVERAGE_REF_FIELD_CANDIDATES is explicitly configured (see
        // se-coverage-ref-fields.ts), so this is a no-op write path today
        // by design, not a bug -- the field stays reviewer-visible/editable
        // in the diff regardless.
        if (entry.type === 'Requirement' && entry.seCoverageRef != null) {
          const seCoverageRefField = seCoverageRefFieldByType.get(entry.type);
          if (seCoverageRefField !== null && seCoverageRefField !== undefined) {
            fields[seCoverageRefField] = entry.seCoverageRef;
          }
        }
        // Requirement classification -- same "resolve a real field or drop
        // it, never tag" rule as Customer ID/source ref above. Unlike those
        // two, a real resolved field doesn't always mean a value gets
        // written: entry.tags might carry only categories this org's real
        // picklist can't represent (e.g. "regulatory" has no CMMI
        // counterpart at all), in which case the field is deliberately left
        // at whatever ADO's own default already is (confirmed: this org's
        // process-template default, not something this code invents) and
        // the Requirement is queued for the one combined warning below.
        // A Requirement Type the file itself states wins over the model's classification (owner decision, 2026-11-25); a stated value the
        // picklist does not have is not written and is warned about the same way.
        // The accepted business impact, to the field Start chose (owner decision 2026-12-15) -- never into the description. A field the
        // project no longer has on the type is not written to; the reviewer is told once below.
        if (entry.type === 'Requirement' && entry.impactAccepted && entry.impact?.text) {
          if (impactField) fields[impactField] = composeImpactHtml(entry.impact.text);
          else impactNotWrittenLocalIds.push(entry.localId);
        }
        if (entry.type === 'Requirement' && (entry.requirementType || (entry.tags?.length ?? 0) > 0)) {
          const requirementTypeField = requirementTypeFieldByType.get(entry.type);
          if (requirementTypeField != null) {
            const value = entry.requirementType
              ? resolveStatedValue(entry.requirementType, requirementTypeField.allowedValues)
              : resolveClassificationValue(entry.tags ?? [], requirementTypeField.allowedValues);
            if (value !== null) {
              fields[requirementTypeField.referenceName] = value;
            } else {
              unmappableClassificationLocalIds.push(entry.localId);
            }
          } else if (entry.requirementType) {
            unmappableClassificationLocalIds.push(entry.localId);
          }
        }
        if (entry.type === 'Requirement' && entry.discipline) {
          const disciplineField = disciplineFieldByType.get(entry.type);
          const value =
            disciplineField != null
              ? resolveStatedValue(entry.discipline, disciplineField.allowedValues)
              : null;
          if (value !== null) {
            fields[disciplineField!.referenceName] = value;
          } else {
            unmappableDisciplineLocalIds.push(entry.localId);
          }
        }
        // The tags the file itself states (an ADO-export Tags column) go to System.Tags, which every work-item type has. Nothing derived is
        // ever written there: the review marks (TBD, Should, ...) stay in the app, and the classification goes to its own field above.
        const systemTags = systemTagsValue(entry.fileTags ?? []);
        if (systemTags) fields['System.Tags'] = systemTags;
        let created: { id: number };
        try {
          created = await this.mcpClient.createWorkItem(realType(entry.type), fields, project, credential);
        } catch (error) {
          // An org can reject System.History on create. ADO's text alone does not say which item failed or that the "To be discussed" entries
          // caused it, so name both. The same error object is rethrown (message extended in place) so its type, and so the caller's handling, is kept.
          const discussionCount = entry.discussion?.length ?? 0;
          if (discussionCount > 0 && error instanceof Error) {
            error.message =
              `${error.message} (while creating "${entry.title}": it carries ${discussionCount} "To be discussed" ` +
              `${discussionCount === 1 ? 'entry' : 'entries'}, sent as its Discussion; if Azure DevOps rejected that field, remove ` +
              `${discussionCount === 1 ? 'it' : 'them'} and retry)`;
          }
          throw error;
        }
        // Durable resume state (P4b): written immediately, not batched at
        // the end of the create loop, so a LATER item in this same
        // mapWithConcurrency batch failing doesn't lose the fact that THIS
        // one was already created -- the next confirm() retry will see this
        // row and skip re-creating it. Written BEFORE idempotencyService.record
        // -- record() can throw on its unique constraint (a concurrent
        // resubmit computing the same sourceHash), and this mapping is what
        // lets a retry recognize the ADO item already exists instead of
        // orphaning it with no local record at all.
        await this.prisma.createdItemMapping.upsert({
          where: { jobId_localId: { jobId: id, localId: entry.localId } },
          create: { jobId: id, localId: entry.localId, adoWorkItemId: created.id },
          update: { adoWorkItemId: created.id },
        });
        // W1 dual write: the v1 row and, when ingestion gave one, the v2 row, both with the content hash of what was written. An entry
        // from before W1 (no v2, no content hash) is recorded exactly as before.
        if (entry.identityHashV2 || entry.contentHash !== undefined) {
          const contentHash = entry.contentHash ?? null;
          // A "create as new item" choice (duplicateOf) made this item apart from the one it matched: it must not repoint that item's mapping.
          await this.idempotencyService.record(entry.sourceHash, job.areaPath, created.id, { contentHash, identityVersion: 1, ...(entry.duplicateOf ? { onlyIfMissing: true } : {}) });
          if (entry.identityHashV2 && entry.type === 'Requirement') {
            // Only if missing: a second job that created its own copy must not repoint the row the first job's item already owns.
            await this.idempotencyService.record(entry.identityHashV2, job.areaPath, created.id, { contentHash, identityVersion: 2, onlyIfMissing: true });
          }
        } else if (entry.duplicateOf) {
          await this.idempotencyService.record(entry.sourceHash, job.areaPath, created.id, { contentHash: null, identityVersion: 1, onlyIfMissing: true });
        } else {
          await this.idempotencyService.record(entry.sourceHash, job.areaPath, created.id);
        }
        createProgress += 1;
        void this.jobEventsPublisher?.publishNarration(id, {
          phase: 'writing',
          writeSubPhase: 'create',
          blocksDone: createProgress,
          blocksTotal: toCreate.length,
          message: `Creating work items in ADO -- ${createProgress} of ${toCreate.length}`,
        });
        return created;
      };

      // Grouped by parent, one group per set of siblings -- concurrency
      // runs ACROSS groups (different parents' subtrees created in
      // parallel), never WITHIN a group. Real requirement this satisfies
      // (clarified live by the user): an ADO "direct links"/tree query
      // sorts each parent's children by System.Id ascending by default,
      // and ADO assigns System.Id in request-ARRIVAL order, not
      // caller-array order -- with flat concurrency, up to
      // writeConcurrency siblings could be in flight for the SAME parent
      // at once, so network jitter alone could hand a LATER document-
      // order child a LOWER id than an earlier one, scrambling the tree
      // view relative to this app's own order. Root-level entries
      // (parentLocalId === null) are grouped under one shared '__root__'
      // key so top-level siblings get the same in-order guarantee.
      const toCreateIndexByLocalId = new Map(toCreate.map((entry, i) => [entry.localId, i] as const));
      const toCreateByParent = new Map<string, typeof toCreate>();
      for (const entry of toCreate) {
        const key = entry.parentLocalId ?? '__root__';
        const list = toCreateByParent.get(key) ?? [];
        list.push(entry);
        toCreateByParent.set(key, list);
      }
      const createResults: SettledResult<{ id: number }>[] = new Array(toCreate.length);
      await mapWithConcurrency(Array.from(toCreateByParent.values()), this.writeConcurrency, async (siblings) => {
        let groupFailed = false;
        for (const entry of siblings) {
          const i = toCreateIndexByLocalId.get(entry.localId);
          if (i === undefined) {
            throw new Error(`Invariant violated: sibling group contains localId "${entry.localId}" that toCreate does not`);
          }
          if (groupFailed) {
            // A preceding sibling in this SAME group already failed --
            // deliberately do not create this one out of turn. Creating it
            // now would let a later-document-order sibling land in ADO
            // before an earlier one that's still unresolved, which is
            // exactly the ordering bug this task exists to prevent. Leaving
            // it un-created (and un-mapped in CreatedItemMapping) means the
            // next confirm() retry creates the whole remaining tail
            // together, in order, once the earlier failure is resolved.
            createResults[i] = {
              status: 'rejected',
              reason: new Error(`Skipped: an earlier sibling under the same parent failed to create; retry will recreate this item in its correct document order`),
            };
            continue;
          }
          try {
            createResults[i] = { status: 'fulfilled', value: await createOneWorkItem(entry) };
          } catch (reason) {
            createResults[i] = { status: 'rejected', reason };
            groupFailed = true;
          }
        }
      });

      let firstCreateError: unknown = null;
      for (let i = 0; i < toCreate.length; i++) {
        const result = createResults[i];
        const entry = toCreate[i];
        if (result.status === 'rejected') {
          firstCreateError ??= result.reason;
          continue;
        }
        adoIdByLocalId.set(entry.localId, result.value.id);
        figureEligibleAdoIdByLocalId.set(entry.localId, result.value.id);
        // Backstop future dedup checks against this newly-real item --
        // collected here, actually upserted in one batched call below.
        dedupUpsertItems.push(buildDedupUpsertItem(result.value.id, entry, job.areaPath, writtenPaths.get(entry.localId)));
        createdCount += 1;
      }
      if (firstCreateError !== null) {
        throw firstCreateError;
      }

      // W1 lazy backfill: an item reused through its v1 (or legacy) row gets its v2 row now, so the next follow-up file matches it by
      // identity v2 even when it moved or the file was renamed. Never a bulk rewrite, and never moves an existing row. Its content hash
      // is what is known to be in ADO (the stored one, or the verified text), so a change stays flagged until ADO is updated.
      // Best-effort: the reuse itself needs no write, so a failure here is logged and the write goes on.
      // One batched insert-if-missing for the whole job. It also covers a Requirement written by an interrupted earlier attempt, which
      // may have stopped between its v1 and its v2 record.
      const backfillRows: { sourceHash: string; areaPath: string; adoWorkItemId: number; contentHash: string | null; identityVersion: 2 }[] = [];
      for (const entry of diff) {
        if (entry.type !== 'Requirement' || !entry.identityHashV2) continue;
        if (entry.action === 'reuse' && entry.backfillIdentityV2 && entry.existingAdoId !== null) {
          backfillRows.push({ sourceHash: entry.identityHashV2, areaPath: job.areaPath, adoWorkItemId: entry.existingAdoId, contentHash: entry.writtenContentHash ?? null, identityVersion: 2 });
          continue;
        }
        const resumedAdoId = resumedAdoIdByLocalId.get(entry.localId);
        if (entry.action === 'create' && resumedAdoId !== undefined) {
          backfillRows.push({ sourceHash: entry.identityHashV2, areaPath: job.areaPath, adoWorkItemId: resumedAdoId, contentHash: entry.contentHash ?? null, identityVersion: 2 });
        }
      }
      if (backfillRows.length > 0) {
        try {
          await this.idempotencyService.recordManyIfMissing(backfillRows);
        } catch (error) {
          // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
          console.error(`Could not add ${backfillRows.length} identity v2 mapping(s):`, error);
        }
      }

      // Best-effort, same as the per-item version it replaces: a batch
      // upsert failure must not fail writes that already succeeded in ADO —
      // it only means those items' future near-duplicates might not be
      // caught. Trade-off versus the old per-item try/catch: one failure now
      // loses the dedup backstop for the whole batch, not just one item —
      // acceptable, since the batch is one job's worth of creates, and a
      // dedup-service outage failing open for an entire job (not silently
      // for scattered individual items) is easier to notice and re-run.
      if (dedupUpsertItems.length > 0) {
        try {
          await this.upsertDedupWithRetry(dedupUpsertItems, job.userId ?? undefined);
        } catch (error) {
          // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
          console.error(`Dedup batch upsert failed for ${dedupUpsertItems.length} newly-created item(s):`, error);
          // Also on the job's own audit trail: a console line alone left
          // this invisible to the user (seen live: a 401 from the embed
          // call meant these items silently never entered the dedup index).
          // Itself best-effort -- never fails the confirm.
          try {
            await this.prisma.auditEntry.create({
              data: {
                jobId: id,
                message: `Dedup index may be only partly updated for ${dedupUpsertItems.length} newly-created item(s) -- future near-duplicates of the missing ones may not be caught: ${(error as Error).message}`,
              },
            });
          } catch {
            // The audit write is a courtesy on top of an already-best-effort path.
          }
        }
      }

      // Every link is independent of every other link (each just PATCHes
      // one child work item's parent relation) -- safe to run with the same
      // bounded concurrency as the create phase, once ALL creates above
      // have finished (adoIdByLocalId is fully populated by this point).
      const toLink = selectEntriesToLink(diff, isExcluded, adoIdByLocalId, alreadyLinkedLocalIds, job.parentWorkItemId ?? null, selectedLocalIds);
      // Destination-state reconciliation before linking resumed items: if a prior
      // attempt already committed a link in Azure DevOps whose response was lost,
      // recognize the existing parentId and reconcile local state without calling
      // linkParentChild again; if the item already has a different parent, stop
      // and surface the mismatch before changing anything.
      const resumedEntriesInToLink = toLink.filter((entry) => resumedAdoIdByLocalId.has(entry.localId));
      const alreadyLinkedInDestination = new Set<string>();
      if (resumedEntriesInToLink.length > 0 && typeof this.mcpClient.getWorkItemsBatch === 'function') {
        const resumedChildIds = resumedEntriesInToLink.map((entry) => adoIdByLocalId.get(entry.localId) as number);
        const actualChildren = await this.mcpClient.getWorkItemsBatch(resumedChildIds, credential);
        const actualChildById = new Map(actualChildren.map((item) => [item.id, item]));
        for (const entry of resumedEntriesInToLink) {
          const childAdoId = adoIdByLocalId.get(entry.localId) as number;
          const intendedParentId =
            entry.parentLocalId === null
              ? (job.parentWorkItemId as number)
              : (adoIdByLocalId.get(entry.parentLocalId as string) as number);
          const actual = actualChildById.get(childAdoId);
          if (!actual) {
            throw new ConflictException(
              `Work item #${childAdoId} ("${entry.title}") from an earlier write attempt was not found in Azure DevOps. Verify the destination before retrying.`,
            );
          }
          if (actual.parentId !== null && actual.parentId !== intendedParentId) {
            throw new ConflictException(
              `Cannot link "${entry.title}" (#${childAdoId}) to parent #${intendedParentId}: it is already linked to a different parent (#${actual.parentId}) in Azure DevOps.`,
            );
          }
          if (actual.parentId === intendedParentId) {
            alreadyLinkedInDestination.add(entry.localId);
          }
        }
      }
      // Unconditional kick-off, even when toLink is empty -- previously
      // nothing published at all for an empty toLink, leaving the ticker
      // frozen on the last 'create' narration for the rest of this phase
      // even though linking (trivially) already finished.
      let linkProgress = 0;
      await this.jobEventsPublisher?.publishNarration(id, {
        phase: 'writing',
        writeSubPhase: 'link_parents',
        blocksDone: 0,
        blocksTotal: toLink.length,
        message: `Linking parent/child relations -- 0 of ${toLink.length}`,
      });
      const linkResults = await mapWithConcurrency(toLink, this.writeConcurrency, async (entry) => {
        const childAdoId = adoIdByLocalId.get(entry.localId) as number;
        const parentAdoId =
          entry.parentLocalId === null
            ? (job.parentWorkItemId as number)
            : (adoIdByLocalId.get(entry.parentLocalId as string) as number);
        if (!alreadyLinkedInDestination.has(entry.localId)) {
          await this.mcpClient.linkParentChild(childAdoId, parentAdoId, credential);
        }
        // Durable resume state (P4b): written immediately per successful
        // link, same rationale as the create-phase upsert above.
        await this.prisma.createdItemMapping.update({
          where: { jobId_localId: { jobId: id, localId: entry.localId } },
          data: { linked: true },
        });
        linkProgress += 1;
        void this.jobEventsPublisher?.publishNarration(id, {
          phase: 'writing',
          writeSubPhase: 'link_parents',
          blocksDone: linkProgress,
          blocksTotal: toLink.length,
          message: `Linking parent/child relations -- ${linkProgress} of ${toLink.length}`,
        });
      });
      const firstLinkError = linkResults.find((r) => r.status === 'rejected');
      if (firstLinkError && firstLinkError.status === 'rejected') {
        throw firstLinkError.reason;
      }

      // Trace-link writes fire last, once every entry in this confirm() call
      // has a real ADO id in adoIdByLocalId — same ordering guarantee the
      // parent-child loop above relies on. Unresolved links (bad customer id,
      // or a targetLocalId that isn't in this diff — e.g. its subtree was
      // excluded) are skipped, never thrown: per the project's "never block"
      // philosophy, a broken trace link must not fail the whole confirm.
      // Flattened once (not the previous per-entry-then-per-link nested
      // Grouped by sourceAdoId, one group per work item -- concurrency runs
      // ACROSS groups (different work items in flight at once), never
      // WITHIN a group. Real, confirmed bug this fixes: two trace-link
      // PATCHes racing against the SAME work item both read its revision
      // before either commits, so the second to land 409s with ADO's own
      // optimistic-concurrency check (TF26071 "changed by someone else since
      // you opened it") -- confirmed live, 8 of 18 figures on one real
      // Feature lost this way, silently (the existing per-link catch below
      // only logs). Serializing writes to the SAME work item removes the
      // self-race entirely; an external actor editing the same item
      // concurrently is a separate, pre-existing, accepted risk this fix
      // does not attempt to cover.
      //
      // This also fixes link ORDER, not just the race. Links for one
      // sourceAdoId are built by iterating diff and each entry's own
      // traceLinks[] in their existing (document/inference) order, then
      // written by a plain sequential for loop with no concurrency inside
      // the group -- link #2 is never sent until link #1's write (including
      // any 409 retry from the transport layer) has resolved. The flat
      // pre-fix array was in this same document order, but mapWithConcurrency
      // let up to writeConcurrency of them race, scrambling completion order
      // (and therefore each PATCH's arrival order in ADO's relations array
      // for that work item).
      //
      // Known residual limitation: ADO writes the *reverse* relation on the
      // target item too, so two links that share an endpoint transitively
      // (100→200 and 200→300) can still race even when grouped by source.
      // Fully closing that needs union-find over both endpoints, which
      // collapses to near-total serialization on a densely-linked document.
      // Grouping by source removes the dominant case (one source, many
      // targets); transport-layer 409 retry (retryWithBackoff) absorbs the
      // rest; Tasks 2-4 make anything that still fails visible and
      // recoverable.
      const toTraceLinkBySource = selectTraceLinks(diff, isExcluded, adoIdByLocalId);
      // Compute total link count once up front for the narration -- the
      // ticker's contract is per-link, not per-group. Unconditional kick-off,
      // even when empty, for same rationale as the create/link_parents
      // kick-offs above.
      const traceLinkTotalCount = Array.from(toTraceLinkBySource.values()).reduce((sum, links) => sum + links.length, 0);
      let traceLinkProgress = 0;
      await this.jobEventsPublisher?.publishNarration(id, {
        phase: 'writing',
        writeSubPhase: 'trace_links',
        blocksDone: 0,
        blocksTotal: traceLinkTotalCount,
        message: `Writing trace links -- 0 of ${traceLinkTotalCount}`,
      });
      await mapWithConcurrency(Array.from(toTraceLinkBySource.entries()), this.writeConcurrency, async ([sourceAdoId, links]) => {
        for (const link of links) {
          // Best-effort: a trace-link write failure (rejected rel, deleted
          // crossJob target, transient network error) must not abort confirm()
          // after work items in this call have already been created/parented.
          // try/catch stays INSIDE the callback (not around the
          // mapWithConcurrency call) so mapWithConcurrency never sees a
          // rejection and this phase can never throw a firstError the way the
          // create/link phases above do.
          try {
            await this.mcpClient.linkWorkItems(sourceAdoId, link.targetAdoId, link.referenceName, credential);
          } catch (error) {
            // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
            console.error(`Trace-link write failed for ${sourceAdoId} -> ${link.targetAdoId}:`, error);
            // Durable counterpart to the console.error above (Task 2b) --
            // gives Task 3's retry endpoint and the warning appended below
            // (2c) something to read once this best-effort write stays
            // failed past confirm() returning. Upsert (not create): a
            // retried confirm() re-attempting the same link must overwrite
            // the stored error, never 500 on the unique constraint. Own
            // try/catch: a bookkeeping failure here must not break the
            // best-effort contract this whole phase exists for.
            try {
              await this.prisma.jobTraceLinkFailure.upsert({
                where: {
                  jobId_sourceAdoId_targetAdoId_referenceName: {
                    jobId: id,
                    sourceAdoId,
                    targetAdoId: link.targetAdoId,
                    referenceName: link.referenceName,
                  },
                },
                create: {
                  jobId: id,
                  sourceLocalId: link.sourceLocalId,
                  sourceAdoId,
                  targetAdoId: link.targetAdoId,
                  referenceName: link.referenceName,
                  error: (error as Error).message,
                },
                update: { sourceLocalId: link.sourceLocalId, error: (error as Error).message },
              });
              // Only recorded in the in-memory list (used to build the
              // trace_link_write_failed warning below) once the durable row
              // is actually persisted -- pushing before the upsert would let
              // a bookkeeping-only failure (DB blip, or a non-Error
              // rejection making `(error as Error).message` undefined and
              // hitting the `error` column's NOT NULL constraint) leave the
              // warning promising a retry control that has no backing row.
              traceLinkFailures.push({ sourceLocalId: link.sourceLocalId, sourceAdoId, targetAdoId: link.targetAdoId, referenceName: link.referenceName });
            } catch (bookkeepingError) {
              // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
              console.error(`Failed to persist JobTraceLinkFailure for ${sourceAdoId} -> ${link.targetAdoId}:`, bookkeepingError);
            }
          } finally {
            traceLinkProgress += 1;
            void this.jobEventsPublisher?.publishNarration(id, {
              phase: 'writing',
              writeSubPhase: 'trace_links',
              blocksDone: traceLinkProgress,
              blocksTotal: traceLinkTotalCount,
              message: `Writing trace links -- ${traceLinkProgress} of ${traceLinkTotalCount}`,
            });
          }
        }
      });

      await this.fillCustomerIds(id, diff, isExcluded, credential);

      // Attach each entry's cited figures (item 20d) last, once every entry
      // in this confirm() call has a real ADO id -- same ordering guarantee
      // the trace-link phase above relies on. Deliberately silent (no
      // narration sub-phase, no frontend indicator): this is a nice-to-have
      // enrichment the attachment itself already surfaces natively in ADO's
      // own work-item view, not a step the user needs live progress for.
      // Resumability comes for free from JobFigureFile's own delete-on-
      // success below -- a row still present after a partial failure is
      // exactly what the next confirm() retry needs to pick up where it
      // left off, with no separate "attached" flag anywhere. Wrapped in its
      // OWN try/catch (unlike the create/link phases above) -- a failure
      // here must never revert an otherwise-successful confirm() back to
      // 'diff_ready' and force the user to re-review a diff whose real ADO
      // writes already fully succeeded.
      try {
        const figureNameByFigureId = new Map(
          ((job.figureDescriptions as { figureId: string; name: string | null }[] | null) ?? []).map((d) => [d.figureId, d.name]),
        );
        await attachFigures(
          { prisma: this.prisma, mcpClient: this.mcpClient, writeConcurrency: this.writeConcurrency },
          { jobId: id, diff, isExcluded, eligibleAdoIdByLocalId: figureEligibleAdoIdByLocalId, figureNameByFigureId, project, credential },
        );
      } catch (error) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
        console.error(`Figure-attachment phase failed for job ${id}:`, error);
      }
    } catch (error) {
      // Always safe to retry now: CreatedItemMapping durably recorded every
      // create/link that succeeded before this failure, so the next
      // confirm() call will skip them rather than re-creating/re-linking --
      // unlike before P4b existed, a partial write here no longer needs to
      // be marked 'failed' to avoid duplicating already-written items.
      await this.prisma.job.update({ where: { id }, data: { status: 'diff_ready' } });
      await this.prisma.auditEntry.create({
        data: { jobId: id, message: confirmFailedMessage((error as Error).message) },
      });
      await this.recordWritten(job, 'write_failed', plannedDiff);
      // Tell every open page the write is over (the early rollback above does the same): a page that did not start it would otherwise stay
      // on 'writing' until reloaded. Best-effort: it must never replace the error the caller is about to see.
      await this.publishStageQuietly(id, 'diff_ready');
      throw error;
    }

    // Refresh dryRunDiff so GET /jobs/:id stops serving the frozen
    // pre-confirm snapshot forever after a job succeeds -- confirmed real
    // bug: every entry kept existingAdoId: null even on a fully 'succeeded'
    // job, which is exactly what NodeDetailPanel.tsx's "not available"
    // placeholder is gated on, so a real, fully-attached figure showed that
    // message forever. Only every entry adoIdByLocalId actually resolved
    // (newly created OR a pre-existing reuse/dedup_skip match) gets
    // rewritten; anything excluded or never resolved is left exactly as it
    // was.
    //
    // This writes existingAdoId ONLY -- it deliberately never touches
    // action. Every entry's action stays exactly what it always was
    // (create/reuse/dedup_skip): getSummary()'s created/reused/dedupSkipped
    // counts and the frontend's dedup_skip badge both read that field
    // directly and must keep reflecting what actually happened, not get
    // collapsed into a generic post-hoc "reuse" label. (A prior version of
    // this refresh did relabel action to 'reuse' for every resolved entry,
    // which silently destroyed the create/reuse/dedup_skip distinction for
    // every pre-existing reuse/dedup_skip match too -- fixed.)
    //
    // Deliberately ONLY done here, on the final success path -- never in
    // the catch block's revert-to-'diff_ready' path above. confirm()
    // refuses to run again once status is 'succeeded' (guarded at the top
    // of this method), so this refresh here is permanent and safe. Doing
    // the same refresh on a partial failure would be actively wrong: a
    // resumed retry's own toLink filter (above) treats action === 'reuse'
    // as "already linked from an earlier, unrelated job -- skip
    // re-linking", which is false for an item this SAME job just created
    // but hadn't linked yet when it failed.
    const updatedDiff = diff.map((entry) => {
      const realAdoId = adoIdByLocalId.get(entry.localId);
      if (realAdoId === undefined) return entry;
      return { ...entry, existingAdoId: realAdoId };
    });
    // Task 2c: confirm() has, until now, only ever READ job.warnings (set by
    // ingestion's /level integrity checks, SURVEY-only) -- this is a new
    // write path, deliberately reusing WarningRecord.kind's `string` (not a
    // closed union) typing: that field is typed loosely precisely so a
    // non-ingestion producer like this one can introduce a new kind without
    // a lockstep ingestion/orchestrator/frontend release (see its own doc
    // comment in dry-run.service.ts). Only appended when this run actually
    // recorded a failure -- a clean run's warnings are left byte-for-byte
    // as they were.
    const existingWarnings = (job.warnings as (WarningRecord | string)[] | null) ?? [];
    let updatedWarnings: (WarningRecord | string)[] =
      traceLinkFailures.length > 0
        ? [
            ...existingWarnings,
            {
              kind: 'trace_link_write_failed',
              severity: 'pipeline_issue',
              // Distinct sourceLocalIds, not one entry per failed link --
              // CollapsibleWarnings.tsx reads nodeIds directly to build
              // jump-to-node links, and a jump target is per-node, not
              // per-link.
              nodeIds: Array.from(new Set(traceLinkFailures.map((f) => f.sourceLocalId))),
              detail: {},
              raw: `${traceLinkFailures.length} trace link${traceLinkFailures.length === 1 ? '' : 's'} failed to write to Azure DevOps and can be retried from the node detail panel.`,
            } satisfies WarningRecord,
          ]
        : existingWarnings;
    // Same reasoning as trace_link_write_failed above -- an ADO-org-specific
    // fact (this org's real RequirementType picklist doesn't include a
    // value for one of these tags) that only the orchestrator, not
    // ingestion, can know. Deliberately NOT one entry per Requirement --
    // one combined warning per confirm() run, matching this codebase's
    // established dedup convention (see DROPPED_BLOCKS/ZERO_NODES on the
    // ingestion side, and trace_link_write_failed immediately above).
    if (unmappableClassificationLocalIds.length > 0) {
      updatedWarnings = [
        ...updatedWarnings,
        {
          kind: 'classification_not_representable',
          severity: 'needs_review',
          nodeIds: Array.from(new Set(unmappableClassificationLocalIds)),
          detail: {},
          raw: `${unmappableClassificationLocalIds.length} Requirement(s) had a classification with no matching value in this project's Requirement Type field -- left at its default; review and set it manually if needed.`,
        } satisfies WarningRecord,
      ];
    }
    if (unmappableDisciplineLocalIds.length > 0) {
      updatedWarnings = [
        ...updatedWarnings,
        {
          kind: 'discipline_not_representable',
          severity: 'needs_review',
          nodeIds: Array.from(new Set(unmappableDisciplineLocalIds)),
          detail: {},
          raw: `${unmappableDisciplineLocalIds.length} Requirement(s) had a Discipline value with no matching field or allowed value in this project -- left unset in Azure DevOps.`,
        } satisfies WarningRecord,
      ];
    }
    // NEW-06 correction: this project exposes no Customer ID field candidate
    // at all for the Requirement type, so the extracted value was left off
    // every affected item entirely (see the create loop above) -- flagged
    // here, once per confirm() run, same dedup convention as
    // classification_not_representable immediately above.
    if (customerIdFieldMissingLocalIds.length > 0) {
      updatedWarnings = [
        ...updatedWarnings,
        {
          kind: 'customer_id_field_not_configured',
          severity: 'needs_review',
          nodeIds: Array.from(new Set(customerIdFieldMissingLocalIds)),
          detail: {},
          raw: `${customerIdFieldMissingLocalIds.length} Requirement(s) had a Customer ID value that could not be written -- this project exposes no matching Customer ID field for the Requirement type. The value is preserved in req2ado's own review UI; configure CUSTOMER_ID_FIELD_CANDIDATES or add a matching field in Azure DevOps if this should be written there.`,
        } satisfies WarningRecord,
      ];
    }
    if (impactNotWrittenLocalIds.length > 0) {
      updatedWarnings = [
        ...updatedWarnings,
        {
          kind: 'business_impact_field_missing',
          severity: 'needs_review',
          nodeIds: Array.from(new Set(impactNotWrittenLocalIds)),
          detail: impactChoice ? { field: impactChoice.referenceName } : {},
          raw: `${impactNotWrittenLocalIds.length} Requirement(s) had an accepted business impact that could not be written -- ${impactChoice ? `the ${impactChoice.name} field is no longer on this project's Requirement type` : 'this job has no field for it'}. The text is kept in req2ado's review.`,
        } satisfies WarningRecord,
      ];
    }
    await this.prisma.job.update({
      where: { id },
      data: {
        status: 'succeeded',
        confirmedAt: new Date(),
        completedAt: new Date(),
        dryRunDiff: updatedDiff,
        // `as any`: same cast pipeline.worker.ts's own warnings write uses --
        // updatedWarnings is plain JSON-serializable data, but Prisma's
        // generated InputJsonValue union doesn't structurally resolve
        // against a concrete array-of-interface type.
        ...(updatedWarnings !== existingWarnings ? { warnings: updatedWarnings as any } : {}),
      },
    });
    await this.prisma.auditEntry.create({
      data: { jobId: id, message: confirmedMessage(createdCount) },
    });
    await this.recordWritten(job, 'written', updatedDiff as unknown as { localId: string; action: string; existingAdoId?: number | null }[]);
    if (linkedInsteadCount > 0) {
      await this.prisma.auditEntry.create({
        data: {
          jobId: id,
          message: linkedInsteadMessage(linkedInsteadCount),
        },
      });
    }
    for (const note of startStateNotes) {
      await this.prisma.auditEntry.create({ data: { jobId: id, message: note } });
    }
    // The write is done: say so, so a page that is still showing 'writing' (it did not start the write, or its confirm request was cut by a
    // proxy timeout) moves on without a reload.
    await this.publishStageQuietly(id, 'succeeded');
    return {
      status: 'succeeded',
      createdCount,
      ...(linkedInsteadCount > 0 ? { linkedInsteadCount } : {}),
      ...(startStateNotes.length > 0 ? { startStateNotes } : {}),
    };
  }
}
