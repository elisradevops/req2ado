import { BadRequestException, ConflictException, Injectable, NotFoundException, PayloadTooLargeException, ServiceUnavailableException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma, type Job, type PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { lastWriteFrom, WRITE_OUTCOME_MESSAGE_FILTERS, type LastWrite } from './write-outcome';
import type { DocumentOverview } from './document-overview.service';
import type { FileContext } from '@req2ado/shared-ts';
import { closeWhenReady, logQueueErrors } from '../../common/queue-errors';
import type { McpClient } from './mcp.client';
import { ReviewStore } from './review-store';
import { JobWriteService } from './job-write.service';
import { WrittenItemsService } from './written-items.service';
import { ReviewEditsService } from './review-edits.service';
import { ItemChecksService } from './item-checks.service';
import { AdoFieldResolver } from './ado-fields';
import { type IngestionHttpClient } from './ingestion-http.client';
import type { IdempotencyService } from '../writeback/idempotency.service';
import type { DryRunDiffEntry, WarningRecord } from '../writeback/dry-run.service';
import { filterExcludedDiffEntries, summarizeDiffEntries } from './diff-summary';
import { reviewProgressOf, type ReviewProgress } from './review-progress';
import { closingEvents } from './review-log';
import { DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES } from '../../config/customer-id-fields';
import {
  DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES,
} from '../../config/requirement-type-fields';
import { DEFAULT_DISCIPLINE_FIELD_CANDIDATES } from '../../config/discipline-fields';
import { DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES } from '../../config/se-coverage-ref-fields';
import type { JobEventsPublisher } from './job-events.publisher';
import { buildFigureAttachmentFilename } from './figure-attach';
import { storedBusinessImpactField, type TargetProfile } from './target-profile';
import type { SubmitJobInput, JobSummary, ExistingItem, WriteRunner, JobDetail } from './job.types';
import { decorateStoredDiff } from './diff-read';
export type { SubmitJobInput, JobSummary, ExistingItem, WriteResult, WriteRunner, WriteRequest, JobDetail } from './job.types';
export { decorateDiffForRead, decorateStoredDiff } from './diff-read';

export { buildFigureAttachmentFilename };


// What the worker needs to run a job: rebuilt from the Job row and its stored file, so a job saved but never queued (or retried) can be
// queued again with exactly what Start gave it. The structure reading is the one exception: it is never stored (D1), so a re-queued SSE
// job reads the structure itself (plan S3).
export function queuePayloadOf(
  job: Pick<Job, 'id' | 'areaPath' | 'adoProject' | 'parentWorkItemId' | 'userId' | 'dedupScope' | 'mode' | 'originalFilename' | 'requestedModel' | 'documentOverview' | 'fileRulebook' | 'fileRulebookHash' | 'attempt'> & { fileNotes?: Job['fileNotes']; targetProfile?: Job['targetProfile'] },
  file: Buffer,
  structureReading?: Record<string, unknown> | null,
): Record<string, unknown> {
  const overview = job.documentOverview as DocumentOverview | null;
  return {
    id: job.id,
    attempt: job.attempt,
    areaPath: job.areaPath,
    adoProject: job.adoProject ?? null,
    parentWorkItemId: job.parentWorkItemId ?? null,
    userId: job.userId,
    dedupScope: job.dedupScope === 'project' ? 'project' : 'area_path',
    mode: job.mode,
    fileBufferBase64: file.toString('base64'),
    filename: job.originalFilename,
    ...(job.requestedModel ? { model: job.requestedModel } : {}),
    ...(job.mode === 'survey' && job.fileNotes ? { fileNotes: job.fileNotes } : {}),
    ...(job.mode === 'survey' && overview?.structureHint ? { structureHint: overview.structureHint } : {}),
    ...(job.fileRulebook ? { fileRulebook: job.fileRulebook, fileRulebookHash: job.fileRulebookHash ?? null } : {}),
    ...(structureReading ? { structureReading } : {}),
    // The framing of the field Start chose for the business impact (target-profile.ts): SURVEY only; absent, the job drafts none.
    ...(job.mode === 'survey' && storedBusinessImpactField(job.targetProfile) ? { impactFraming: storedBusinessImpactField(job.targetProfile)!.framing } : {}),
  };
}

/** The business-impact field a job's stored profile names, as the job read shows it; null when the job drafts none. */
function impactFieldOf(targetProfile: unknown): { referenceName: string; name: string } | null {
  const chosen = storedBusinessImpactField(targetProfile);
  return chosen ? { referenceName: chosen.referenceName, name: chosen.name } : null;
}







@Injectable()
export class JobsService implements OnModuleInit, OnModuleDestroy {
  private readonly queue: Queue;

  private readonly adoFields: AdoFieldResolver;
  private readonly review: ReviewStore;
  private readonly jobWrite: JobWriteService;
  private readonly writtenItems: WrittenItemsService;
  private readonly reviewEdits: ReviewEditsService;
  private readonly itemChecks: ItemChecksService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly mcpClient: McpClient,
    idempotencyService: IdempotencyService,
    private readonly ingestionClient: IngestionHttpClient,
    redisUrl: string,
    writeConcurrency: number = 8,
    customerIdFieldCandidates: string[] = DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES,
    // Same cap as upload validation (JobsController's MAX_UPLOAD_SIZE_BYTES)
    // -- reused rather than inventing a second config knob. Gates retention
    // for resubmit, not acceptance: an upload larger than this still
    // processes normally, it just isn't retained (no JobSourceFile row).
    private readonly maxStoredSourceBytes: number = 25 * 1024 * 1024,
    // Optional and trailing (not required alongside prisma/ingestionClient
    // above) so every existing test call site constructing JobsService
    // directly with a short positional arg list keeps working unchanged --
    // onModuleInit() below tolerates its absence (skips the SSE publish
    // step, still updates Job.status/AuditEntry) since a unit test
    // exercising unrelated methods has no reason to also wire up Redis.
    private readonly jobEventsPublisher?: JobEventsPublisher,
    // Trailing, after jobEventsPublisher (not alongside customerIdFieldCandidates
    // above) so every existing test call site constructing JobsService with a
    // shorter positional arg list keeps working unchanged -- same reasoning as
    // jobEventsPublisher's own placement.
    requirementTypeFieldCandidates: string[] = DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as requirementTypeFieldCandidates
    // above. Empty by default (see se-coverage-ref-fields.ts's own doc
    // comment) -- so resolveSeCoverageRefField finds no candidate on any
    // org until this is explicitly configured, and seCoverageRef simply
    // never reaches ADO until then.
    seCoverageRefFieldCandidates: string[] = DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as above. Absent: delete() leaves the cached results to expire on their own.
    private readonly cachedResults?: { forget(jobId: string): Promise<void> },
    // Trailing, same placement reasoning as requirementTypeFieldCandidates above.
    disciplineFieldCandidates: string[] = DEFAULT_DISCIPLINE_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as above. Absent: confirm() runs the Write in this process (unit tests).
    private readonly writeRunner?: WriteRunner,
  ) {
    this.review = new ReviewStore(prisma);
    this.adoFields = new AdoFieldResolver(mcpClient, customerIdFieldCandidates, seCoverageRefFieldCandidates, requirementTypeFieldCandidates, disciplineFieldCandidates);
    this.itemChecks = new ItemChecksService(prisma, ingestionClient, this.review);
    this.reviewEdits = new ReviewEditsService(prisma, mcpClient, this.adoFields, this.review);
    this.writtenItems = new WrittenItemsService(prisma, mcpClient, ingestionClient, this.adoFields);
    this.jobWrite = new JobWriteService(prisma, mcpClient, idempotencyService, ingestionClient, writeConcurrency, this.adoFields, this.review, jobEventsPublisher, writeRunner);
    this.queue = logQueueErrors(new Queue('req2ado-pipeline', { connection: { url: redisUrl } as any }), 'req2ado-pipeline');
  }

  /**
   * Reconciles Job rows against BullMQ's actual queue state on orchestrator
   * boot. Job.status (Postgres) and the BullMQ queue (Redis) are two
   * separate stores with no automatic reconciliation between them --
   * confirmed live: a Redis restart (e.g. `docker-compose up --build`
   * recreating the redis container with no persistent volume) wipes every
   * in-flight BullMQ job while Postgres's Job rows survive untouched, so a
   * job whose worker no longer exists keeps reading 'pending'/'running'/
   * 'writing' forever -- indistinguishable from a real in-progress job
   * until someone notices it never moves. 'writing' (mid ADO write-back) is
   * included deliberately: same reasoning as cancel()'s own restriction
   * would normally exclude it, but a 'writing' job with NO queue entry at
   * all can't possibly still be writing -- that combination only happens
   * when the worker that owned it is already gone, not mid-write.
   *
   * Runs once at startup, not on a timer: this fixes the "stuck forever"
   * failure mode (a crash/restart that already happened before this
   * process started), not a live race against a currently-healthy worker.
   *
   * Fails soft: this is a startup enhancement, not a hard dependency for
   * the app to come up -- a transient DB/Redis hiccup at the exact moment
   * of boot must not crash the whole orchestrator process (confirmed real:
   * this broke several e2e suites that bootstrap the full AppModule
   * against no live Postgres/Redis at all before this fix added the
   * try/catch). Same "enhancement, never fails the caller" convention as
   * app.kb.retrieval.retrieve_context on the ingestion side.
   */
  async onModuleInit(): Promise<void> {
    try {
      const orphanCandidates = await this.prisma.job.findMany({
        where: { status: { in: ['pending', 'running', 'writing'] } },
        // Only id/status are ever read below (bullJob lookup by id, the
        // audit message text) -- selecting every column pulled the full
        // dryRunDiff JSON (can be multi-MB) across the wire for every
        // candidate row on every process startup for no reason.
        select: { id: true, status: true },
      });
      for (const job of orphanCandidates) {
        const bullJob = await this.queue.getJob(job.id);
        if (bullJob) continue; // still tracked by a real queue entry, not orphaned
        // Durable Start (plan S1): a job that never ran, or whose run was lost with the queue, is the reconciler's to queue again (from its
        // row and stored file), never failed for it. A running one restarts as a new attempt: its partial work is not kept.
        if (job.status === 'pending' || job.status === 'running') {
          const requeued = await this.prisma.job.updateMany({
            where: { id: job.id, status: job.status },
            data: job.status === 'running' ? { status: 'pending', enqueuedAt: null, attempt: { increment: 1 } } : { enqueuedAt: null },
          });
          if (requeued.count === 1) {
            await this.prisma.auditEntry.create({
              data: { jobId: job.id, message: job.status === 'running' ? 'Restarting after an interruption: the run was lost with the queue' : 'Not in the queue after a restart: the reconciler queues it' },
            });
          }
          continue;
        }
        if (job.status === 'writing') {
          // A Write lives in its own queue (BE-016), invisible to the pipeline-queue lookup above: one still queued or running there belongs to
          // the write worker and is left alone. If the queue cannot be read, the job is left alone too: cutting a live write would let a retry
          // run beside it (duplicates), and the write worker's own start-up recovers a write that is really gone.
          if (this.writeRunner?.isWriteQueued) {
            try {
              if (await this.writeRunner.isWriteQueued(job.id)) continue;
            } catch (error) {
              // eslint-disable-next-line no-console -- no structured logger in this module yet
              console.error(`JobsService.onModuleInit: could not read the write queue for job ${job.id}; leaving it as it is:`, error);
              continue;
            }
          }
          // A write interrupted by a restart can be retried: CreatedItemMapping is written just after each create/link, so confirm() skips
          // those; only the creates in flight at the time of the crash can be duplicated (same recovery as confirm()'s own failure path).
          // confirm() runs in-process and leaves no queue entry, so this recovery assumes a single orchestrator replica (the Helm chart
          // deliberately runs replicas: 1 with the Recreate strategy; see deploy/helm/req2ado/values.yaml).
          const reverted = await this.prisma.job.updateMany({
            where: { id: job.id, status: 'writing' },
            data: { status: 'diff_ready' },
          });
          if (reverted.count !== 1) continue; // the job already moved on
          await this.prisma.auditEntry.create({
            data: {
              jobId: job.id,
              message:
                'Write interrupted by a restart; retry skips the items already written (an item that was being created at that moment may need a check in Azure DevOps)',
            },
          });
          await this.jobEventsPublisher?.publish(job.id, 'diff_ready');
          continue;
        }
        await this.prisma.job.update({ where: { id: job.id }, data: { status: 'failed' } });
        await this.prisma.auditEntry.create({
          data: {
            jobId: job.id,
            message: `Job marked failed on startup: no matching queue entry found for a '${job.status}' job (worker/queue restarted mid-run)`,
          },
        });
        await this.jobEventsPublisher?.publish(job.id, 'failed');
      }
    } catch (error) {
      // eslint-disable-next-line no-console -- no structured logger in this module yet
      console.error('JobsService.onModuleInit: orphaned-job reconciliation failed, continuing startup:', error);
    }
  }

  /**
   * Previously nothing ever closed this.queue's underlying ioredis
   * connection -- its open socket kept the Node event loop alive
   * indefinitely, so app.enableShutdownHooks() called app.close() on
   * SIGTERM but the process itself never actually exited (found live:
   * still 'running' 10+ seconds after SIGTERM against a real container).
   */
  async onModuleDestroy(): Promise<void> {
    await closeWhenReady(this.queue);
  }

  async submit(input: SubmitJobInput): Promise<{ jobId: string }> {
    // Durable Start (plan S1). The file is kept with the job, in the same write: a job whose file could not be kept is never created
    // (it could not be queued again, retried or recovered). The upload limit and this cap are the same value, so no accepted upload is
    // refused here in practice; the check keeps that true if they ever differ.
    if (input.fileBuffer.length > this.maxStoredSourceBytes) {
      throw new PayloadTooLargeException(`file exceeds the ${Math.round(this.maxStoredSourceBytes / 1024 / 1024)}MB limit for a kept upload`);
    }
    if (input.intakeKey && input.userId) {
      const existing = await this.findByIntakeKey(input.userId, input.intakeKey);
      if (existing) return { jobId: existing };
    }
    let job: Job;
    try {
      job = await this.prisma.job.create({
        data: {
          ...(input.jobId ? { id: input.jobId } : {}),
          mode: input.mode,
          status: 'pending',
          sourceHash: input.sourceHash,
          areaPath: input.areaPath,
          adoProject: input.adoProject ?? null,
          parentWorkItemId: input.parentWorkItemId ?? null,
          userId: input.userId,
          dedupScope: input.dedupScope ?? 'area_path',
          ...(input.fileNotes ? { fileNotes: input.fileNotes } : {}),
          // '' = the user chose "Default": no state is sent, so every created item starts in ITS OWN type's default state from the project's
          // process (a single hard-coded state is wrong for most processes, and the three types' workflows differ).
          state: input.state ?? '',
          iterationPath: input.iterationPath ?? null,
          originalFilename: input.filename,
          batchId: input.batchId ?? null,
          documentOverview: input.documentOverview
            ? (input.documentOverview as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          fileRulebook: input.fileRulebook ? (input.fileRulebook as Prisma.InputJsonValue) : Prisma.DbNull,
          fileRulebookHash: input.fileRulebookHash ?? null,
          intakeKey: input.intakeKey ?? null,
          // The engine submit decided (jobs.controller.ts), so the page draws the right steps while the job waits; the worker confirms it at start.
          readsStructure: input.readsStructure ?? null,
          targetProfile: input.targetProfile ? (input.targetProfile as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          requestedModel: input.model ?? null,
          // One write with the job (a nested create is one transaction): no job exists without its file.
          sourceFile: { create: { bytes: input.fileBuffer } },
        },
      });
    } catch (error) {
      // The same key sent twice at once: the other request made the job; this one returns it.
      if (input.intakeKey && input.userId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.findByIntakeKey(input.userId, input.intakeKey);
        if (existing) return { jobId: existing };
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError) {
        throw new ServiceUnavailableException({ code: 'file_not_kept', message: 'Could not keep the file, so no job was started. Upload it again.' });
      }
      throw error;
    }
    await this.prisma.auditEntry.create({
      data: { jobId: job.id, message: `Job submitted: ${input.filename}, areaPath=${input.areaPath}` },
    });
    // Queued only after the job and its file are saved. A failure here leaves a saved, unqueued job, which the watchdog's reconciler
    // queues within about a minute (enqueuedAt stays null): Start still succeeded, and the job is not lost.
    await this.enqueue(job, input.fileBuffer, input.structureReading ?? null).catch((error: unknown) => {
      // eslint-disable-next-line no-console -- operational visibility; the reconciler retries
      console.error(`Job ${job.id}: saved but not queued yet; the reconciler will queue it:`, error);
    });
    return { jobId: job.id };
  }

  /** The job a user already started with this intake key, if any. */
  async findByIntakeKey(userId: string, intakeKey: string): Promise<string | null> {
    const row = await this.prisma.job.findUnique({ where: { userId_intakeKey: { userId, intakeKey } }, select: { id: true } });
    return row?.id ?? null;
  }

  /**
   * Puts a saved job in the work queue (BullMQ job id = the job's id, so a second add of the same job is refused by BullMQ itself), then
   * marks it queued. Used by Start, the reconciler and Retry.
   */
  async enqueue(job: Job, file?: Buffer, structureReading?: Record<string, unknown> | null): Promise<void> {
    let bytes = file;
    if (!bytes) {
      const stored = await this.prisma.jobSourceFile.findUnique({ where: { jobId: job.id } });
      if (!stored) throw new NotFoundException({ code: 'source_not_kept', message: 'The original file is no longer kept: upload it again.' });
      bytes = Buffer.from(stored.bytes);
    }
    // BullMQ id = job id (cancel() looks it up directly). See the base64 note in pipeline.processor.ts: a Buffer does not survive JSON.
    await this.queue.add('ingest-and-level', queuePayloadOf(job, bytes, structureReading), { jobId: job.id });
    await this.prisma.job.updateMany({ where: { id: job.id, attempt: job.attempt }, data: { enqueuedAt: new Date() } });
  }

  /**
   * The reconciler (plan S1), run by the watchdog: a pending job saved more than `minAgeMs` ago and never marked queued is queued now
   * (idempotent: BullMQ refuses a second job with the same id, and a job already in the queue is only marked).
   * Returns the ids it queued.
   */
  async reconcileUnqueued(minAgeMs: number, giveUpAfterMs: number): Promise<string[]> {
    const cutoff = new Date(Date.now() - minAgeMs);
    const rows = await this.prisma.job.findMany({ where: { status: 'pending', enqueuedAt: null, createdAt: { lt: cutoff } } });
    const queued: string[] = [];
    for (const row of rows) {
      try {
        const existing = await this.queue.getJob(row.id);
        const existingState = existing ? await existing.getState() : null;
        if (existingState === 'active') continue; // a superseded run is still stopping: the next sweep queues the new attempt
        if (existing && existingState !== 'completed' && existingState !== 'failed') {
          await this.prisma.job.updateMany({ where: { id: row.id, enqueuedAt: null }, data: { enqueuedAt: new Date() } });
        } else {
          // A finished queue entry of an earlier attempt holds the job's id: it is removed so the new attempt can be queued under it.
          if (existing) await existing.remove();
          await this.enqueue(row);
          await this.prisma.auditEntry.create({ data: { jobId: row.id, message: 'Queued by the reconciler (Start had saved the job but not queued it)' } });
        }
        queued.push(row.id);
      } catch (error) {
        if (Date.now() - row.createdAt.getTime() > giveUpAfterMs || (error instanceof NotFoundException)) {
          await this.prisma.job.updateMany({
            where: { id: row.id, status: 'pending', enqueuedAt: null },
            data: { status: 'failed', failedStage: 'start', failureClass: 'start_failed', failureMessage: 'Could not start the job. Retry, or upload the file again.' },
          });
        }
        // eslint-disable-next-line no-console -- operational visibility; the next sweep retries
        console.error(`Reconciler: job ${row.id} could not be queued:`, error);
      }
    }
    return queued;
  }

  /**
   * Retry (plan S3/S4): runs a failed or stopped job again as a new attempt of the SAME job, from its stored file. Events of the older
   * attempt are ignored from here on. The structure reading is read again (it is not kept, D1); the file study is reused when the
   * stored rulebook matches.
   */
  async retry(id: string, model?: string): Promise<{ jobId: string; attempt: number }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      throw new ConflictException({ code: 'not_retryable', message: `Job ${id} cannot be retried from status '${job.status}'` });
    }
    // Never after a write: a job that put items in Azure DevOps is not re-run (its review would be rebuilt over written items).
    if ((await this.prisma.createdItemMapping.count({ where: { jobId: id } })) > 0) {
      throw new ConflictException({ code: 'not_retryable', message: 'Items of this job were already written; start a new job instead.' });
    }
    const stored = await this.prisma.jobSourceFile.findUnique({ where: { jobId: id }, select: { jobId: true } });
    if (!stored) throw new NotFoundException({ code: 'source_not_kept', message: 'The original file is no longer kept: upload it again.' });
    const old = await this.queue.getJob(id);
    if (old) {
      const state = await old.getState();
      if (state === 'active') throw new ConflictException({ code: 'still_stopping', message: 'The previous run is still stopping. Try again in a moment.' });
      await old.remove();
    }
    const claimed = await this.prisma.job.updateMany({
      where: { id, status: job.status, attempt: job.attempt },
      data: {
        status: 'pending',
        attempt: { increment: 1 },
        enqueuedAt: null,
        failedStage: null,
        failureClass: null,
        failureMessage: null,
        dryRunDiff: Prisma.DbNull,
        diffReadyAt: null,
        ...(model ? { requestedModel: model } : {}),
      },
    });
    if (claimed.count === 0) throw new ConflictException({ code: 'not_retryable', message: 'The job changed; reload it.' });
    const next = await this.prisma.job.findUniqueOrThrow({ where: { id } });
    await this.prisma.auditEntry.create({ data: { jobId: id, message: `Retry: attempt ${next.attempt}` } });
    await this.enqueue(next).catch((error: unknown) => {
      // eslint-disable-next-line no-console -- the reconciler queues it
      console.error(`Job ${id}: retry saved but not queued yet; the reconciler will queue it:`, error);
    });
    return { jobId: id, attempt: next.attempt };
  }

  // Re-runs a job's ORIGINAL upload under a brand-new Job row (never
  // mutates the source job) -- sourceHash is unchanged, so IdempotencyMapping
  // (keyed on sourceHash+areaPath) correctly REUSES the same ADO
  // items on confirm() rather than duplicating them, exactly as it does for
  // any other duplicate-content submission. If the caller wants genuinely
  // NEW items, they must change areaPath (a real product decision, not
  // something this method second-guesses).
  async resubmit(id: string, options: { readsStructure?: boolean } = {}): Promise<{ jobId: string }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    const sourceFile = await this.prisma.jobSourceFile.findUnique({ where: { jobId: id } });
    if (!sourceFile) {
      throw new NotFoundException(`Job ${id} has no retained source file to resubmit -- re-upload instead`);
    }
    return this.submit({
      areaPath: job.areaPath,
      adoProject: job.adoProject,
      userId: job.userId,
      dedupScope: job.dedupScope === 'project' ? 'project' : 'area_path',
      ...(job.parentWorkItemId != null ? { parentWorkItemId: job.parentWorkItemId } : {}),
      ...(job.fileNotes ? { fileNotes: job.fileNotes } : {}),
      mode: job.mode as 'baseline' | 'survey',
      fileBuffer: Buffer.from(sourceFile.bytes),
      filename: job.originalFilename,
      sourceHash: job.sourceHash,
      state: job.state,
      iterationPath: job.iterationPath,
      // Real bug, found while wiring Job.model (DESIGN.md §11.2.3.b): this
      // was previously omitted entirely, so a resubmit of a SURVEY job that
      // had a per-job model override silently reverted to the orchestrator's
      // default model. job.model here is the EFFECTIVE model the original
      // run used (worker-persisted, null for BASELINE and for any job that
      // predates this column) -- passing it forward as a real override
      // pins the resubmit to what actually ran, not to whatever today's
      // config default happens to be. "Resubmit" means "run this again,"
      // not "run this again under today's config."
      model: job.model ?? undefined,
      // Same bug shape as model above: a resubmit that omits this silently
      // drops the original run's Confirm-understanding synopsis/caveat for a
      // SURVEY job. job.documentOverview is the ORIGINAL job's persisted
      // value (null for BASELINE or a SURVEY job whose wizard-time
      // generation failed) -- forwarding it, not recomputing it, matches
      // submit()'s own doc comment: this is generated once, at wizard time,
      // never recomputed later.
      documentOverview: job.documentOverview as DocumentOverview | null,
      // A resubmit builds from the rulebook the original run used, never from a fresh study: same file, same structure.
      fileRulebook: job.fileRulebook as Record<string, unknown> | null,
      fileRulebookHash: job.fileRulebookHash,
      // The same target and the same business-impact field as the run being repeated.
      targetProfile: (job.targetProfile as unknown as TargetProfile | null) ?? null,
      // Under SSE the new run reads the structure itself (the page draws its steps from this, as for any job started without a reading).
      ...(options.readsStructure !== undefined ? { readsStructure: options.readsStructure } : {}),
    });
  }

  /**
   * Plan S6: changes where the items land, without reading the file again where the change does not need it (plan section 5).
   * - Parent: any time before the write; review decisions are kept. Bumps the destination version (and the diff version in review), so a
   *   write approved before the change is refused (S2).
   * - Area path: only before review is ready (D6), and only until the duplicate check starts (the worker reads it once more there). Same
   *   project only. When the new area path uses the other engine, the job restarts as a new attempt (`restart`).
   * The caller (the controller) checks the parent's eligibility in the destination and decides `restart` from the engine.
   */
  private async phasesOf(jobId: string, attempt: number): Promise<{ phasesDone: string[]; phaseRunning: string | null }> {
    if (!this.prisma.jobPhase) return { phasesDone: [], phaseRunning: null };
    const phases = (await this.prisma.jobPhase
      .findMany({ where: { jobId, attempt }, select: { phase: true, status: true }, orderBy: { finishedAt: 'asc' } })
      .catch(() => [])) as Array<{ phase: string; status?: string }>;
    return {
      phasesDone: phases.filter((p) => p.status !== 'running').map((p) => p.phase),
      phaseRunning: phases.find((p) => p.status === 'running')?.phase ?? null,
    };
  }

  async changeDestination(
    id: string,
    change: { parentWorkItemId?: number | null; areaPath?: string; expectedVersion: number; restart?: boolean },
  ): Promise<{ destinationVersion: number; attempt: number; restarted: boolean }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (!['pending', 'running', 'diff_ready', 'failed', 'cancelled'].includes(job.status)) {
      throw new ConflictException({ code: 'destination_locked', message: 'Where the items land can no longer change: the write has started or the job is closed.' });
    }
    if (change.expectedVersion !== (job.destinationVersion ?? 0)) {
      throw new ConflictException({ code: 'destination_changed', message: 'Where the items land changed in the meantime. Reload and try again.', destinationVersion: job.destinationVersion ?? 0 });
    }
    const areaChanges = change.areaPath !== undefined && change.areaPath !== job.areaPath;
    if (areaChanges) {
      const project = job.adoProject ?? job.areaPath.split('\\')[0];
      if (change.areaPath!.split('\\')[0] !== project) {
        throw new BadRequestException({ code: 'project_fixed', message: 'The team project cannot change after Start. Start a new job with this file for another project.' });
      }
      if (job.status === 'diff_ready') {
        throw new ConflictException({ code: 'area_path_in_review', message: 'In review the area path is fixed: the duplicate check was made for it. Start a new job with this file to use another area path.' });
      }
      if (job.status === 'running') {
        const dedupStarted = await this.prisma.jobPhase.count({ where: { jobId: id, attempt: job.attempt, phase: 'level' } });
        if (dedupStarted > 0) {
          throw new ConflictException({ code: 'area_path_too_late', message: 'The duplicate check has started for the current area path. Wait for review, then start a new job if needed.' });
        }
      }
    }
    const parentChanges = change.parentWorkItemId !== undefined && change.parentWorkItemId !== job.parentWorkItemId;
    if (!areaChanges && !parentChanges) return { destinationVersion: job.destinationVersion ?? 0, attempt: job.attempt, restarted: false };
    const restart = Boolean(areaChanges && change.restart && (job.status === 'pending' || job.status === 'running'));
    // P0 2026-12-14: for a running job, the "duplicate check not started" condition is part of the same write, so a check that starts
    // between the count above and this write refuses the change instead of letting it land after the worker read the area path.
    const beforeDedup = areaChanges && job.status === 'running' ? { phases: { none: { phase: 'level', attempt: job.attempt } } } : {};
    const updated = await this.prisma.job.updateMany({
      where: { id, destinationVersion: job.destinationVersion ?? 0, status: job.status, ...beforeDedup },
      data: {
        ...(areaChanges ? { areaPath: change.areaPath! } : {}),
        ...(parentChanges ? { parentWorkItemId: change.parentWorkItemId ?? null } : {}),
        destinationVersion: { increment: 1 },
        ...(job.status === 'diff_ready' ? { diffVersion: { increment: 1 } } : {}),
        // A restart is the other engine (the controller decides it from the engine): the stored decision flips with it, in the same write.
        ...(restart ? { status: 'pending', attempt: { increment: 1 }, enqueuedAt: null, ...(typeof job.readsStructure === 'boolean' ? { readsStructure: !job.readsStructure } : {}) } : {}),
      },
    });
    if (updated.count === 0) {
      if (areaChanges && job.status === 'running' && (await this.prisma.jobPhase.count({ where: { jobId: id, attempt: job.attempt, phase: 'level' } })) > 0) {
        throw new ConflictException({ code: 'area_path_too_late', message: 'The duplicate check has started for the current area path. Wait for review, then start a new job if needed.' });
      }
      throw new ConflictException({ code: 'destination_changed', message: 'The job changed in the meantime. Reload and try again.' });
    }
    if (restart) {
      const queued = await this.queue.getJob(id);
      if (queued && ['waiting', 'delayed', 'prioritized'].includes(await queued.getState())) await queued.remove();
    }
    const parts = [
      areaChanges ? `area path ${job.areaPath} -> ${change.areaPath}` : null,
      parentChanges ? `parent ${job.parentWorkItemId ?? 'none'} -> ${change.parentWorkItemId ?? 'none'}` : null,
    ].filter(Boolean);
    await this.prisma.auditEntry.create({
      data: { jobId: id, message: `Destination changed: ${parts.join('; ')}${restart ? ' (another engine: the analysis restarts as a new attempt)' : ''}` },
    });
    return { destinationVersion: (job.destinationVersion ?? 0) + 1, attempt: job.attempt + (restart ? 1 : 0), restarted: restart };
  }

  async getAuditTrail(id: string): Promise<{ id: string; message: string; createdAt: Date }[]> {
    return this.prisma.auditEntry.findMany({ where: { jobId: id }, orderBy: { createdAt: 'asc' } });
  }

  /** The job's token ledger, one row per (stage, model): what the LLM proxy reported for each call made on the job's behalf. */
  async getTokenUsage(id: string): Promise<{ stage: string; model: string; calls: number; promptTokens: number; completionTokens: number; cachedTokens: number; reasoningTokens: number }[]> {
    const rows = await this.prisma.jobTokenUsage.findMany({
      where: { jobId: id },
      orderBy: [{ promptTokens: 'desc' }, { stage: 'asc' }],
      select: { stage: true, model: true, calls: true, promptTokens: true, completionTokens: true, cachedTokens: true, reasoningTokens: true },
    });
    return rows;
  }

  // Proxies ingestion's debug-capture read -- best-effort, matching every
  // other enhancement in this codebase: a failure to REACH ingestion (down,
  // network) must not break the Audit tab that's already showing the job's
  // real AuditEntry rows; it just means this section shows empty instead.
  async getDebugCaptures(id: string): Promise<{ kind: string; identifier: string; content: string }[]> {
    try {
      return await this.ingestionClient.getDebugCaptures(id);
    } catch {
      return [];
    }
  }

  async getDedupSkips(
    id: string,
  ): Promise<{ id: string; localId: string; similarity: number; existingAdoId: number; createdAt: Date }[]> {
    return this.prisma.dedupSkipAudit.findMany({ where: { jobId: id }, orderBy: { createdAt: 'asc' } });
  }

  /** The model a job runs on (null = the user's default), for guards that must not widen JobDetail's public shape. */
  async modelOf(id: string): Promise<string | null> {
    const job = await this.prisma.job.findUnique({ where: { id }, select: { model: true } });
    return job?.model ?? null;
  }

  /**
   * The last Write's outcome, or null when the job was never written (BE-016). The Write runs in the write worker after POST /confirm has
   * answered, so the page reads its result here once the job's event stream reports the end. Read from the audit entries the Write writes.
   */
  async getLastWrite(id: string): Promise<LastWrite | null> {
    const entries = await this.prisma.auditEntry.findMany({
      where: { jobId: id, OR: WRITE_OUTCOME_MESSAGE_FILTERS },
      select: { message: true, createdAt: true },
    });
    return lastWriteFrom(entries);
  }

  async getById(id: string): Promise<JobDetail | null> {
    const job = await this.prisma.job.findUnique({
      where: { id },
      include: {
        traceLinkFailures: true,
        _count: { select: { createdItemMappings: true } },
        createdItemMappings: { select: { localId: true, adoWorkItemId: true } },
      },
    });
    if (!job) return null;
    const writtenLocalIds = (job.createdItemMappings ?? []).map((m) => m.localId);
    const writtenItems = (job.createdItemMappings ?? []).map((m) => ({ localId: m.localId, adoId: m.adoWorkItemId }));
    return {
      id: job.id,
      status: job.status,
      mode: job.mode,
      // What the AI was told about the file (With AI review on a spreadsheet); null otherwise.
      fileContext: (job.fileContext as FileContext | null) ?? null,
      dryRunDiff: decorateStoredDiff(job.dryRunDiff, writtenLocalIds),
      warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [],
      kbCitations: job.kbCitations,
      kbCoverage: (job.kbCoverage as { filesAvailable: number; filesCited: number } | null) ?? null,
      figureDescriptions:
        (job.figureDescriptions as { figureIndex: number; figureId: string; name: string | null; caption: string | null; captionStatus?: 'insignificant' | 'vision_failed'; captionReason?: string }[] | null) ?? [],
      tableDescriptions: (job.tableDescriptions as { tableId: string; caption: string }[] | null) ?? [],
      excludedFigureIds: (job.excludedFigureIds as string[] | null) ?? [],
      excludedTableIds: (job.excludedTableIds as string[] | null) ?? [],
      createdAt: job.createdAt,
      areaPath: job.areaPath,
      adoProject: job.adoProject,
      parentWorkItemId: job.parentWorkItemId ?? null,
      iterationPath: job.iterationPath,
      state: job.state,
      originalFilename: job.originalFilename,
      userId: job.userId,
      traceLinkFailures: (job.traceLinkFailures ?? []).map((f) => ({
        id: f.id,
        sourceLocalId: f.sourceLocalId,
        sourceAdoId: f.sourceAdoId,
        targetAdoId: f.targetAdoId,
        referenceName: f.referenceName,
      })),
      createdItemCount: job._count.createdItemMappings,
      attempt: job.attempt ?? 1,
      diffVersion: job.diffVersion ?? 0,
      destinationVersion: job.destinationVersion ?? 0,
      queued: job.enqueuedAt != null || job.status !== 'pending',
      ...(await this.phasesOf(job.id, job.attempt ?? 1)),
      writtenLocalIds,
      writtenItems,
      dedupScope: job.dedupScope === 'project' ? 'project' : 'area_path',
      failedStage: job.failedStage ?? null,
      failureClass: job.failureClass ?? null,
      failureMessage: job.failureMessage ?? null,
      readsStructure: job.readsStructure ?? null,
      documentOverview: job.documentOverview as DocumentOverview | null,
      businessImpactField: impactFieldOf(job.targetProfile),
    };
  }

  // `userId` scopes the list to one caller's own jobs (ownership, matching
  // getById/every other per-job route below) -- undefined only in the
  // legacy pre-auth test suite's direct service calls, never in a real
  // request (the controller always resolves a session's userId first).
  async list(userId?: string, pagination?: { skip?: number; take?: number }): Promise<JobSummary[]> {
    const rows = await this.prisma.job.findMany({
      where: userId ? { userId } : {},
      // { id: 'desc' } as a tiebreaker: createdAt alone is not unique, so
      // with skip/take pagination, rows sharing a timestamp would have
      // unspecified relative order between page queries -- the classic
      // offset-pagination bug where a row can appear on two pages or be
      // skipped entirely.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: pagination?.skip,
      take: pagination?.take,
      select: {
        id: true,
        mode: true,
        status: true,
        areaPath: true,
        originalFilename: true,
        createdAt: true,
        batchId: true,
        failureClass: true,
        _count: { select: { createdItemMappings: true } },
      },
    });
    if (rows.length === 0) return [];
    // itemCount previously came from selecting the full dryRunDiff JSON
    // column (can be multi-MB on a large document) just to read its
    // .length -- ×N retained jobs made this list endpoint transfer and
    // JSON-parse hundreds of MB for a screen that renders a count. One
    // small raw-SQL query computes the count IN Postgres instead; the
    // jsonb_typeof guard mirrors dryRunDiff's own nullable-JSON contract
    // (a job with no diff yet, or a non-array legacy value, counts as 0
    // rather than erroring jsonb_array_length on a non-array).
    const ids = rows.map((row) => row.id);
    const itemCounts = await this.prisma.$queryRaw<{ id: string; itemCount: number }[]>`
      SELECT id, CASE WHEN jsonb_typeof("dryRunDiff") = 'array' THEN jsonb_array_length("dryRunDiff") ELSE 0 END AS "itemCount"
      FROM "Job" WHERE id = ANY(${ids})
    `;
    const itemCountById = new Map(itemCounts.map((row) => [row.id, Number(row.itemCount)]));
    // Review progress needs each entry's reviewed/excluded flags and the ancestry, so it is computed here (the same helper rule as the
    // review page), not in SQL -- and only for the jobs in review on THIS page, so the full diff is read for those few, never the whole list.
    const inReviewIds = rows.filter((row) => row.status === 'diff_ready').map((row) => row.id);
    const progressById = new Map<string, ReviewProgress | null>();
    if (inReviewIds.length > 0) {
      const diffs = await this.prisma.job.findMany({ where: { id: { in: inReviewIds } }, select: { id: true, dryRunDiff: true } });
      for (const diff of diffs) progressById.set(diff.id, reviewProgressOf(diff.dryRunDiff));
    }
    return rows.map((row) => ({
      id: row.id,
      mode: row.mode,
      status: row.status,
      areaPath: row.areaPath,
      originalFilename: row.originalFilename,
      itemCount: itemCountById.get(row.id) ?? 0,
      createdItemCount: row._count.createdItemMappings,
      createdAt: row.createdAt,
      batchId: row.batchId,
      failureClass: row.failureClass ?? null,
      reviewedCount: progressById.get(row.id)?.reviewed ?? null,
      reviewableCount: progressById.get(row.id)?.reviewable ?? null,
    }));
  }

  // The model-backed item checks are ItemChecksService's.
  retryEnhancement(...args: Parameters<ItemChecksService['retryEnhancement']>): ReturnType<ItemChecksService['retryEnhancement']> {
    return this.itemChecks.retryEnhancement(...args);
  }

  rescoreDiffEntry(...args: Parameters<ItemChecksService['rescoreDiffEntry']>): ReturnType<ItemChecksService['rescoreDiffEntry']> {
    return this.itemChecks.rescoreDiffEntry(...args);
  }

  explainScore(...args: Parameters<ItemChecksService['explainScore']>): ReturnType<ItemChecksService['explainScore']> {
    return this.itemChecks.explainScore(...args);
  }

  checkRewrite(...args: Parameters<ItemChecksService['checkRewrite']>): ReturnType<ItemChecksService['checkRewrite']> {
    return this.itemChecks.checkRewrite(...args);
  }

  // The reviewer's decisions are ReviewEditsService's.
  assertCustomerIdFree(...args: Parameters<ReviewEditsService['assertCustomerIdFree']>): ReturnType<ReviewEditsService['assertCustomerIdFree']> {
    return this.reviewEdits.assertCustomerIdFree(...args);
  }

  setDiffEntryExcluded(...args: Parameters<ReviewEditsService['setDiffEntryExcluded']>): ReturnType<ReviewEditsService['setDiffEntryExcluded']> {
    return this.reviewEdits.setDiffEntryExcluded(...args);
  }

  overrideDuplicate(...args: Parameters<ReviewEditsService['overrideDuplicate']>): ReturnType<ReviewEditsService['overrideDuplicate']> {
    return this.reviewEdits.overrideDuplicate(...args);
  }

  setDuplicateSkipApproval(...args: Parameters<ReviewEditsService['setDuplicateSkipApproval']>): ReturnType<ReviewEditsService['setDuplicateSkipApproval']> {
    return this.reviewEdits.setDuplicateSkipApproval(...args);
  }

  chooseCustomerLink(...args: Parameters<ReviewEditsService['chooseCustomerLink']>): ReturnType<ReviewEditsService['chooseCustomerLink']> {
    return this.reviewEdits.chooseCustomerLink(...args);
  }

  setCustomerIdFill(...args: Parameters<ReviewEditsService['setCustomerIdFill']>): ReturnType<ReviewEditsService['setCustomerIdFill']> {
    return this.reviewEdits.setCustomerIdFill(...args);
  }

  undoDuplicateOverride(...args: Parameters<ReviewEditsService['undoDuplicateOverride']>): ReturnType<ReviewEditsService['undoDuplicateOverride']> {
    return this.reviewEdits.undoDuplicateOverride(...args);
  }

  resolveAsset(...args: Parameters<ReviewEditsService['resolveAsset']>): ReturnType<ReviewEditsService['resolveAsset']> {
    return this.reviewEdits.resolveAsset(...args);
  }

  moveFigure(...args: Parameters<ReviewEditsService['moveFigure']>): ReturnType<ReviewEditsService['moveFigure']> {
    return this.reviewEdits.moveFigure(...args);
  }

  moveTable(...args: Parameters<ReviewEditsService['moveTable']>): ReturnType<ReviewEditsService['moveTable']> {
    return this.reviewEdits.moveTable(...args);
  }

  setProposalAccepted(...args: Parameters<ReviewEditsService['setProposalAccepted']>): ReturnType<ReviewEditsService['setProposalAccepted']> {
    return this.reviewEdits.setProposalAccepted(...args);
  }

  setImpact(...args: Parameters<ReviewEditsService['setImpact']>): ReturnType<ReviewEditsService['setImpact']> {
    return this.reviewEdits.setImpact(...args);
  }

  addDiscussionEntry(...args: Parameters<ReviewEditsService['addDiscussionEntry']>): ReturnType<ReviewEditsService['addDiscussionEntry']> {
    return this.reviewEdits.addDiscussionEntry(...args);
  }

  removeDiscussionEntry(...args: Parameters<ReviewEditsService['removeDiscussionEntry']>): ReturnType<ReviewEditsService['removeDiscussionEntry']> {
    return this.reviewEdits.removeDiscussionEntry(...args);
  }

  setDiffEntriesReviewed(...args: Parameters<ReviewEditsService['setDiffEntriesReviewed']>): ReturnType<ReviewEditsService['setDiffEntriesReviewed']> {
    return this.reviewEdits.setDiffEntriesReviewed(...args);
  }

  setWarningsAcknowledged(...args: Parameters<ReviewEditsService['setWarningsAcknowledged']>): ReturnType<ReviewEditsService['setWarningsAcknowledged']> {
    return this.reviewEdits.setWarningsAcknowledged(...args);
  }

  auditCountedAcceptance(...args: Parameters<ReviewEditsService['auditCountedAcceptance']>): ReturnType<ReviewEditsService['auditCountedAcceptance']> {
    return this.reviewEdits.auditCountedAcceptance(...args);
  }

  auditAcknowledgement(...args: Parameters<ReviewEditsService['auditAcknowledgement']>): ReturnType<ReviewEditsService['auditAcknowledgement']> {
    return this.reviewEdits.auditAcknowledgement(...args);
  }

  setRequirementMetadata(...args: Parameters<ReviewEditsService['setRequirementMetadata']>): ReturnType<ReviewEditsService['setRequirementMetadata']> {
    return this.reviewEdits.setRequirementMetadata(...args);
  }

  editDiffEntry(...args: Parameters<ReviewEditsService['editDiffEntry']>): ReturnType<ReviewEditsService['editDiffEntry']> {
    return this.reviewEdits.editDiffEntry(...args);
  }

  setSuggestion(...args: Parameters<ReviewEditsService['setSuggestion']>): ReturnType<ReviewEditsService['setSuggestion']> {
    return this.reviewEdits.setSuggestion(...args);
  }

  decideSuggestion(...args: Parameters<ReviewEditsService['decideSuggestion']>): ReturnType<ReviewEditsService['decideSuggestion']> {
    return this.reviewEdits.decideSuggestion(...args);
  }

  revertDiffEntry(...args: Parameters<ReviewEditsService['revertDiffEntry']>): ReturnType<ReviewEditsService['revertDiffEntry']> {
    return this.reviewEdits.revertDiffEntry(...args);
  }

  addDiffEntry(...args: Parameters<ReviewEditsService['addDiffEntry']>): ReturnType<ReviewEditsService['addDiffEntry']> {
    return this.reviewEdits.addDiffEntry(...args);
  }

  moveDiffEntry(...args: Parameters<ReviewEditsService['moveDiffEntry']>): ReturnType<ReviewEditsService['moveDiffEntry']> {
    return this.reviewEdits.moveDiffEntry(...args);
  }

  changeDiffEntryType(...args: Parameters<ReviewEditsService['changeDiffEntryType']>): ReturnType<ReviewEditsService['changeDiffEntryType']> {
    return this.reviewEdits.changeDiffEntryType(...args);
  }

  // Checking and repairing what is already written is WrittenItemsService's.
  reindexDedup(...args: Parameters<WrittenItemsService['reindexDedup']>): ReturnType<WrittenItemsService['reindexDedup']> {
    return this.writtenItems.reindexDedup(...args);
  }

  validateCreatedTree(...args: Parameters<WrittenItemsService['validateCreatedTree']>): ReturnType<WrittenItemsService['validateCreatedTree']> {
    return this.writtenItems.validateCreatedTree(...args);
  }

  attachFigureToAdo(...args: Parameters<WrittenItemsService['attachFigureToAdo']>): ReturnType<WrittenItemsService['attachFigureToAdo']> {
    return this.writtenItems.attachFigureToAdo(...args);
  }

  retryTraceLinkWrite(...args: Parameters<WrittenItemsService['retryTraceLinkWrite']>): ReturnType<WrittenItemsService['retryTraceLinkWrite']> {
    return this.writtenItems.retryTraceLinkWrite(...args);
  }

  // The Write is JobWriteService's.
  getWritePreview(...args: Parameters<JobWriteService['getWritePreview']>): ReturnType<JobWriteService['getWritePreview']> {
    return this.jobWrite.getWritePreview(...args);
  }

  confirm(...args: Parameters<JobWriteService['confirm']>): ReturnType<JobWriteService['confirm']> {
    return this.jobWrite.confirm(...args);
  }

  performWrite(...args: Parameters<JobWriteService['performWrite']>): ReturnType<JobWriteService['performWrite']> {
    return this.jobWrite.performWrite(...args);
  }

  // Kept on the service for the review-decisions service; the saving itself is ReviewStore's.
  mutateJobStateVersioned(...args: Parameters<ReviewStore['mutateState']>): ReturnType<ReviewStore['mutateState']> {
    return this.review.mutateState(...args);
  }

  assertNoneWritten(id: string, localIds: string[]): Promise<void> {
    return this.review.assertNoneWritten(id, localIds);
  }

  assertSplitUnwritten(id: string, localId: string): Promise<void> {
    return this.review.assertSplitUnwritten(id, localId);
  }

  // The fields of existing items a review compares with (Review wizard decision 12): one batch read for the items and, when any parent was not
  // among them, one more for the parents' titles. Ids ADO does not return come back in `missing`. The Customer ID is read from the field the
  // job's own run resolved (stamped as customerIdField on its existing-item entries, customer-links.ts); a job without one gets null. Read only.
  async readExistingItems(
    id: string,
    adoIds: number[],
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ items: ExistingItem[]; missing: number[] }> {
    const job = await this.prisma.job.findUnique({ where: { id }, select: { dryRunDiff: true } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    const diff = (job.dryRunDiff as { customerIdField?: unknown }[] | null) ?? [];
    const stamped = diff.find((entry) => typeof entry.customerIdField === 'string' && entry.customerIdField.length > 0);
    const customerIdField = stamped ? (stamped.customerIdField as string) : null;

    const ids = [...new Set(adoIds)];
    const read = await this.mcpClient.getWorkItemsBatch(ids, credential);
    const byId = new Map(read.map((item) => [item.id, item]));
    const parentIds = [...new Set(read.map((item) => item.parentId).filter((parentId): parentId is number => parentId != null && !byId.has(parentId)))];
    const parents = parentIds.length > 0 ? await this.mcpClient.getWorkItemsBatch(parentIds, credential) : [];
    const field = (fields: Record<string, unknown> | undefined, name: string): string | null => {
      const value = fields?.[name];
      return value === undefined || value === null ? null : String(value);
    };
    const titleById = new Map([...read, ...parents].map((item) => [item.id, field(item.fields, 'System.Title')]));

    return {
      items: ids.flatMap((adoId) => {
        const item = byId.get(adoId);
        if (!item) return [];
        const parentId = item.parentId ?? null;
        return [{
          id: adoId,
          title: field(item.fields, 'System.Title'),
          description: field(item.fields, 'System.Description'),
          customerId: customerIdField ? field(item.fields, customerIdField) : null,
          type: item.type ?? null,
          areaPath: field(item.fields, 'System.AreaPath'),
          parentId,
          parentTitle: parentId === null ? null : (titleById.get(parentId) ?? null),
        }];
      }),
      missing: ids.filter((adoId) => !byId.has(adoId)),
    };
  }

  /**
   * How the file was read for this job (the new-job page's verdict, decisions and fixes, ingestion's app.study.reading), from the stored
   * rulebook row the job was built from: same user, same file, same rulebook hash. The review shows it in "About this file", on each
   * Epic/Feature's decision and as "Spelling fixed". A job built without a rulebook (a spreadsheet, or a file the study learned nothing from) is
   * built as that study's kept reading says, so that reading is returned: every file type gets the same review page. Null when nothing was kept,
   * or for a row stored before readings were kept.
   */
  async getFileReading(id: string): Promise<{ reading: Record<string, unknown> | null; codes: string[] }> {
    const job = await this.prisma.job.findUnique({
      where: { id },
      select: { userId: true, sourceHash: true, fileRulebookHash: true, fileRulebook: true },
    });
    if (!job?.userId) return { reading: null, codes: [] };
    const row = await this.prisma.fileRulebook.findFirst({
      where: job.fileRulebookHash
        ? { userId: job.userId, fileSha256: job.sourceHash, hash: job.fileRulebookHash }
        : { userId: job.userId, fileSha256: job.sourceHash, source: 'none' },
      orderBy: { createdAt: 'desc' },
      select: { details: true },
    });
    const reading = (row?.details as { reading?: Record<string, unknown> } | null)?.reading ?? null;
    if (!reading) return { reading: null, codes: [] };
    const codes = (job.fileRulebook as { document?: { grammar?: { requirement_codes?: unknown } } } | null)?.document?.grammar?.requirement_codes;
    return { reading, codes: Array.isArray(codes) ? codes.filter((c): c is string => typeof c === 'string') : [] };
  }

  async getSummary(id: string): Promise<{
    created: number;
    reused: number;
    dedupSkipped: number;
    flagged: number;
    // Union with `string` is the back-compat seam: a job persisted before
    // the structured-warnings migration still has a literal string[] in its
    // Json? column -- see CollapsibleWarnings.tsx's normalizeWarning for
    // where that legacy shape gets reclassified into a WarningRecord.
    warnings: (WarningRecord | string)[];
  } | null> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) return null;
    const diff = (job.dryRunDiff as { action: string; type: string; localId: string; parentLocalId: string | null; excluded?: boolean; groundingScore?: number | null; qualityScore?: number | null; qualityConfidence?: string | null; qualityFailedCategories?: string[] | null }[] | null) ?? [];
    return {
      // Excluded entries (and their whole subtree) must never count toward
      // "N new work items" -- confirm() itself skips them entirely (see
      // its own isExcluded), so this pre-confirm summary must match what
      // a real confirm() call would actually create/reuse/skip.
      ...summarizeDiffEntries(filterExcludedDiffEntries(diff)),
      warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [],
    };
  }

  /**
   * Cancels a job that's still queued or running -- 'writing' and beyond
   * are excluded (a confirmed write may already be partially applied to
   * real ADO, same reasoning as reject()'s own restriction), and
   * 'diff_ready' has its own dedicated Reject flow instead.
   *
   * If the BullMQ job hasn't been picked up yet (still 'waiting'/'delayed'),
   * this removes it outright -- clean, immediate cancellation, the worker
   * never runs at all. If it's already 'active' (the sandboxed processor is
   * mid pipeline.worker.ts run, most likely blocked on ingestion's /level
   * call for 15-40+ minutes), BullMQ has no mechanism to forcibly kill that
   * external HTTP call from here -- there is no cross-process abort channel
   * between this HTTP process and the worker's separate child process.
   * Flipping Job.status to 'cancelled' still has real effect: JobDetail's
   * SSE-driven UI reflects it immediately, and pipeline.worker.ts checks
   * this same status at its own checkpoints (see JobCancelledError) to stop
   * short of persisting a dry-run diff or emitting diff_ready once the
   * long call eventually resolves. Net effect: cancellation is immediate
   * if the job hasn't started, and takes effect at the next checkpoint
   * (not mid-call) if it has -- an honest limitation, not silently pretended
   * to be instant in every case.
   */
  // `reason` defaults to the pre-existing message -- every caller before
  // StaleJobWatchdogService existed omits it and gets byte-identical
  // behavior. The watchdog passes its own distinguishing message so an
  // automatic stall-cancellation never falsely reads as "by user".
  async cancel(id: string, reason: string = 'Job cancelled by user'): Promise<{ status: string }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    if (job.status !== 'pending' && job.status !== 'running') {
      throw new ConflictException(`Job ${id} cannot be cancelled from status '${job.status}'`);
    }
    const bullJob = await this.queue.getJob(id);
    if (bullJob) {
      const state = await bullJob.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
        await bullJob.remove();
      }
    }
    await this.prisma.job.update({ where: { id }, data: { status: 'cancelled' } });
    await this.prisma.auditEntry.create({ data: { jobId: id, message: reason } });
    return { status: 'cancelled' };
  }

  // Hard delete via an explicit transaction, not `onDelete: Cascade` on the
  // child relations -- a cascade can't reach ChatMessage (no FK relation at
  // all, only an index) and an explicit transaction covers all four rows
  // without a schema migration. IdempotencyMapping is deliberately NOT
  // touched here -- it's keyed by (sourceHash, areaPath), not
  // jobId, and is intentionally cross-job (see its own model comment); a
  // deleted job's prior ADO writes must stay idempotency-protected against a
  // future resubmit of the same source content.
  async delete(id: string): Promise<{ deleted: true }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    // 'pending'/'running'/'writing' must be cancelled (or left to finish)
    // first -- deleting a job mid-run/mid-write would orphan the still-
    // in-flight BullMQ job or interrupt a live ADO write with no recovery
    // path (unlike cancel(), which cooperatively stops the pipeline).
    if (job.status === 'pending' || job.status === 'running' || job.status === 'writing') {
      throw new ConflictException(`Job ${id} cannot be deleted while '${job.status}' -- cancel it first`);
    }
    await this.prisma.$transaction([
      this.prisma.chatMessage.deleteMany({ where: { jobId: id } }),
      this.prisma.createdItemMapping.deleteMany({ where: { jobId: id } }),
      this.prisma.dedupSkipAudit.deleteMany({ where: { jobId: id } }),
      this.prisma.auditEntry.deleteMany({ where: { jobId: id } }),
      this.prisma.jobSourceFile.deleteMany({ where: { jobId: id } }),
      this.prisma.jobFigureFile.deleteMany({ where: { jobId: id } }),
      // Real bug (user-reported): JobEvent has a required FK to Job with no
      // onDelete: Cascade (schema.prisma) -- every job that ever emitted a
      // narration event (i.e. every job that actually ran) has JobEvent
      // rows, so job.delete() below unconditionally failed with a foreign
      // key violation. This was the one relation missing from this list.
      this.prisma.jobEvent.deleteMany({ where: { jobId: id } }),
      // JobTraceLinkFailure has the same required, non-cascading FK to Job
      // as every other Job-child table here -- added alongside the model
      // itself so a job with a stuck trace-link failure can never hit the
      // same FK-violation bug JobEvent had above.
      this.prisma.jobTraceLinkFailure.deleteMany({ where: { jobId: id } }),
      // The token ledger has no FK to Job (see its model comment), so it is cleared here with the rest.
      this.prisma.jobTokenUsage.deleteMany({ where: { jobId: id } }),
      this.prisma.job.delete({ where: { id } }),
    ]);
    // After the rows are gone: the job's stored SURVEY result and document overview must not outlive it, or a re-run of the same file
    // would still be served from them. Best-effort (forget never throws); IdempotencyMapping stays, see the comment above.
    await this.cachedResults?.forget(id);
    return { deleted: true };
  }

  // Upsert, not create: ingestion's caption call is a normal HTTP POST with
  // the usual retry-on-timeout risk, and figureId (not filename) is the only
  // identity that matters here (see JobFigureFile's own model comment) --
  // a retried POST for the same figure must overwrite, never duplicate or
  // 500 on the @@unique([jobId, figureId]) constraint.
  async storeFigureFile(jobId: string, figureId: string, bytes: Buffer, mimeType: string): Promise<void> {
    await this.prisma.jobFigureFile.upsert({
      where: { jobId_figureId: { jobId, figureId } },
      create: { jobId, figureId, bytes, mimeType },
      update: { bytes, mimeType },
    });
  }

  // Browser-facing counterpart to storeFigureFile (GET :id/figures/:figureId
  // route) -- serves a stored figure's raw bytes back to an authenticated
  // review session so FigureDescriptions/NodeDetailPanel can render the
  // actual image instead of only the vision-model's text caption. Returns
  // null (not a thrown error) when the row doesn't exist: a figure already
  // attached to ADO (deleted on success, see attachFigureToAdo/confirm()'s
  // own attach phase) or never stored is a normal outcome here, not a
  // service-layer failure -- the controller decides the HTTP shape.
  // The job's kept original upload (JobSourceFile), or null when it was not kept: over the size cap, a swallowed save in
  // submit(), or a job from before retention. Read by the evidence strip's source-wording route.
  async getSourceFileBytes(jobId: string): Promise<Buffer | null> {
    const sourceFile = await this.prisma.jobSourceFile.findUnique({ where: { jobId }, select: { bytes: true } });
    return sourceFile ? Buffer.from(sourceFile.bytes) : null;
  }

  async getFigureFile(jobId: string, figureId: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const figureFile = await this.prisma.jobFigureFile.findUnique({ where: { jobId_figureId: { jobId, figureId } } });
    if (!figureFile) return null;
    return { bytes: Buffer.from(figureFile.bytes), mimeType: figureFile.mimeType };
  }

  // Rejecting is only meaningful from 'diff_ready' -- once writing/succeeded,
  // real ADO writes may already exist and a reject can't undo those
  // (P4b's CreatedItemMapping enables safe RESUME of a failed confirm, not
  // rollback/deletion of a job that succeeded or is mid-write).
  async reject(id: string): Promise<{ status: string }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job || job.status !== 'diff_ready') {
      throw new ConflictException(`Job ${id} is not waiting for review, so it cannot be rejected.`);
    }
    // Guarded on the status, not just the id: a confirm in another tab may have claimed the job for writing since the read above,
    // and an unguarded update would mark a job "rejected" while its items are being written.
    const { count } = await this.review.saveReviewed(job, { where: { id, status: 'diff_ready' }, data: { status: 'rejected' } }, () =>
      closingEvents((job.dryRunDiff as unknown as DryRunDiffEntry[] | null) ?? [], 'rejected', () => false),
    );
    if (count === 0) {
      throw new ConflictException(`Job ${id} changed state while it was being rejected (it may be writing now).`);
    }
    await this.prisma.auditEntry.create({ data: { jobId: id, message: 'Job rejected: no work items written' } });
    return { status: 'rejected' };
  }

  /** Pauses between the retries of a failed dedup upsert (so a restarting service or a model being loaded has a moment). Overridable in tests. */

}
