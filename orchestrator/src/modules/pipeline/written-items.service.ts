// What can be done about items already in Azure DevOps: check the created tree, retry a figure attachment or a traceability link, rebuild the duplicate index.
import { BadGatewayException, BadRequestException, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import type { McpClient } from './mcp.client';
import { AdoFieldResolver, resolveStatedValue } from './ado-fields';
import type { IngestionHttpClient } from './ingestion-http.client';
import { type DryRunDiffEntry, type WarningRecord, parentPathsOf } from '../writeback/dry-run.service';
import { canonicalizeForCompare, composeAdoDescriptionHtml, normalizeAdoStoredHtml } from './description-html';
import { buildFigureAttachmentFilename, sanitizeFigureError } from './figure-attach';
import { buildDedupUpsertItem, type DedupUpsertItem } from './dedup-upsert';

const DEDUP_REINDEX_CHUNK_SIZE = 200;

export class WrittenItemsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly mcpClient: McpClient,
    private readonly ingestionClient: IngestionHttpClient,
    private readonly adoFields: AdoFieldResolver,
  ) {}

  // Rebuilds the duplicate index for ONE job from its own records (mappings + diff), with no ADO call: a manual repair for a confirm() whose
  // best-effort index upsert failed or only partly worked. The ingestion upsert is idempotent by item id, so re-sending items that are already
  // indexed is harmless.
  async reindexDedup(id: string): Promise<{ indexed: number }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[] | null) ?? [];
    const entryByLocalId = new Map(diff.map((e) => [e.localId, e] as const));
    const reindexPaths = parentPathsOf(diff);
    const mappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
    const items: DedupUpsertItem[] = [];
    for (const mapping of mappings) {
      const entry = entryByLocalId.get(mapping.localId);
      if (entry) items.push(buildDedupUpsertItem(mapping.adoWorkItemId, entry, job.areaPath, reindexPaths.get(entry.localId)));
    }
    if (items.length === 0) return { indexed: 0 };
    try {
      for (let i = 0; i < items.length; i += DEDUP_REINDEX_CHUNK_SIZE) {
        await this.ingestionClient.upsertDedupEntriesBatch(items.slice(i, i + DEDUP_REINDEX_CHUNK_SIZE), job.userId ?? undefined);
      }
    } catch (error) {
      const reason = sanitizeFigureError((error as Error).message ?? '');
      // Best-effort audit: a failing audit write must not replace the bad gateway the caller needs to see.
      try {
        await this.prisma.auditEntry.create({ data: { jobId: id, message: `Duplicate index rebuild failed: ${reason}` } });
      } catch (auditError) {
        // eslint-disable-next-line no-console -- no structured logger in this service
        console.error(`reindexDedup: failure audit write failed for job ${id}:`, auditError);
      }
      throw new BadGatewayException(`Duplicate index rebuild failed: ${reason}`);
    }
    // Best-effort audit: the rebuild already succeeded, so a failing audit write must not turn it into a 500.
    try {
      await this.prisma.auditEntry.create({ data: { jobId: id, message: `Duplicate index rebuilt for ${items.length} item(s)` } });
    } catch (auditError) {
      // eslint-disable-next-line no-console -- no structured logger in this service
      console.error(`reindexDedup: success audit write failed for job ${id}:`, auditError);
    }
    return { indexed: items.length };
  }

  // Post-write validation: reads back every work item this job actually
  // created (via CreatedItemMapping, the same P4b resume state confirm()
  // itself writes) and compares its real ADO fields/parent link against
  // what the dry-run diff expected. Closes a real gap: confirm() previously
  // wrote and moved on with zero verification that ADO's stored state
  // matches what was sent -- a silently-dropped/altered field (e.g. an ADO
  // field-length truncation, a picklist coercion) would never surface.
  // Read-only -- makes no ADO writes itself, only GETs via
  // getWorkItemsBatch.
  async validateCreatedTree(
    id: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{
    valid: boolean;
    checkedCount: number;
    mismatches: { localId: string; adoWorkItemId: number; field: string; expected: string; actual: string }[];
  } | null> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) return null;

    const mappings = await this.prisma.createdItemMapping.findMany({ where: { jobId: id } });
    if (mappings.length === 0) {
      return { valid: true, checkedCount: 0, mismatches: [] };
    }

    const adoIdByLocalId = new Map(mappings.map((m) => [m.localId, m.adoWorkItemId]));
    const diff =
      (job.dryRunDiff as
        | {
            localId: string;
            parentLocalId: string | null;
            type?: string;
            title: string;
            description: string;
            action: 'create' | 'reuse' | 'dedup_skip';
            existingAdoId: number | null;
            requirementType?: string | null;
            discipline?: string | null;
            duplicateOverride?: { linkTree: boolean };
          }[]
        | null) ?? [];
    const diffByLocalId = new Map(diff.map((entry) => [entry.localId, entry]));

    const batchIds = Array.from(
      new Set([
        ...mappings.map((m) => m.adoWorkItemId),
        ...(job.parentWorkItemId != null ? [job.parentWorkItemId] : []),
      ]),
    );
    const items = await this.mcpClient.getWorkItemsBatch(batchIds, credential);
    const itemById = new Map(items.map((item) => [item.id, item]));

    let resolvedReqTypeField: { referenceName: string; allowedValues: string[] } | null = null;
    let resolvedDisciplineField: { referenceName: string; allowedValues: string[] } | null = null;
    const needsFieldCheck =
      Boolean(job.adoProject) &&
      mappings.some((m) => {
        const entry = diffByLocalId.get(m.localId);
        return entry?.type === 'Requirement' && (Boolean(entry.requirementType) || Boolean(entry.discipline));
      });
    if (needsFieldCheck && job.adoProject) {
      try {
        const categories = await this.mcpClient.discoverWorkItemTypeCategories(job.adoProject, credential);
        const reqTypeName = categories.Requirement ?? 'Requirement';
        const fieldsByType = new Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>();
        if (mappings.some((m) => Boolean(diffByLocalId.get(m.localId)?.requirementType))) {
          resolvedReqTypeField = await this.adoFields.requirementTypeField(fieldsByType, reqTypeName, job.adoProject, credential);
        }
        if (mappings.some((m) => Boolean(diffByLocalId.get(m.localId)?.discipline))) {
          resolvedDisciplineField = await this.adoFields.disciplineField(fieldsByType, reqTypeName, job.adoProject, credential);
        }
      } catch {
        // Best-effort metadata read during tree validation: never masks title/description/parent checks.
      }
    }

    const mismatches: { localId: string; adoWorkItemId: number; field: string; expected: string; actual: string }[] = [];
    if (job.parentWorkItemId != null && !itemById.has(job.parentWorkItemId)) {
      const rootMapping = mappings.find((m) => {
        const entry = diffByLocalId.get(m.localId);
        return entry?.parentLocalId === null && entry.duplicateOverride?.linkTree !== false;
      });
      if (rootMapping) {
        mismatches.push({
          localId: rootMapping.localId,
          adoWorkItemId: job.parentWorkItemId,
          field: 'parentWorkItemId',
          expected: `parent work item #${job.parentWorkItemId} exists in ADO`,
          actual: 'not found',
        });
      }
    }
    for (const mapping of mappings) {
      const entry = diffByLocalId.get(mapping.localId);
      const item = itemById.get(mapping.adoWorkItemId);
      if (!entry) continue; // dryRunDiff no longer has this node -- nothing to compare against
      if (!item) {
        mismatches.push({
          localId: mapping.localId, adoWorkItemId: mapping.adoWorkItemId,
          field: 'existence', expected: 'work item exists in ADO', actual: 'not found',
        });
        continue;
      }
      if (item.fields['System.Title'] !== entry.title) {
        mismatches.push({
          localId: mapping.localId, adoWorkItemId: mapping.adoWorkItemId,
          field: 'System.Title', expected: entry.title, actual: item.fields['System.Title'] ?? '',
        });
      }
      const expectedDescriptionHtml = composeAdoDescriptionHtml(entry);
      const actualDescriptionHtml = normalizeAdoStoredHtml(item.fields['System.Description'] ?? '');
      if (canonicalizeForCompare(actualDescriptionHtml) !== canonicalizeForCompare(expectedDescriptionHtml)) {
        mismatches.push({
          localId: mapping.localId, adoWorkItemId: mapping.adoWorkItemId,
          field: 'System.Description', expected: expectedDescriptionHtml, actual: item.fields['System.Description'] ?? '',
        });
      }
      const parentEntry = entry.parentLocalId !== null ? diffByLocalId.get(entry.parentLocalId) : undefined;
      // selectEntriesToLink omits parent links for standalone duplicate overrides (`linkTree: false`) and their direct children.
      const standaloneLinkOmitted =
        entry.duplicateOverride?.linkTree === false || parentEntry?.duplicateOverride?.linkTree === false;
      const expectedParentAdoId =
        standaloneLinkOmitted
          ? null
          : entry.parentLocalId === null
            ? (job.parentWorkItemId ?? null)
            : parentEntry && (parentEntry.action === 'reuse' || parentEntry.action === 'dedup_skip') && parentEntry.existingAdoId !== null
              ? parentEntry.existingAdoId
              : (adoIdByLocalId.get(entry.parentLocalId) ?? null);
      if (expectedParentAdoId !== item.parentId) {
        mismatches.push({
          localId: mapping.localId, adoWorkItemId: mapping.adoWorkItemId,
          field: 'parentId', expected: String(expectedParentAdoId), actual: String(item.parentId),
        });
      }
      if (entry.type === 'Requirement' && entry.requirementType && resolvedReqTypeField) {
        const expectedReqType = resolveStatedValue(entry.requirementType, resolvedReqTypeField.allowedValues);
        if (expectedReqType !== null && item.fields[resolvedReqTypeField.referenceName] !== expectedReqType) {
          mismatches.push({
            localId: mapping.localId,
            adoWorkItemId: mapping.adoWorkItemId,
            field: resolvedReqTypeField.referenceName,
            expected: expectedReqType,
            actual: item.fields[resolvedReqTypeField.referenceName] ?? '',
          });
        }
      }
      if (entry.type === 'Requirement' && entry.discipline && resolvedDisciplineField) {
        const expectedDiscipline = resolveStatedValue(entry.discipline, resolvedDisciplineField.allowedValues);
        if (expectedDiscipline !== null && item.fields[resolvedDisciplineField.referenceName] !== expectedDiscipline) {
          mismatches.push({
            localId: mapping.localId,
            adoWorkItemId: mapping.adoWorkItemId,
            field: resolvedDisciplineField.referenceName,
            expected: expectedDiscipline,
            actual: item.fields[resolvedDisciplineField.referenceName] ?? '',
          });
        }
      }
    }

    return { valid: mismatches.length === 0, checkedCount: mappings.length, mismatches };
  }

  // Manual counterpart to confirm()'s automatic figure-attachment phase --
  // needed for two real gaps that phase alone can't cover: (1) it only ever
  // runs ONCE, at confirm() time, guarded on job.status === 'diff_ready' --
  // a job that's already 'succeeded' (including every job confirmed before
  // the DryRunDiffEntry.figureIds carry-through bug was fixed -- see that
  // field's own doc comment in dry-run.service.ts) can never re-enter
  // confirm() to pick up a figure it missed. (2) even going forward, a
  // single figure's attachment there is best-effort/silently-swallowed by
  // design (one bad upload must not revert an otherwise-successful
  // confirm), so there was previously no way to retry one specific
  // failure. Reuses the SAME mcpClient.uploadAttachment call and
  // delete-on-success bookkeeping confirm() already uses -- not a second
  // implementation of ADO attachment.
  //
  // Resolves the entry's real ADO id from whichever of the two sources
  // confirm()'s own adoIdByLocalId map draws from: existingAdoId directly
  // for a reuse/dedup_skip entry (known at diff time, before this job is
  // even confirmed), or CreatedItemMapping for a 'create' entry (only
  // resolvable once this job's confirm() has actually run).
  async attachFigureToAdo(
    jobId: string,
    localId: string,
    figureId: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ attached: true; adoId: number }> {
    const job = await this.prisma.job.findUnique({ where: { id: jobId } });
    if (!job) throw new NotFoundException(`Job ${jobId} not found`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const entry = diff.find((e) => e.localId === localId);
    if (!entry) throw new NotFoundException(`Diff entry ${localId} not found in job ${jobId}`);
    // Only a figure the entry actually cites may be attached to its work item.
    if (!(entry.figureIds ?? []).includes(figureId) && !(entry.uncaptionedFigureIds ?? []).includes(figureId)) {
      throw new BadRequestException('figure not on this entry');
    }

    let adoId: number | null = null;
    if ((entry.action === 'reuse' || entry.action === 'dedup_skip') && entry.existingAdoId !== null) {
      adoId = entry.existingAdoId;
    } else {
      const mapping = await this.prisma.createdItemMapping.findUnique({
        where: { jobId_localId: { jobId, localId } },
      });
      adoId = mapping?.adoWorkItemId ?? null;
    }
    if (adoId === null) {
      throw new BadRequestException(`Entry ${localId} has no resolved ADO work item id yet`);
    }

    const figureFile = await this.prisma.jobFigureFile.findUnique({ where: { jobId_figureId: { jobId, figureId } } });
    if (!figureFile) {
      throw new NotFoundException(`Figure ${figureId} not found for job ${jobId}`);
    }
    // Write path -- hard-fail rather than falling back, same reasoning as
    // confirm()'s own adoProject check. Deliberately checked here, after
    // every more-specific 404/400 above: a caller asking about a
    // nonexistent entry/figure should see THAT error, not a generic
    // can't-write-at-all error that has nothing to do with what they asked.
    if (!job.adoProject) {
      throw new Error(`Job ${jobId} has no adoProject set -- cannot write to ADO without a resolved target project`);
    }

    // Task 6: figure's own name (Task 5), looked up from the SAME
    // figureDescriptions array getJob exposes to the frontend -- job was
    // already loaded above, no second query needed.
    const figureDescriptions =
      (job.figureDescriptions as { figureId: string; name: string | null }[] | null) ?? [];
    const figureName = figureDescriptions.find((d) => d.figureId === figureId)?.name ?? null;

    await this.mcpClient.uploadAttachment(
      adoId,
      buildFigureAttachmentFilename(figureId, figureName, figureFile.mimeType),
      Buffer.from(figureFile.bytes).toString('base64'),
      figureFile.mimeType,
      job.adoProject,
      credential,
    );
    // Same delete-on-success bookkeeping as confirm()'s own attach phase --
    // a re-triggered manual attach after a prior success 404s via
    // getFigureFile/this same lookup instead of re-uploading a duplicate
    // attachment, and the row doesn't linger forever once its bytes have a
    // permanent home in ADO.
    await this.prisma.jobFigureFile.delete({ where: { id: figureFile.id } });
    return { attached: true, adoId };
  }

  // Manual retry counterpart to confirm()'s best-effort trace-link write
  // phase -- mirrors attachFigureToAdo above for exactly the same two gaps:
  // an already-'succeeded' job can never re-enter confirm() to retry a link
  // that failed, and a single failure there is silently swallowed by design
  // (Task 2b/2c). The JobTraceLinkFailure row stores the resolved ADO ids
  // denormalized, so no re-resolution against dryRunDiff/CreatedItemMapping
  // is needed here the way attachFigureToAdo needs it for adoId. A failure
  // here throws (this is an explicit user action, not a best-effort
  // background phase) rather than being swallowed and re-recorded.
  async retryTraceLinkWrite(
    jobId: string,
    failureId: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ written: true; sourceAdoId: number; targetAdoId: number }> {
    const failure = await this.prisma.jobTraceLinkFailure.findUnique({ where: { id: failureId } });
    if (!failure || failure.jobId !== jobId) {
      throw new NotFoundException(`Trace-link failure ${failureId} not found for job ${jobId}`);
    }

    await this.mcpClient.linkWorkItems(failure.sourceAdoId, failure.targetAdoId, failure.referenceName, credential);
    await this.prisma.jobTraceLinkFailure.delete({ where: { id: failure.id } });

    // Recompute the trace_link_write_failed warning: drop it if this was the
    // last outstanding failure, otherwise shrink its nodeIds/raw text to the
    // remaining set. Without this, a fully-recovered job would show a
    // permanently stale "N trace links failed" warning forever after every
    // one of them was successfully retried.
    const remaining = await this.prisma.jobTraceLinkFailure.findMany({ where: { jobId } });
    const job = await this.prisma.job.findUnique({ where: { id: jobId } });
    if (job) {
      const existingWarnings = (job.warnings as (WarningRecord | string)[] | null) ?? [];
      const withoutTraceLinkWarning = existingWarnings.filter(
        (w) => typeof w === 'string' || w.kind !== 'trace_link_write_failed',
      );
      const updatedWarnings: (WarningRecord | string)[] =
        remaining.length > 0
          ? [
              ...withoutTraceLinkWarning,
              {
                kind: 'trace_link_write_failed',
                severity: 'pipeline_issue',
                nodeIds: Array.from(new Set(remaining.map((f) => f.sourceLocalId))),
                detail: {},
                raw: `${remaining.length} trace link${remaining.length === 1 ? '' : 's'} failed to write to Azure DevOps and can be retried from the node detail panel.`,
              } satisfies WarningRecord,
            ]
          : withoutTraceLinkWarning;
      await this.prisma.job.update({ where: { id: jobId }, data: { warnings: updatedWarnings as any } });
    }

    return { written: true, sourceAdoId: failure.sourceAdoId, targetAdoId: failure.targetAdoId };
  }
}
