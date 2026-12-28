import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Prisma, type Job, type PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { CONFIRM_FAILED_PREFIX, confirmedMessage, confirmFailedMessage, lastWriteFrom, linkedInsteadMessage, startStateNote, WRITE_OUTCOME_MESSAGE_FILTERS, type LastWrite } from './write-outcome';
import type { DocumentOverview } from './document-overview.service';
import type { FileContext } from '@req2ado/shared-ts';
import { closeWhenReady, logQueueErrors } from '../../common/queue-errors';
import { createHash, randomUUID } from 'crypto';
import type { McpClient } from './mcp.client';
import { IngestionHttpError, type EnhancementPass, type IngestionHttpClient, type RewriteComparison, type ScoreExplanation } from './ingestion-http.client';
import { buildChatContext } from '../chat/chat-context';
import { idempotencyMapKey } from '../writeback/idempotency.service';
import type { IdempotencyService } from '../writeback/idempotency.service';
import type { DiffRevision, DiscussionEntry, DryRunDiffEntry, QualityCategoryStatus, QualityCheckResult, SuggestionDecision, WarningRecord } from '../writeback/dry-run.service';
import { parentPathsOf } from '../writeback/dry-run.service';
import { RewriteCheckCache } from './rewrite-check-cache';
import { mapWithConcurrency, type SettledResult } from './map-with-concurrency';
import { pairOrphans, type OrphanCandidate } from './write-orphans';
import { buildExclusionChecker, filterExcludedDiffEntries, itemRelatives, summarizeDiffEntries } from './diff-summary';
import { reviewProgressOf, type ReviewProgress } from './review-progress';
import { acknowledgeRecords, chooseCustomerLinks, excludeEntries, overrideDuplicates, resolveAssets, setReviewed, setSkipApproval, undoOverrides } from './review-mutators';
import { closingEvents, noteEvents, reviewActor, reviewChanges, reviewRows, type ReviewEvent } from './review-log';
import { attachableFigureIds, buildWritePreview, checkExternalParentRoots, findOrphanedSelections, findUnknownSelections, planHasWork, selectEntriesToCreate, selectEntriesToLink, selectTraceLinks, type WritePlanEntry, type WritePreview } from './write-plan';
import {
  ACKNOWLEDGE_ONLY_KINDS,
  COUNTED_ACK_KINDS,
  openFixItems,
} from './write-gate';
import { DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES } from '../../config/customer-id-fields';
import {
  DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES,
  REQUIREMENT_TAG_PRIORITY,
  REQUIREMENT_TAG_TO_ADO_VALUE,
} from '../../config/requirement-type-fields';
import { DEFAULT_DISCIPLINE_FIELD_CANDIDATES } from '../../config/discipline-fields';
import { resolveExternalParentById } from './external-parent';
import { DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES } from '../../config/se-coverage-ref-fields';
import { canonicalizeForCompare, composeAdoDescriptionHtml, composeAdoDiscussionHtml, composeImpactHtml, normalizeAdoStoredHtml, type DiffImpact } from './description-html';
import type { JobEventsPublisher, JobStage } from './job-events.publisher';
import { canNest, canBeRoot } from './canNest';
import { attachFigures, buildFigureAttachmentFilename, sanitizeFigureError } from './figure-attach';
import { setReviewerOutcomes } from './dedup-decision-log';
import { storedBusinessImpactField, type TargetProfile } from './target-profile';

export { buildFigureAttachmentFilename };

// SWEEP.md 8a -- how many times mutateDiffVersioned() re-reads and
// re-applies a mutation that lost its optimistic-concurrency race. Two
// concurrent human reviewers collide on a single attempt with vanishing
// probability; three consecutive losses means something pathological (a hot
// write loop, an automation storm), where a 409 telling the caller to back
// off is more honest than spinning.
const DIFF_WRITE_MAX_ATTEMPTS = 3;
// The refusal of assertNotWritten / assertNoneWritten: one text for both.
const alreadyWrittenMessage = (localId: string): string =>
  `Diff entry ${localId} was already written to Azure DevOps by an earlier attempt, so it can no longer change`;
// "To be discussed" entries one diff entry may carry (each becomes part of the work item's ADO Discussion comment).
const MAX_DISCUSSION_ENTRIES_PER_NODE = 20;
// A business impact is a sentence or two; the cap only stops a pasted document from landing in the field.
const MAX_IMPACT_CHARS = 4000;

export interface SubmitJobInput {
  areaPath: string;
  // The ADO project this job writes into -- see Job.adoProject's own
  // schema.prisma doc comment. Optional/nullable, same convention as
  // batchId/documentOverview/model below -- omitted means null, which
  // hard-fails once it reaches confirm()'s actual write path (never
  // silently defaulted there).
  adoProject?: string | null;
  parentWorkItemId?: number | null;
  // The submitting user's stable ADO identity -- the Knowledge Base scope
  // key ingestion's /level uses for KB grounding, kept separate from
  // areaPath (ADO write-back destination + idempotency key only). Nullable:
  // KB grounding simply stays off for a job with no resolved identity.
  userId: string | null;
  mode: 'baseline' | 'survey';
  // How wide the duplicate check looks: the area path and the ones under it (the default), or the whole project.
  dedupScope?: 'area_path' | 'project';
  fileNotes?: string | null;
  fileBuffer: Buffer;
  filename: string;
  sourceHash: string;
  state?: string;
  iterationPath?: string | null;
  // Per-job LLM model OVERRIDE (SURVEY only) -- distinct from Job.model
  // (schema.prisma), which the worker persists as the EFFECTIVE model
  // (this override, or the orchestrator's configured default if unset).
  // This field is passed straight through to the BullMQ payload, never
  // read back off the Job row by submit() itself; resubmit() below reads
  // the persisted Job.model (the effective model of the original run) and
  // passes it back in here as a real override, so a resubmit pins to what
  // actually ran, not to whatever today's config default happens to be.
  model?: string;
  // Set only when this job was created by BatchService.pumpOnce() (NEW-05
  // batch/folder ingestion) -- passed straight into the Job row (see
  // Job.batchId's own schema.prisma doc comment for why it's relation-free).
  // undefined for every non-batch caller, same as every other optional field
  // here -- no behavior change to any existing submit() caller.
  batchId?: string | null;
  // Made for the wizard's SURVEY-only "Confirm understanding" step from the
  // parsed document (see document-profile.ts and JobsController.preview), BEFORE this Job row exists -- passed
  // straight through here, never recomputed. Always undefined/null for
  // BASELINE, or for a SURVEY submission whose generation call failed at
  // wizard time (fail-open, same convention as every other optional
  // LLM-dependent signal in this codebase).
  documentOverview?: DocumentOverview | null;
  // The rulebook the wizard stored for this file (what the pre-study learned about its conventions, or the user's edit of it) and its hash: the job builds
  // from exactly this. Absent: the file was not studied for this job (SURVEY then asks the model itself; BASELINE reads only the conventions it recognises).
  fileRulebook?: Record<string, unknown> | null;
  fileRulebookHash?: string | null;
  // SSE: the job's id, chosen by the caller so the reading session can be claimed for it before the job exists, and the reading
  // it claimed (contract and bindings). The reading rides to the worker in the queue data only, never in another store.
  jobId?: string;
  structureReading?: Record<string, unknown> | null;
  // Durable Start (plan S1): the key the setup screen made when the file was chosen. The same key again returns the same job.
  intakeKey?: string | null;
  // Whether the job reads its file's structure, as submit decided (structure-engine.ts); the worker records its own decision at start.
  readsStructure?: boolean;
  // What the target project offered at Start, with the reviewer's business-impact field (target-profile.ts). Absent: none was taken.
  targetProfile?: TargetProfile | null;
}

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

export interface JobSummary {
  id: string;
  mode: string;
  status: string;
  areaPath: string;
  originalFilename: string;
  itemCount: number;
  // Real ADO work items written by a successful confirm() -- distinct from
  // itemCount (the proposed dry-run diff length, which stays the same
  // whether the job was later confirmed, rejected, or is still pending).
  // Backed by CreatedItemMapping, one row per item actually created.
  createdItemCount: number;
  createdAt: Date;
  // Set only for a job submitted as part of a batch (NEW-05) -- lets
  // JobsList render a "Batch" chip linking back to the batch's own status
  // page. null/undefined for the overwhelming majority of jobs.
  batchId: string | null;
  // The class of a failed job's failure (failure-reason.ts FAILURE_CLASSES), so a failed row can say why; null for any other job and for a job
  // that failed before it was recorded.
  failureClass: string | null;
  // "N of M reviewed" for a job in review (status diff_ready), the same rule as the review page's Write bar (review-progress.ts); null for
  // every other job.
  reviewedCount: number | null;
  reviewableCount: number | null;
}

// Read-time decoration of diff entries: `attachFigureIds` is the figures confirm() would attach for the entry (the server owns that rule, so the
// UI only displays it). Only an entry that would be written (action 'create', or already written by this job) and is not excluded (directly or through
// an ancestor) gets any; reuse, dedup_skip and excluded entries get []. Computed on every read and NEVER stored in the database.
export function decorateDiffForRead<T extends WritePlanEntry>(
  diff: T[],
  writtenLocalIds: Iterable<string>,
): (T & { attachFigureIds: string[] })[] {
  const written = new Set(writtenLocalIds);
  const isExcluded = buildExclusionChecker(diff);
  return diff.map((entry) => ({
    ...entry,
    attachFigureIds: !isExcluded(entry) && (entry.action === 'create' || written.has(entry.localId)) ? attachableFigureIds(entry) : [],
  }));
}

// A stored diff value (unknown, may be null) decorated for a response; anything that is not a diff array is returned as it is.
export function decorateStoredDiff(diff: unknown, writtenLocalIds: Iterable<string>): unknown {
  return Array.isArray(diff) ? decorateDiffForRead(diff as WritePlanEntry[], writtenLocalIds) : diff;
}

// An existing ADO item as the review's Compare shows it (Review wizard decision 12). A field ADO did not return is null, never guessed.
export interface ExistingItem {
  id: number;
  title: string | null;
  description: string | null;
  customerId: string | null;
  type: string | null;
  areaPath: string | null;
  parentId: number | null;
  parentTitle: string | null;
}

export interface WriteResult {
  status: string;
  createdCount: number;
  linkedInsteadCount?: number;
  startStateNotes?: string[];
  /** The Write was handed to the write worker; the page follows it on the event stream. */
  queued?: boolean;
  /** The worker found the job no longer in 'writing' and did nothing. */
  skipped?: boolean;
  /** The Write failed; the job is back in 'diff_ready', safe to retry. */
  failed?: boolean;
}

/** Where a confirmed Write runs (BE-016): the write worker, through its queue. Without one (unit tests), confirm() runs the Write itself. */
export interface WriteRunner {
  enqueue(request: WriteRequest): Promise<void>;
  /** Whether the write queue still holds a queued or running Write of this job. Absent: the start-up check cannot tell, and reverts as before. */
  isWriteQueued?(jobId: string): Promise<boolean>;
}

/** What the write worker needs to run a claimed Write. Never the PAT: the worker resolves the user's credential itself. */
export interface WriteRequest {
  jobId: string;
  userId: string;
  selectedLocalIds?: string[];
}

export interface JobDetail {
  fileContext: FileContext | null;
  id: string;
  status: string;
  // Plan S1/S2: the run this page shows (events of older attempts are ignored), the review versions Confirm must name, whether the
  // job is in the work queue yet, and which phases of this attempt have finished.
  attempt: number;
  diffVersion: number;
  destinationVersion: number;
  queued: boolean;
  phasesDone: string[];
  // Plan S4: the phase this attempt has started and not finished ('structure' while the file is read), or null.
  phaseRunning: string | null;
  mode: string;
  dryRunDiff: unknown;
  // Union with `string` is the back-compat seam: a job persisted before
  // the structured-warnings migration still has a literal string[] in its
  // Json? column -- see CollapsibleWarnings.tsx's normalizeWarning for
  // where that legacy shape gets reclassified into a WarningRecord.
  warnings: (WarningRecord | string)[];
  kbCitations: unknown;
  // {filesAvailable, filesCited} | null -- see Job.kbCoverage's schema.prisma
  // comment. null for BASELINE / no-KB runs and historical jobs.
  kbCoverage: { filesAvailable: number; filesCited: number } | null;
  // {figureIndex, figureId, name, caption}[] -- see Job.figureDescriptions'
  // schema.prisma doc comment. Defaults to [] for a historical job (null
  // column), same convention as warnings above. `name` is the document's
  // own figure title (Task 5); a historical job's entries predate this
  // field and will simply have it undefined, read as absent by callers.
  figureDescriptions: { figureIndex: number; figureId: string; name: string | null; caption: string | null; captionStatus?: 'insignificant' | 'vision_failed'; captionReason?: string }[];
  // {tableId, caption}[] -- see Job.tableDescriptions' schema.prisma doc
  // comment. Defaults to [] for a historical job (null column), same
  // convention as figureDescriptions above.
  tableDescriptions: { tableId: string; caption: string }[];
  // Doc-wide figure/table ids the mapping stage judged decorative/
  // irrelevant, or that failed mapping (see Job.excludedFigureIds/
  // excludedTableIds' schema.prisma doc comment). Defaults to [] for a
  // historical job (null column) or a job predating this column, same
  // convention as warnings/figureDescriptions above.
  excludedFigureIds: string[];
  excludedTableIds: string[];
  createdAt: Date;
  areaPath: string;
  // The ADO project this job writes into -- see Job.adoProject's own
  // schema.prisma doc comment. Exposed so the frontend can derive its
  // "team project" display value from the real column instead of
  // re-deriving it from areaPath client-side.
  adoProject: string | null;
  parentWorkItemId: number | null;
  // Real Job columns (schema.prisma) that were fetched here all along
  // (findUnique with no select clause) but silently dropped by this
  // method's own narrow return object -- the frontend's DestinationBar
  // never had a value to render, showing "not set" and "—" regardless of
  // what a job was actually configured with.
  iterationPath: string | null;
  state: string;
  originalFilename: string;
  userId: string | null;
  // Task 4: exposes JobTraceLinkFailure rows so the client can tell a
  // written trace link from a failed one (today TraceLinkChips renders
  // both identically) and offer a retry (POST
  // :id/trace-links/:failureId/retry, retryTraceLinkWrite above). `error`/
  // `createdAt`/`jobId` are omitted -- not needed by the frontend, which
  // only needs this row's own id (to call the retry endpoint) plus enough
  // fields to match it to the trace link it renders.
  traceLinkFailures: { id: string; sourceLocalId: string; sourceAdoId: number; targetAdoId: number; referenceName: string }[];
  // Count of durable CreatedItemMapping rows (see confirm()'s resume
  // support, P4b) -- for a 'diff_ready' job, a nonzero count means a
  // PRIOR confirm() attempt already wrote some items before failing
  // (confirm()'s own catch reverts status to 'diff_ready', see its doc
  // comment). Lets JobDetail show the reviewer what's already written
  // before they click Confirm again, instead of a blind re-submit --
  // same `_count` pattern `list()` above already uses.
  createdItemCount: number;
  // localIds of those same CreatedItemMapping rows: an entry in this list is
  // already in Azure DevOps (resume skips it), so its proposal acceptance and
  // text can no longer change -- setProposalAccepted/editDiffEntry 400 on it,
  // and the client uses this list to lock those controls up front.
  writtenLocalIds: string[];
  // The Azure DevOps id of each written item (from the write's own record), so a written job can show #12000 on its rows. Empty until a write.
  writtenItems: { localId: string; adoId: number }[];
  // Why a failed job failed (null for any other job, and for a job that failed before this was recorded: its cause is then only in the audit trail).
  // How wide the duplicate check looked: this area path only, or the whole project.
  dedupScope: 'area_path' | 'project';
  failedStage: string | null;
  failureClass: string | null;
  failureMessage: string | null;
  // Whether this run reads the file's structure (Job.readsStructure); null before the run starts and for older jobs.
  readsStructure: boolean | null;
  documentOverview: DocumentOverview | null;
  // The field Start chose for the business impact (Job.targetProfile): the review card names it. Null when the job drafts none.
  businessImpactField: { referenceName: string; name: string } | null;
}

type DedupUpsertItem = { itemId: string; text: string; title: string; areaPath: string; typeCategory?: string; customerId?: string | null; parentPath?: string[] };
const DEDUP_REINDEX_CHUNK_SIZE = 200;

// One definition of what a created item contributes to the duplicate index, shared by confirm() and reindexDedup() so they cannot drift.
function buildDedupUpsertItem(
  adoWorkItemId: number,
  entry: { title: string; description: string; type?: string; customerId?: string | null; statement?: string | null },
  areaPath: string,
  parentPath?: string[],
): DedupUpsertItem {
  // `type` is the kind (Epic / Feature / Requirement): a later check compares an item only with items of its own kind. The canonical
  // statement, when the item has one, is what is indexed (a later check compares statements, never trace lines); its Customer ID and
  // section path are kept for the duplicate judge (C4).
  return {
    itemId: String(adoWorkItemId),
    text: entry.statement || entry.description,
    title: entry.title,
    areaPath,
    ...(entry.type ? { typeCategory: entry.type } : {}),
    ...(entry.customerId ? { customerId: entry.customerId } : {}),
    ...(parentPath && parentPath.length > 0 ? { parentPath } : {}),
  };
}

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

// Identifies the text of an item (title and description), so an Undo can tell whether the item was edited since a suggestion was applied.
function textHash(title: string, description: string): string {
  return createHash('sha256').update(`${title}\u0000${description}`).digest('hex');
}

/** The job's scoring background as the argument to pass, or none: spread into the call, so a job without one calls as before. */
function scoringBackgroundOf(fileContext: unknown): string[] {
  const text = (fileContext as { scoringText?: unknown } | null | undefined)?.scoringText;
  return typeof text === 'string' && text ? [text] : [];
}

@Injectable()
export class JobsService implements OnModuleInit, OnModuleDestroy {
  private readonly queue: Queue;
  // How a suggestion compares with its item, remembered so reopening it costs no second model call (process-local: an optimisation, not state).
  private readonly rewriteChecks = new RewriteCheckCache<RewriteComparison>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly mcpClient: McpClient,
    private readonly idempotencyService: IdempotencyService,
    private readonly ingestionClient: IngestionHttpClient,
    redisUrl: string,
    private readonly writeConcurrency: number = 8,
    private readonly customerIdFieldCandidates: string[] = DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES,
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
    private readonly requirementTypeFieldCandidates: string[] = DEFAULT_REQUIREMENT_TYPE_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as requirementTypeFieldCandidates
    // above. Empty by default (see se-coverage-ref-fields.ts's own doc
    // comment) -- so resolveSeCoverageRefField finds no candidate on any
    // org until this is explicitly configured, and seCoverageRef simply
    // never reaches ADO until then.
    private readonly seCoverageRefFieldCandidates: string[] = DEFAULT_SE_COVERAGE_REF_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as above. Absent: delete() leaves the cached results to expire on their own.
    private readonly cachedResults?: { forget(jobId: string): Promise<void> },
    // Trailing, same placement reasoning as requirementTypeFieldCandidates above.
    private readonly disciplineFieldCandidates: string[] = DEFAULT_DISCIPLINE_FIELD_CANDIDATES,
    // Trailing, same placement reasoning as above. Absent: confirm() runs the Write in this process (unit tests).
    private readonly writeRunner?: WriteRunner,
  ) {
    this.queue = logQueueErrors(new Queue('req2ado-pipeline', { connection: { url: redisUrl } as any }), 'req2ado-pipeline');
  }

  /** Publishes a stage for the job's open pages; a failure is logged and swallowed, because the event only informs and must never fail a write. */
  private async publishStageQuietly(id: string, stage: JobStage): Promise<void> {
    try {
      await this.jobEventsPublisher?.publish(id, stage);
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
      console.error(`Publishing ${stage} for job ${id} failed:`, error);
    }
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

  // Per-confirm()-call memo of ado_discover_fields_detailed, keyed by the
  // REAL work-item type name -- introduced so resolveCustomerIdField,
  // resolveSourceRefField, and (Phase 4) the classification field resolver
  // all share ONE ADO round-trip per work-item type instead of one each.
  // Field, not local variable: confirm()'s create phase resolves multiple
  // types concurrently (mapWithConcurrency below), so this must survive
  // across those calls within a single confirm() invocation, not be
  // recreated per call. Cleared implicitly per confirm() invocation since
  // JobsService itself is request-scoped-by-convention here (a fresh
  // Map per call would also work, but every resolver already threads
  // `credential` through per-call, so a per-call Map is simpler to reason
  // about than a field that must remember to reset) -- see confirm()'s own
  // instantiation of this Map at the top of its create phase.
  private async fieldsFor(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]> {
    let pending = fieldsByType.get(workItemType);
    if (!pending) {
      pending = this.mcpClient.discoverFieldsDetailed(workItemType, project, credential);
      fieldsByType.set(workItemType, pending);
    }
    return pending;
  }

  // docs/architecture.md's "Customer ID Field Resolution": verified at
  // runtime against ado_discover_fields_detailed, never hardcoded to
  // System.CustomerId (System.* is ADO's reserved built-in namespace, not
  // custom fields). Candidate priority list is configurable
  // (CUSTOMER_ID_FIELD_CANDIDATES), defaulting to DocGen's real-world
  // discovered naming conventions; each candidate is verified present
  // before use rather than trusted blind. If none match on this work-item
  // type, resolveCustomerIdField itself leaves it off (traceability
  // metadata, not a required field) -- and, since the drop-don't-tag fix,
  // that's the end of it: no System.Tags fallback stamps it anywhere else.
  private async resolveCustomerIdField(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return this.customerIdFieldCandidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as resolveCustomerIdField, for the
  // same reason: there is no persistent, addressable URL for an uploaded source
  // document in this system (no object storage / MinIO exists here), so an ADO
  // Hyperlink relation would point at a URL that doesn't resolve to anything.
  // Appending the reference into System.Description was also rejected -- that
  // would violate BASELINE's verbatim-fidelity contract (the description must
  // be exactly the source text, nothing appended). A dedicated field, set only
  // when the real org actually exposes one, is the only mechanism that is both
  // real and non-destructive. Left off (not a hard failure, and -- since the
  // drop-don't-tag fix -- not a System.Tags fallback either) when no candidate
  // field exists on that work-item type, exactly like Customer ID.
  private async resolveSourceRefField(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const candidates = ['Custom.SourceReference', 'Custom.SourceDocument', 'Custom.TraceabilityRef'];
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return candidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as resolveCustomerIdField/
  // resolveSourceRefField. Candidate list is empty by default (see
  // se-coverage-ref-fields.ts's own doc comment), so this resolves to null
  // on every org until SE_COVERAGE_REF_FIELD_CANDIDATES is explicitly
  // configured -- seCoverageRef stays reviewer-editable in the diff, just
  // never reaches ADO until then. No System.Tags fallback, ever, for this
  // field -- same "drop, don't tag" rule as Customer ID/source ref.
  private async resolveSeCoverageRefField(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<string | null> {
    const availableFields = (await this.fieldsFor(fieldsByType, workItemType, project, credential)).map((f) => f.referenceName);
    return this.seCoverageRefFieldCandidates.find((candidate) => availableFields.includes(candidate)) ?? null;
  }

  // Same runtime-verified resolution pattern as resolveCustomerIdField, but
  // ALSO needs the field's real allowedValues (not just its name) -- this is
  // exactly what ado_discover_fields_detailed (Phase 1) exists for. Unlike
  // Customer ID / source ref, resolving no candidate field here is not the
  // end of the story on its own: resolveClassificationValue below still has
  // to decide, per-Requirement, whether any of its tags actually map to one
  // of the field's real values.
  private async resolveRequirementTypeField(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[] } | null> {
    const fields = await this.fieldsFor(fieldsByType, workItemType, project, credential);
    for (const candidate of this.requirementTypeFieldCandidates) {
      const match = fields.find((f) => f.referenceName === candidate);
      if (match) {
        return { referenceName: match.referenceName, allowedValues: match.allowedValues };
      }
    }
    return null;
  }

  private async resolveDisciplineField(
    fieldsByType: Map<string, Promise<{ referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[]>>,
    workItemType: string,
    project: string,
    credential?: { orgUrl: string; pat: string },
  ): Promise<{ referenceName: string; allowedValues: string[] } | null> {
    const fields = await this.fieldsFor(fieldsByType, workItemType, project, credential);
    for (const candidate of this.disciplineFieldCandidates) {
      const match = fields.find((f) => f.referenceName === candidate);
      if (match) {
        return { referenceName: match.referenceName, allowedValues: match.allowedValues };
      }
    }
    return null;
  }

  // Collapses a Requirement's classification tags (WorkItemNode.tags, up to
  // 11 possible values) into the single value ADO's picklist-constrained
  // field can actually hold. Matched case/whitespace-insensitively against
  // the field's REAL allowedValues (never assumed present verbatim, even
  // for a value this codebase's own REQUIREMENT_TAG_TO_ADO_VALUE table
  // expects to exist) -- an org on a legacy api-version that doesn't honor
  // $expand=allowedValues (Phase 1) simply resolves an empty allowedValues
  // list, which correctly makes every tag "unmappable" there rather than
  // risking an unvalidated write.
  //
  // REQUIREMENT_TAG_PRIORITY decides the winner when more than one of the
  // Requirement's tags maps to a real value (product-owner-confirmed,
  // safety-first order). Returns null when NONE of the Requirement's tags
  // map to anything the org's field actually allows -- the caller (below)
  // is responsible for warning in that case, not this pure function.
  private static resolveClassificationValue(tags: string[], allowedValues: string[]): string | null {
    const normalizedAllowed = new Map(allowedValues.map((value) => [value.toLowerCase().trim(), value]));
    for (const tag of REQUIREMENT_TAG_PRIORITY) {
      if (!tags.includes(tag)) continue;
      const mapped = REQUIREMENT_TAG_TO_ADO_VALUE[tag];
      const real = mapped ? normalizedAllowed.get(mapped.toLowerCase()) : undefined;
      if (real !== undefined) {
        return real;
      }
    }
    return null;
  }

  // A Requirement Type the file itself states, as one of the field's real allowed values (compared case/whitespace-insensitively, written
  // in the picklist's own spelling); null when the picklist has no such value.
  private static resolveStatedValue(stated: string, allowedValues: string[]): string | null {
    const wanted = stated.toLowerCase().trim().replace(/\s+/g, ' ');
    return allowedValues.find((value) => value.toLowerCase().trim().replace(/\s+/g, ' ') === wanted) ?? null;
  }

  // The tags the file states for an item, as ADO's System.Tags value: trimmed, without the separators ADO would split a tag on, without
  // duplicates (ADO compares tags case-insensitively), joined with "; ". Empty when nothing is left.
  static systemTagsValue(fileTags: string[]): string {
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const raw of fileTags) {
      const tag = raw.replace(/[;,]/g, ' ').replace(/\s+/g, ' ').trim();
      if (tag && !seen.has(tag.toLowerCase())) {
        seen.add(tag.toLowerCase());
        tags.push(tag);
      }
    }
    return tags.join('; ');
  }

  private static formatSourceRef(sourceRef: {
    documentPath: string;
    startOffset: number;
    endOffset: number;
    page: number | null;
  }): string {
    const range = `${sourceRef.startOffset}-${sourceRef.endOffset}`;
    return sourceRef.page !== null
      ? `${sourceRef.documentPath}#page=${sourceRef.page}&offset=${range}`
      : `${sourceRef.documentPath}#offset=${range}`;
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

  // SWEEP.md 8a -- the one optimistic-concurrency guard shared by all five
  // dryRunDiff mutation endpoints (setDiffEntryExcluded, editDiffEntry,
  // rescoreDiffEntry, addDiffEntry, moveDiffEntry). Each of them previously
  // did findUnique -> mutate the array in JS -> update({ where: { id } }),
  // so two clients editing DIFFERENT nodes both read the same array, each
  // wrote back their own full copy, and the later write silently discarded
  // the earlier one -- with both callers getting a 200. The conditional
  // updateMany below closes that window the same way confirm()'s atomic
  // status claim does: the where-clause is evaluated by Postgres as part of
  // the single UPDATE, so a write whose read is already stale matches zero
  // rows instead of clobbering.
  //
  // On count === 0 this RE-READS and RE-APPLIES rather than 409ing the
  // caller. These five mutations are per-node and disjoint, so the
  // overwhelmingly common collision -- two clients on two different nodes,
  // the exact scenario the SWEEP item names -- has no semantic conflict at
  // all and both edits genuinely should land. That is also already the
  // product's stated policy: JobDetail.tsx's handleBulkExclude serializes
  // its calls precisely so every edit lands (see its own comment), and none
  // of the frontend's diff-mutation handlers branch on status code, so a
  // 409 would surface as an indistinguishable generic toast and force the
  // user to redo the edit by hand. Same-node collisions still resolve
  // last-writer-wins after the retry, exactly as they do today -- so this
  // strictly dominates the previous behavior and makes no case worse.
  //
  // CONTRACT: `mutate` may be called more than once. It MUST be a pure
  // re-derivation from the `diff`/`job` it is handed on that attempt --
  // never a closure over a previous attempt's array, and never carrying an
  // external side effect. rescoreDiffEntry's ingestion /score-item call is
  // deliberately hoisted OUT of its mutator for exactly this reason (an
  // LLM call re-run per retry would re-bill and could persist a different
  // score depending on retry luck). A validation throw from `mutate` is
  // final and stops retrying, which is correct: it was evaluated against a
  // freshly-read array.
  private async mutateDiffVersioned(
    id: string,
    mutate: (diff: DryRunDiffEntry[], job: Job) => DryRunDiffEntry[],
  ): Promise<DryRunDiffEntry[]> {
    for (let attempt = 1; attempt <= DIFF_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const job = await this.prisma.job.findUnique({ where: { id } });
      if (!job) throw new NotFoundException(`Job ${id} not found`);
      if (job.status !== 'diff_ready') {
        throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      }
      const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
      // Copied first: a mutator may change the entries it was given.
      const before = structuredClone(diff);
      const next = mutate(diff, job);
      const written = await this.saveReviewed(job, {
        // `status: 'diff_ready'` belongs on the WRITE, not just on the read
        // above: the read is check-then-act, so without it a mutation whose
        // read happened before confirm() atomically claimed status:'writing'
        // could still match on diffVersion alone and clobber confirm()'s
        // post-ADO dryRunDiff refresh (which deliberately does NOT bump
        // diffVersion -- see schema.prisma's diffVersion comment) with a
        // stale array. On count === 0 the retry loop re-reads, sees the new
        // status, and throws the not-diff-editable ConflictException.
        where: { id, status: 'diff_ready', diffVersion: job.diffVersion },
        data: { dryRunDiff: next as any, diffVersion: { increment: 1 } },
      }, () => reviewChanges({ diff: before }, { diff: next }));
      if (written.count === 1) return next;
    }
    throw new ConflictException(
      `Job ${id}'s review tree was changed by another request while this edit was being applied -- please retry.`,
    );
  }

  // A versioned save of the review, with what it changed written to the review record in the same transaction: no unrecorded decisions.
  // Without a signed-in person (the workers) or a change to record, it is the plain guarded update.
  private async saveReviewed(
    job: Job,
    args: Prisma.JobUpdateManyArgs,
    events: () => ReviewEvent[],
  ): Promise<{ count: number }> {
    const actor = reviewActor.getStore();
    const rows = actor ? reviewRows(job, actor, events()) : [];
    if (rows.length === 0) return this.prisma.job.updateMany(args);
    return this.prisma.$transaction(async (tx) => {
      const written = await tx.job.updateMany(args);
      if (written.count === 1) await tx.reviewLog.createMany({ data: rows });
      return written;
    });
  }

  // mutateDiffVersioned over the review tree AND the warnings, for a decision that changes both (a figure attached to an item changes its
  // record and the item): both columns in one write under the same version/status guard, the version bumped once, so neither can be left
  // half-done. The same rules hold: `mutate` is pure and may run up to three times on fresh reads; a throw from it is final. Public for the review-decisions service.
  async mutateJobStateVersioned(
    id: string,
    mutate: (state: { diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] }, job: Job) => { diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] },
  ): Promise<{ diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] }> {
    for (let attempt = 1; attempt <= DIFF_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const job = await this.prisma.job.findUnique({ where: { id } });
      if (!job) throw new NotFoundException(`Job ${id} not found`);
      if (job.status !== 'diff_ready') {
        throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      }
      const state = { diff: (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [], warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [] };
      const before = structuredClone(state);
      const next = mutate(state, job);
      const written = await this.saveReviewed(job, {
        // status on the write, not only the read: see mutateDiffVersioned.
        where: { id, status: 'diff_ready', diffVersion: job.diffVersion },
        data: { dryRunDiff: next.diff as any, warnings: next.warnings as any, diffVersion: { increment: 1 } },
      }, () => reviewChanges(before, next));
      if (written.count === 1) return next;
    }
    throw new ConflictException(
      `Job ${id}'s review tree was changed by another request while this edit was being applied -- please retry.`,
    );
  }

  // An entry with a CreatedItemMapping row is already in Azure DevOps (a
  // failed confirm() wrote it before failing) and resume skips it, so a change
  // to its stored proposal acceptance or text would never reach ADO. Read
  // BEFORE mutateDiffVersioned because its mutator is synchronous and may run
  // more than once. Mapping rows only appear while status is 'writing', so a
  // stale read needs a whole confirm to claim, write and fail inside the
  // few milliseconds between this read and the versioned write (narrow; the
  // harm is an edit that never reaches ADO, not corrupted data).
  private async assertNotWritten(id: string, localId: string): Promise<void> {
    const mapping = await this.prisma.createdItemMapping.findUnique({
      where: { jobId_localId: { jobId: id, localId } },
    });
    if (mapping) throw new BadRequestException(alreadyWrittenMessage(localId));
  }

  // assertNotWritten for a decision about many items: one query for all their mappings, never one per item. Refuses the whole decision when
  // any item was written, naming the first written one in the order the caller listed them. Public for the review-decisions service.
  async assertNoneWritten(id: string, localIds: string[]): Promise<void> {
    const unique = [...new Set(localIds)];
    if (unique.length === 0) return;
    const mappings = await this.prisma.createdItemMapping.findMany({
      where: { jobId: id, localId: { in: unique } },
      select: { localId: true },
    });
    if (mappings.length === 0) return;
    const written = new Set(mappings.map((mapping) => mapping.localId));
    const first = unique.find((localId) => written.has(localId)) as string;
    throw new BadRequestException(alreadyWrittenMessage(first));
  }

  // Undoing a split removes the second part and restores the whole text, so neither part may be in Azure DevOps already: after a write
  // that failed halfway, the retry would create the second requirement again.
  async assertSplitUnwritten(id: string, localId: string): Promise<void> {
    const job = await this.prisma.job.findUnique({ where: { id }, select: { dryRunDiff: true } });
    const entries = (job?.dryRunDiff as unknown as { localId: string; splitUndo?: { addedLocalId: string } }[] | null) ?? [];
    const added = entries.find((entry) => entry.localId === localId)?.splitUndo?.addedLocalId;
    await this.assertNoneWritten(id, added ? [localId, added] : [localId]);
  }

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
      const field = await this.resolveCustomerIdField(new Map(), categories[type] ?? type, project, credential);
      if (field === null) return;
      ids = await this.mcpClient.queryIds({ [field]: value }, project, credential);
    } catch (error) {
      // eslint-disable-next-line no-console -- operational visibility; the caller gets a plain refusal
      console.error(`Customer ID check for a split of job ${id} failed:`, error);
      throw new ServiceUnavailableException(`Could not check Azure DevOps for ${value}, so nothing was split. Try again.`);
    }
    if (ids.length > 0) throw new ConflictException(`${value} is already in Azure DevOps (#${ids[0]}), so it cannot be given to a new item`);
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

  async setDiffEntryExcluded(id: string, localId: string, excluded: boolean): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => excludeEntries(diff, [localId], excluded));
  }

  // "Create as new item" on a skipped near-duplicate: the item becomes a plain create that remembers what it matched, so the choice can be
  // undone. The existing item is never touched. `relateToExisting` adds a Related link to it, kept as a resolved trace link on the entry so the
  // write, its retries and the write preview treat it like every other link; `linkTree: false` leaves the new item out of this job's
  // parent/child links (see selectEntriesToLink).
  async overrideDuplicate(id: string, localId: string, options: { linkTree: boolean; relateToExisting: boolean }): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    const updated = await this.mutateDiffVersioned(id, (diff) => overrideDuplicates(diff, [localId], options));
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
    for (const localId of unique) await this.assertNotWritten(id, localId);
    let changed = 0;
    const dryRunDiff = await this.mutateDiffVersioned(id, (diff) => {
      const result = setSkipApproval(diff, unique, approved);
      changed = result.changed;
      return result.diff;
    });
    // The decision log learns what the reviewer chose (best-effort: never fails the action).
    await setReviewerOutcomes(this.prisma, id, approved ? { keptSkipped: unique } : { undone: unique });
    return { dryRunDiff, changed };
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

  // The reviewer's choice among the existing items that carry a customer code a row names (customer-links.ts): the items to link, or none.
  // A code several items carry blocks the write until it is chosen (write-gate.ts); the choice can be made again until the write.
  async chooseCustomerLink(id: string, localId: string, code: string, adoIds: number[]): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => chooseCustomerLinks(diff, [{ localId, code, adoIds }]));
  }

  // The reviewer's opt-in to fill an existing item's empty Customer ID (owner decision 2026-12-17): the value to write, or null to take it back.
  // Only an item that already exists can be filled, and only where the project has a Customer ID field. It is written at the write, and only if
  // the field is still empty then.
  async setCustomerIdFill(id: string, localId: string, value: string | null): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    const trimmed = value === null ? null : value.trim();
    if (trimmed !== null && (trimmed === '' || trimmed.length > 255)) throw new BadRequestException('the Customer ID to write must be 1 to 255 characters');
    return this.mutateDiffVersioned(id, (diff) => {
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
    await this.assertNotWritten(id, localId);
    const updated = await this.mutateDiffVersioned(id, (diff) => undoOverrides(diff, [localId]));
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
      await this.assertNotWritten(id, targetLocalId);
    }
    for (let attempt = 1; attempt <= DIFF_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const job = await this.prisma.job.findUnique({ where: { id } });
      if (!job) throw new NotFoundException(`Job ${id} not found`);
      if (job.status !== 'diff_ready') throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      const state = { diff: (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [], warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [] };
      const before = structuredClone(state);
      const { warnings: nextWarnings, diff } = resolveAssets(
        state,
        [{ assetId, decision, targetLocalId }],
        { jobId: id },
      );
      const written = await this.saveReviewed(job, {
        where: { id, status: 'diff_ready', diffVersion: job.diffVersion },
        data: { warnings: nextWarnings as any, dryRunDiff: diff as any, diffVersion: { increment: 1 } },
      }, () => reviewChanges(before, { diff, warnings: nextWarnings }));
      if (written.count === 1) return { warnings: nextWarnings, dryRunDiff: diff };
    }
    throw new ConflictException(`Job ${id}'s review tree was changed by another request while this edit was being applied -- please retry.`);
  }

  async moveFigure(id: string, sourceLocalId: string, figureId: string, targetLocalId: string | null): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, sourceLocalId);
    if (targetLocalId !== null) await this.assertNotWritten(id, targetLocalId);
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
  }

  // A table the reading attached to one item, moved by the reviewer to another (and back, the same way): its id, and its exact HTML in the
  // written description, go with it, so what Azure DevOps receives follows the decision. Only items this job creates take a table.
  async moveTable(id: string, sourceLocalId: string, tableId: string, targetLocalId: string): Promise<DryRunDiffEntry[]> {
    if (targetLocalId === sourceLocalId) throw new BadRequestException('the table is already on this entry');
    await this.assertNotWritten(id, sourceLocalId);
    await this.assertNotWritten(id, targetLocalId);
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
  }

  // The review gate for a generated section (proposed acceptance criteria): it reaches ADO only while accepted, and the default is not
  // written. Only a criteria proposal on an entry confirm() would create can be accepted -- a needs-input note is informational.
  async setProposalAccepted(id: string, localId: string, accepted: boolean): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
      const index = diff.findIndex((entry) => entry.localId === localId);
      if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      const entry = diff[index];
      if (!entry.proposal) throw new BadRequestException('this entry has no proposal');
      if (entry.proposal.kind !== 'criteria') throw new BadRequestException('only a criteria proposal can be accepted');
      if (entry.action !== 'create') throw new BadRequestException('only a create entry is written, so only it can accept a proposal');
      diff[index] = { ...entry, proposalAccepted: accepted };
      return diff;
    });
  }

  /**
   * The reviewer's decision on an entry's business impact: `text` replaces the drafted text (marking it edited; an empty text removes the
   * draft and withdraws it), `accepted` decides whether confirm() writes it. Create entries only -- only they are written -- and only an
   * entry that has an impact.
   */
  async setImpact(id: string, localId: string, change: { text?: string; accepted?: boolean }): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
  }

  // "To be discussed": parks a proposed rewrite for the work item's ADO Discussion (written by confirm() as System.History). The entry's
  // own title/description stay as extracted, so no quality-stale/proposal side effects. Create entries only -- only they are written.
  async addDiscussionEntry(
    id: string,
    localId: string,
    entry: { proposedTitle?: string; proposedDescription?: string },
  ): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
  }

  async removeDiscussionEntry(id: string, localId: string, entryId: string): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
      const index = diff.findIndex((e) => e.localId === localId);
      if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      const existing = diff[index].discussion ?? [];
      if (!existing.some((d) => d.id === entryId)) throw new NotFoundException(`Discussion entry ${entryId} not found`);
      diff[index] = { ...diff[index], discussion: existing.filter((d) => d.id !== entryId) };
      return diff;
    });
  }

  // Advisory "I've checked these" flag, set in bulk so marking 80 items is
  // one request and one version bump instead of 80 racing read-modify-writes.
  // Never read by confirm() -- see DryRunDiffEntry.reviewed.
  async setDiffEntriesReviewed(id: string, localIds: string[], reviewed: boolean): Promise<DryRunDiffEntry[]> {
    return this.mutateDiffVersioned(id, (diff) => setReviewed(diff, localIds, reviewed));
  }

  // Re-runs ONE failed optional enhancement pass for a few of the items its
  // warning lists, so a handful of failures doesn't need a whole-job
  // resubmit. The caller sends the ids (a batch at a time) and loops; the
  // server never runs minutes of LLM work inside one request.
  //
  // Same shape as rescoreDiffEntry: the LLM call sits OUTSIDE the version-
  // guarded write (it costs money and can answer differently per call, so a
  // write retry must never re-run it), and the write re-checks, against the
  // freshly-read array, that each item is still the one that was sent --
  // never overwriting an edit made while the call was in flight.
  async retryEnhancement(
    id: string,
    input: { kind: string; pass: EnhancementPass; localIds: string[] },
  ): Promise<{
    dryRunDiff: DryRunDiffEntry[];
    warnings: (WarningRecord | string)[];
    enhanced: string[];
    failed: string[];
    skipped: string[];
  }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') {
      throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    }
    const isMatching = (warning: WarningRecord | string): warning is WarningRecord =>
      typeof warning !== 'string' && warning.kind === input.kind && warning.detail?.pass === input.pass;
    const listed = new Set(
      ((job.warnings as (WarningRecord | string)[] | null) ?? []).filter(isMatching).flatMap((w) => w.nodeIds),
    );
    if (listed.size === 0) {
      throw new NotFoundException(`No ${input.kind} warning for the ${input.pass} pass on job ${id}`);
    }
    const notListed = input.localIds.filter((localId) => !listed.has(localId));
    if (notListed.length > 0) {
      throw new BadRequestException(`Not part of this warning: ${notListed.slice(0, 5).join(', ')}`);
    }
    // An entry already written to ADO is skipped by resume, so a rewritten title/description would
    // only change the preview (see assertNotWritten).
    const written = await this.prisma.createdItemMapping.findMany({
      where: { jobId: id, localId: { in: input.localIds } },
      select: { localId: true },
    });
    if (written.length > 0) {
      throw new BadRequestException(
        `Diff entry ${written.slice(0, 5).map((row) => row.localId).join(', ')} was already written to Azure DevOps by an earlier attempt, so it can no longer change`,
      );
    }

    // Phase 1: what to send. Excluded items are left alone (their text won't
    // reach ADO), as is anything that isn't a plain proposed item.
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const parentChain = (entry: DryRunDiffEntry): string => {
      const titles: string[] = [];
      const seen = new Set<string>();
      let current = entry.parentLocalId;
      while (current && !seen.has(current)) {
        seen.add(current);
        const ancestor = byId.get(current);
        if (!ancestor) break;
        titles.push(ancestor.title);
        current = ancestor.parentLocalId;
      }
      return titles.reverse().join(' > ');
    };
    // parent_summary is written from everything underneath a node, so it needs the tree: the titles
    // and descriptions of every descendant Requirement (however deep) and the titles of the direct
    // children (the proposed title is checked against them). Excluded entries are not part of what
    // will be written, so they are not part of what the summary is about either.
    const childrenOf = new Map<string, DryRunDiffEntry[]>();
    for (const candidate of diff) {
      if (candidate.parentLocalId && !candidate.excluded) {
        const siblings = childrenOf.get(candidate.parentLocalId) ?? [];
        siblings.push(candidate);
        childrenOf.set(candidate.parentLocalId, siblings);
      }
    }
    const descendantRequirements = (entry: DryRunDiffEntry): DryRunDiffEntry[] => {
      const found: DryRunDiffEntry[] = [];
      const seen = new Set<string>([entry.localId]);
      const stack = [...(childrenOf.get(entry.localId) ?? [])];
      while (stack.length > 0) {
        const next = stack.pop()!;
        if (seen.has(next.localId)) continue;
        seen.add(next.localId);
        if (next.type === 'Requirement') found.push(next);
        stack.push(...(childrenOf.get(next.localId) ?? []));
      }
      return found.sort((x, y) => diff.indexOf(x) - diff.indexOf(y));
    };
    const isParentPass = input.pass === 'parent_summary';
    // The "With AI review" suggestion passes (owner, 2026-12-23): the answer is offered as the item's pending suggestion, the same slot
    // the run fills (dry-run.service fileReadFieldsOf); the item's own text is never changed. Same items the run offers one for
    // (ingestion suggestions.write_suggestions): a summary for an Epic/Feature with no description and requirements underneath; a
    // rewrite of a Requirement's statement (its first paragraph), the trace after it kept.
    const isSuggestionPass = input.pass === 'summary_suggestions' || input.pass === 'wording_suggestions';
    const firstParagraph = (text: string) => text.split('\n\n', 1)[0];
    // What each item was written from, so a result is only applied if that text is still what is on the
    // item (leaf passes: the description; parent_summary: the title).
    const sentText = new Map<string, string>();
    const skipped: string[] = [];
    const items: {
      id: string;
      text: string;
      type: string;
      context: string;
      requirement_titles?: string[];
      requirement_descriptions?: string[];
      child_titles?: string[];
    }[] = [];
    for (const localId of input.localIds) {
      const entry = byId.get(localId);
      if (!entry || entry.action !== 'create' || entry.excluded || entry.isManual) {
        skipped.push(localId);
        continue;
      }
      if (input.pass === 'summary_suggestions') {
        const requirements = entry.type === 'Epic' || entry.type === 'Feature' ? descendantRequirements(entry) : [];
        if (requirements.length === 0 || entry.description.trim() !== '') {
          skipped.push(localId);
          continue;
        }
        sentText.set(localId, entry.title);
        items.push({
          id: localId,
          text: entry.title,
          type: entry.type,
          context: parentChain(entry),
          requirement_titles: requirements.map((requirement) => requirement.title),
          requirement_descriptions: requirements.map((requirement) => firstParagraph(requirement.description)),
        });
        continue;
      }
      if (input.pass === 'wording_suggestions') {
        if (entry.type !== 'Requirement' || !entry.description.trim()) {
          skipped.push(localId);
          continue;
        }
        sentText.set(localId, entry.description);
        items.push({ id: localId, text: firstParagraph(entry.description), type: entry.type, context: parentChain(entry) });
        continue;
      }
      if (isParentPass) {
        if (entry.type !== 'Epic' && entry.type !== 'Feature') {
          skipped.push(localId);
          continue;
        }
        const requirements = descendantRequirements(entry);
        if (requirements.length === 0) {
          skipped.push(localId); // nothing underneath to summarise
          continue;
        }
        sentText.set(localId, entry.title);
        items.push({
          id: localId,
          text: entry.title,
          type: entry.type,
          context: parentChain(entry),
          requirement_titles: requirements.map((requirement) => requirement.title),
          requirement_descriptions: requirements.map((requirement) => requirement.description),
          child_titles: (childrenOf.get(localId) ?? []).map((child) => child.title),
        });
        continue;
      }
      sentText.set(localId, entry.description);
      items.push({ id: localId, text: entry.description, type: entry.type, context: parentChain(entry) });
    }
    if (items.length === 0) {
      return { dryRunDiff: diff, warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [], enhanced: [], failed: [], skipped };
    }

    // Phase 2: the model call, once.
    let outcome: Awaited<ReturnType<IngestionHttpClient['enhanceItems']>>;
    try {
      outcome = await this.ingestionClient.enhanceItems(input.pass, items, job.userId ?? undefined, job.model ?? undefined);
    } catch (err) {
      if (err instanceof IngestionHttpError) throw new BadGatewayException(err.message);
      throw err;
    }

    // Phase 3: apply under the version/status guard. A pure re-derivation
    // from what it reads on each attempt -- the results above are fixed.
    const passLabel = {
      title_tag: 'title/tag',
      synthesis: 'text synthesis',
      parent_summary: 'parent title/description',
      summary_suggestions: 'summary suggestion',
      wording_suggestions: 'wording suggestion',
    }[input.pass];
    for (let attempt = 1; attempt <= DIFF_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const fresh = await this.prisma.job.findUnique({ where: { id } });
      if (!fresh) throw new NotFoundException(`Job ${id} not found`);
      if (fresh.status !== 'diff_ready') {
        throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      }
      const freshDiff = ((fresh.dryRunDiff as unknown as DryRunDiffEntry[]) ?? []).map((entry) => ({ ...entry }));
      const enhanced: string[] = [];
      const changedSince: string[] = [];
      for (const entry of freshDiff) {
        const result = outcome.results[entry.localId];
        if (!result || !sentText.has(entry.localId)) continue;
        const sentFrom = isParentPass || input.pass === 'summary_suggestions' ? entry.title : entry.description;
        // A suggestion the reviewer has not decided yet (the assistant's, or an earlier one) is never replaced.
        if (entry.excluded || sentFrom !== sentText.get(entry.localId) || (isSuggestionPass && entry.suggestion?.decision === 'pending')) {
          changedSince.push(entry.localId);
          continue;
        }
        if (isSuggestionPass) {
          if (!result.descriptionSuggestion) continue;
          const trace = input.pass === 'wording_suggestions' && entry.description.includes('\n\n') ? entry.description.slice(entry.description.indexOf('\n\n') + 2) : '';
          entry.suggestion = {
            id: `ai-review-${entry.localId}`,
            proposedTitle: null,
            proposedDescription: trace ? `${result.descriptionSuggestion}\n\n${trace}` : result.descriptionSuggestion,
            decision: 'pending',
            createdAt: new Date().toISOString(),
            origin: 'ai_review',
          };
          enhanced.push(entry.localId);
          continue;
        }
        if (result.title) entry.title = result.title;
        // Tags are a Requirement-only attribute everywhere else (editDiffEntry,
        // confirm()), so never set them on an Epic/Feature.
        if (result.tags && entry.type === 'Requirement') entry.tags = result.tags;
        if (isParentPass && result.description && !(entry.tableIds && entry.tableIds.length > 0)) {
          // A node that folded a table has that table's HTML inside its description; replacing the
          // description with the summary would drop it while `tableIds` keeps pointing at content that
          // is no longer there (the "chip with zero content" the ingestion pass already guards). Such a
          // node gets the new title only.
          entry.description = result.description;
          if (entry.proposalAccepted) entry.proposalAccepted = false; // the criteria were proposed for the old text
          if (result.groundingScore != null) entry.groundingScore = result.groundingScore;
          // The score (if any) judged the OLD text -- same stale marking as a manual edit.
          if (JobsService.wasGraded(entry)) entry.qualityStale = true;
        }
        if (input.pass === 'synthesis' && result.description) {
          entry.description = result.description;
          if (entry.proposalAccepted) entry.proposalAccepted = false; // the criteria were proposed for the old text
          if (result.groundingScore != null) entry.groundingScore = result.groundingScore;
          // The score (if any) judged the OLD text -- same stale marking as a manual edit.
          if (JobsService.wasGraded(entry)) entry.qualityStale = true;
        }
        enhanced.push(entry.localId);
      }
      const done = new Set(enhanced);
      const freshWarnings = (fresh.warnings as (WarningRecord | string)[] | null) ?? [];
      const nextWarnings: (WarningRecord | string)[] = [];
      for (const warning of freshWarnings) {
        if (!isMatching(warning)) {
          nextWarnings.push(warning);
          continue;
        }
        const remaining = warning.nodeIds.filter((localId) => !done.has(localId));
        if (remaining.length === 0) continue;
        if (remaining.length === warning.nodeIds.length) {
          nextWarnings.push(warning);
          continue;
        }
        nextWarnings.push({
          ...warning,
          nodeIds: remaining,
          raw:
            input.kind === 'enhancement_call_failed'
              ? `The ${passLabel} enhancement call failed for ${remaining.length} item(s) -- those kept their existing text.`
              : `The ${passLabel} enhancement response omitted ${remaining.length} item(s) -- those kept their existing text.`,
        });
      }
      const written = await this.prisma.job.updateMany({
        where: { id, status: 'diff_ready', diffVersion: fresh.diffVersion },
        data: { dryRunDiff: freshDiff as any, warnings: nextWarnings as any, diffVersion: { increment: 1 } },
      });
      if (written.count === 1) {
        const attemptedFailed = items.map((item) => item.id).filter((localId) => !done.has(localId) && !changedSince.includes(localId));
        return {
          dryRunDiff: freshDiff,
          warnings: nextWarnings,
          enhanced,
          failed: attemptedFailed,
          skipped: [...skipped, ...changedSince],
        };
      }
    }
    throw new ConflictException(
      `Job ${id}'s review tree was changed by another request while this retry was being applied -- please retry.`,
    );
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
    for (let attempt = 1; attempt <= DIFF_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const job = await this.prisma.job.findUnique({ where: { id } });
      if (!job) throw new NotFoundException(`Job ${id} not found`);
      if (job.status !== 'diff_ready') {
        throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      }
      const warnings = (job.warnings as (WarningRecord | string)[] | null) ?? [];
      const before = structuredClone(warnings);
      const { warnings: next, changedRecords, changedNodeIds } = acknowledgeRecords(warnings, input, { jobId: id });
      const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
      const written = await this.saveReviewed(job, {
        where: { id, status: 'diff_ready', diffVersion: job.diffVersion },
        data: { warnings: next as any, diffVersion: { increment: 1 } },
      }, () => reviewChanges({ diff, warnings: before }, { diff, warnings: next }));
      if (written.count === 1) {
        if (changedRecords > 0) {
          if (ACKNOWLEDGE_ONLY_KINDS.has(input.kind)) await this.auditAcknowledgement(id, input.kind, input.acknowledged, changedRecords);
          else await this.auditCountedAcceptance(id, input.kind, input.acknowledged, changedNodeIds.length || changedRecords);
        }
        return next;
      }
    }
    throw new ConflictException(
      `Job ${id}'s warnings were changed by another request while this edit was being applied -- please retry.`,
    );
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
    const targetIds = patch.localIds ? new Set(patch.localIds) : null;
    return this.mutateDiffVersioned(id, (diff) => {
      const isExcluded = buildExclusionChecker(diff);
      return diff.map((entry) => {
        if (entry.type !== 'Requirement' || entry.action !== 'create') return entry;
        if (writtenSet.has(entry.localId)) return entry;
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
    });
  }

  async editDiffEntry(
    id: string,
    localId: string,
    patch: {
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
    },
  ): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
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
      // actually graded before (JobsService.wasGraded) -- an Epic/Feature or
      // never-scored Requirement has nothing to go stale.
      const descriptionChanged =
        definedPatch.description !== undefined && definedPatch.description !== diff[index].description;
      const staleness = descriptionChanged && JobsService.wasGraded(diff[index]) ? { qualityStale: true } : {};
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
    });
  }

  // CR-7d rescore: re-judges ONE Requirement entry's CURRENT description
  // (post-edit) via ingestion's /score-item -- passes a forced rubric (see
  // resolveCategoryChecklist below) so a category-by-category delta is a
  // like-for-like comparison, not two different rubrics (see
  // IngestionHttpClient.scoreItem's own docstring). Throws (never silently
  // no-ops) on ingestion failure -- the caller (frontend) is responsible for
  // reverting its own optimistic "Re-checking" UI state back to Stale; this
  // method never writes a fabricated fresh score on failure.
  async rescoreDiffEntry(id: string, localId: string): Promise<DryRunDiffEntry[]> {
    // SWEEP.md 8a: this read is deliberately NOT the version-guarded one.
    // It exists only to validate the request and gather the LLM call's
    // context (userId/model/category checklist) -- i.e. to decide whether
    // to spend an ingestion /score-item call at all. The guarded read
    // happens inside mutateDiffVersioned below, and every check made here
    // is re-made there against the freshly-read array. The LLM call must
    // sit OUTSIDE the retried region: it costs money, takes seconds, and
    // can return a different score per invocation, so re-running it per
    // retry would make the persisted number depend on retry luck.
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') {
      throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    }
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const index = diff.findIndex((entry) => entry.localId === localId);
    if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (diff[index].action !== 'create') {
      throw new BadRequestException('only create entries can be rescored');
    }
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('only Requirement entries can be rescored');
    }
    // DESIGN.md §11.4.4 flags persisting the document-wide category_checklist
    // (resolved once at ingestion from the highest-similarity KB citation,
    // llm_leveling.py:1708-1714) as a prerequisite -- without it, a rescore
    // could come back with different categoryScores KEYS, comparing two
    // different rubrics. A same-job sibling Requirement's own already-
    // persisted qualityCategoryScores achieves the identical guarantee
    // without a new column: _score_all_requirements resolves ONE checklist
    // per whole-document scoring pass and applies it to every Requirement
    // node in that pass, so any sibling that scored successfully carries the
    // SAME key set this job actually used. Falls back to this entry's own
    // keys first (the common case), then any scored sibling's (this entry's
    // own scoring entry failed to parse but the document-wide pass still
    // succeeded for others), then null (scoring failed for the whole
    // document -- nothing to reuse either way, same failure mode a
    // persisted-but-never-written column would also hit).
    const categoryChecklist = this.resolveCategoryChecklist(diff, index);
    // A checklist with no quality category (only the completeness gate, which every checklist carries) has no score to compute: the
    // overall score is the mean of the quality categories. Said as such, before any model call, instead of a failed rescore.
    const noQualityCategories = (keys: string[] | null | undefined): boolean =>
      Array.isArray(keys) && keys.length > 0 && keys.every((key) => key === 'completeness_as_requirement');
    if (noQualityCategories(categoryChecklist)) throw JobsService.noQualityCategoriesError();
    // The exact text the LLM is about to judge. Re-checked against the
    // freshly-read array inside the mutator below: the /score-item call takes
    // seconds, and a concurrent editDiffEntry landing in that window would
    // otherwise have this score written against text it never saw, with
    // qualityStale: false -- laundering a stale number as fresh, the very
    // thing DESIGN.md §11.4.4 forbids.
    const scoredDescription = diff[index].description;
    let result: {
      qualityScore: number | null;
      qualityIssues: string[];
      qualityCategoryScores: Record<string, number> | null;
      qualityCategoryStatus: QualityCategoryStatus | null;
      qualityConfidence: string | null;
      qualityChecks?: QualityCheckResult[] | null;
      qualityCategoryWeights?: Record<string, number> | null;
      qualityFailedCategories?: string[] | null;
    };
    try {
      result = await this.ingestionClient.scoreItem(
        scoredDescription,
        categoryChecklist,
        job.userId ?? undefined,
        job.model ?? undefined,
        // The model grades the item with its parents and children, as the job did (owner rule, 2026-12-16).
        itemRelatives(diff, localId),
        // ...and with the same background about the file, when the job has one.
        ...scoringBackgroundOf(job.fileContext),
      );
    } catch (err) {
      // Preserve the real reason (a real ingestion 5xx/timeout/etc.) instead
      // of letting a bare IngestionHttpError reach NestJS's default filter,
      // which would mask it behind a generic, undiagnosable 500 -- this
      // route is the first diff-mutation route with an inline external HTTP
      // dependency in its request/response cycle, so this gap was never hit
      // by editDiffEntry/addDiffEntry (pure DB/array operations, nothing to
      // fail this way).
      if (err instanceof IngestionHttpError) {
        throw new BadGatewayException({
          statusCode: 502,
          message: err.message,
          error: 'Bad Gateway',
          ...(err.traceback ? { upstreamTraceback: err.traceback } : {}),
        });
      }
      throw err;
    }
    // A 200 response with quality_score: null is a REAL, documented outcome
    // (score_single_requirement_text returns it whenever the LLM response
    // is missing/malformed for this one item -- the exact same tolerant-
    // parse path the batch scorer already warns on) -- not a network
    // failure, but still a failed rescore from this entry's point of view.
    // Writing it through unconditionally would silently destroy the last
    // real score and clear qualityStale, directly violating DESIGN.md
    // §11.4.4: "a failed rescore must never launder a stale number into a
    // fresh-looking one." Throw instead so the caller's existing
    // catch-and-revert-to-Stale path (NodeDetailPanel.tsx's
    // handleRescoreClick) handles this exactly like any other failure --
    // the entry (and its qualityStale flag) stays untouched.
    // A check-graded answer with no graded category (pending in ADO, reviewer, not judged) has no overall number by design: its check
    // results are the fresh judgment, so it is stored like any other.
    if (result.qualityScore == null && result.qualityChecks == null) {
      if (noQualityCategories(Object.keys(result.qualityCategoryScores ?? {}))) throw JobsService.noQualityCategoriesError();
      throw new BadGatewayException('Rescore did not return a usable score -- the item was left unchanged.');
    }
    // result.qualityConfidence is only typed as `string | null` on
    // IngestionHttpClient.scoreItem's return type -- ingestion's own parsing
    // guarantees the 'high'/'medium'/'low' vocabulary today, but casting
    // straight to the literal union below would let an unexpected value
    // (e.g. a differently-cased string) silently pass through and later be
    // read by isFlaggedDiffEntry as "not low", a silently unflagged item.
    // Narrow at runtime instead of casting, falling back to null.
    const rescoredQualityConfidence =
      result.qualityConfidence === 'high' || result.qualityConfidence === 'medium' || result.qualityConfidence === 'low'
        ? result.qualityConfidence
        : null;
    // qualityCategoryChecklist (the org's own checklist citation text per
    // category, see ingestion's quality_category_checklist docstring,
    // app.workitem.model) is deliberately NOT overwritten here -- the
    // spread above carries the entry's EXISTING map through untouched.
    // ingestion's /score-item route has no access to the raw KB checklist
    // text at all (only category NAMES, via categoryChecklist above, reused
    // as this rescore's fixed rubric) so there is nothing fresher to write.
    // Reusing the old map is still correct, not stale: resolveCategoryChecklist
    // guarantees this rescore is judged against the SAME category key set,
    // so whichever keys already had a matched citation still do.
    // Re-validate against the FRESHLY-read array, not the phase-1 one: a
    // retry must never apply this score to a localId that no longer exists
    // or to an entry another client meanwhile turned into a non-create /
    // non-Requirement. resolveCategoryChecklist is deliberately NOT
    // re-resolved here -- it fixed the rubric the already-returned score
    // was judged against, and re-resolving it against a fresh array could
    // pick a different sibling's key set, which is exactly the "two
    // different rubrics" hazard its own doc comment above exists to stop.
    return this.mutateDiffVersioned(id, (freshDiff) => {
      const freshIndex = freshDiff.findIndex((entry) => entry.localId === localId);
      if (freshIndex === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      if (freshDiff[freshIndex].action !== 'create') {
        throw new BadRequestException('only create entries can be rescored');
      }
      if (freshDiff[freshIndex].type !== 'Requirement') {
        throw new BadRequestException('only Requirement entries can be rescored');
      }
      if (freshDiff[freshIndex].description !== scoredDescription) {
        throw new ConflictException(
          'The description changed while the rescore was in flight -- the item was left unchanged.',
        );
      }
      freshDiff[freshIndex] = {
        ...freshDiff[freshIndex],
        qualityScore: result.qualityScore,
        qualityIssues: result.qualityIssues,
        qualityCategoryScores: result.qualityCategoryScores,
        // A property of this judgment of this text, like the scores themselves: never carried over from the pre-edit text.
        qualityCategoryStatus: result.qualityCategoryStatus,
        // Like the status: what THIS judgment of THIS text found, never the pre-edit text's check results.
        qualityChecks: result.qualityChecks ?? null,
        qualityCategoryWeights: result.qualityCategoryWeights ?? null,
        qualityFailedCategories: result.qualityFailedCategories ?? null,
        // Overwritten unconditionally, unlike qualityCategoryChecklist above:
        // confidence is a property of THIS judgment of THIS text, so carrying
        // the pre-edit value forward would be exactly the stale-number
        // laundering DESIGN.md §11.4.4 forbids. The no-score-and-no-checks
        // guard above already rejected the failed-rescore case, so reaching
        // here means we have a real fresh judgment to write.
        qualityConfidence: rescoredQualityConfidence,
        qualityStale: false,
      };
      return freshDiff;
    });
  }

  /**
   * Why an item got the scores it did: one short reason per low category, from the rubric the item was graded against (the user's knowledge
   * base, as they pinned it, or the built-in rubric with its design philosophy) and from where the item sits in the document. Read-only, and
   * available for any job: the scores are stored with the entry.
   */
  async explainScore(id: string, localId: string, options: { categories?: string[] }): Promise<ScoreExplanation> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const entry = diff.find((e) => e.localId === localId);
    if (!entry) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (!entry.qualityCategoryScores || Object.keys(entry.qualityCategoryScores).length === 0) {
      throw new BadRequestException('this entry has no category scores to explain');
    }
    try {
      return await this.ingestionClient.explainScores({
        title: entry.title,
        description: entry.description,
        type: entry.type,
        categoryScores: entry.qualityCategoryScores as Record<string, number>,
        ...(options.categories?.length ? { categories: options.categories } : {}),
        context: buildChatContext(diff as never, entry as never, job as never),
        userId: job.userId ?? undefined,
        model: job.model ?? undefined,
      });
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        // Keep the kind of failure: a refusal is the caller's (400), a timeout is a timeout (504), anything else a bad gateway (502).
        if (err.status === 400) throw new BadRequestException(err.message);
        if (err.status === 504) throw new GatewayTimeoutException(err.message);
        throw new BadGatewayException({ statusCode: 502, message: err.message, error: 'Bad Gateway', ...(err.traceback ? { upstreamTraceback: err.traceback } : {}) });
      }
      throw err;
    }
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
    await this.assertNotWritten(id, localId);
    const title = input.proposedTitle?.trim() ? input.proposedTitle : null;
    const description = input.proposedDescription?.trim() ? input.proposedDescription : null;
    if (title === null && description === null) throw new BadRequestException('proposedTitle or proposedDescription is required');
    return this.mutateDiffVersioned(id, (diff) => {
      const index = diff.findIndex((entry) => entry.localId === localId);
      if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      if (diff[index].action !== 'create') throw new BadRequestException('only create entries can have a suggestion');
      diff[index] = {
        ...diff[index],
        suggestion: { id: randomUUID(), proposedTitle: title, proposedDescription: description, decision: 'pending', createdAt: new Date().toISOString() },
      };
      return diff;
    });
  }

  /**
   * Records what the reviewer did with the item's suggestion (rejected, or parked in the Discussion). An accept is recorded by the edit that
   * applies it. A decision for a suggestion that has since been replaced is ignored, never applied to the newer one.
   */
  async decideSuggestion(id: string, localId: string, decision: Exclude<SuggestionDecision, 'pending' | 'accepted'>, suggestionId?: string): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
      const index = diff.findIndex((entry) => entry.localId === localId);
      if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      const suggestion = diff[index].suggestion;
      if (!suggestion || (suggestionId !== undefined && suggestion.id !== suggestionId)) return diff;
      diff[index] = { ...diff[index], suggestion: { ...suggestion, decision } };
      return diff;
    });
  }

  /**
   * Undo of an applied suggestion: puts back the text AND the scores it replaced, from the saved revision, and makes the suggestion pending again.
   * Refused once the item has been edited since: an undo must never overwrite the reviewer's later work.
   */
  async revertDiffEntry(id: string, localId: string): Promise<DryRunDiffEntry[]> {
    await this.assertNotWritten(id, localId);
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
  }

  /**
   * Judges a proposed rewrite of one Requirement against the entry as it is now, before the user applies it: both texts are scored
   * in one model call under the entry's own categories, and the deterministic warnings come with it. Read-only: the diff is not
   * touched, so nothing here can launder a score into the entry.
   */
  async checkRewrite(
    id: string,
    localId: string,
    proposal: { proposedTitle?: string | null; proposedDescription: string; warningsOnly?: boolean },
    // Aborted when the browser leaves before the answer: the call to ingestion (a model call) is stopped with it.
    signal?: AbortSignal,
  ): Promise<RewriteComparison> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const index = diff.findIndex((entry) => entry.localId === localId);
    if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (diff[index].type !== 'Requirement') throw new BadRequestException('only Requirement entries can be checked');
    if (!proposal.proposedDescription?.trim()) throw new BadRequestException('the proposed description must not be blank');
    // A scored comparison that was already answered for these exact texts is not asked again (warnings-only answers are free and not kept).
    const cacheKey = RewriteCheckCache.key({
      jobId: id,
      localId,
      title: diff[index].title,
      description: diff[index].description,
      proposedTitle: proposal.proposedTitle ?? null,
      proposedDescription: proposal.proposedDescription,
    });
    if (!proposal.warningsOnly) {
      const hit = this.rewriteChecks.get(cacheKey);
      if (hit) return hit;
    }
    try {
      const result = await this.ingestionClient.compareRewrite(
        { title: diff[index].title, description: diff[index].description },
        { title: proposal.proposedTitle ?? null, description: proposal.proposedDescription },
        this.resolveCategoryChecklist(diff, index),
        job.userId ?? undefined,
        job.model ?? undefined,
        { ...(proposal.warningsOnly ? { warningsOnly: true } : {}), relatives: itemRelatives(diff, localId), ...(signal ? { signal } : {}) },
      );
      // Only an answer that carries a score is kept: one without (the scorer did not answer) is worth asking again.
      if (!proposal.warningsOnly && result.delta !== null) this.rewriteChecks.set(cacheKey, result);
      return result;
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new BadGatewayException({
          statusCode: 502,
          message: err.message,
          error: 'Bad Gateway',
          ...(err.traceback ? { upstreamTraceback: err.traceback } : {}),
        });
      }
      throw err;
    }
  }

  /**
   * Whether an entry carries a judgment its text can make stale: an overall score, or check results (a check-graded item with no graded
   * category has no overall number, but its grades still judged this text).
   */
  private static wasGraded(entry: { qualityScore?: number | null; qualityChecks?: unknown[] | null }): boolean {
    return entry.qualityScore != null || entry.qualityChecks != null;
  }

  private static noQualityCategoriesError(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      statusCode: 422,
      code: 'no_quality_categories',
      message:
        'No quality score for this job: its checklist has no quality category to score against (only the check that the text is a ' +
        'requirement). The item and its last score are unchanged.',
    });
  }

  private resolveCategoryChecklist(diff: DryRunDiffEntry[], index: number): string[] | null {
    // The list an item was assessed against is its scored categories AND the ones assessed without a score (not applicable,
    // insufficient evidence): leaving those out would rescore against a shorter list and silently drop them from the rubric.
    const assessed = (entry: DryRunDiffEntry): string[] => [
      ...Object.keys(entry.qualityCategoryScores ?? {}),
      ...Object.keys(entry.qualityCategoryStatus ?? {}),
    ];
    if (diff[index].qualityCategoryScores) return assessed(diff[index]);
    const sibling = diff.find(
      (entry, i) => i !== index && entry.type === 'Requirement' && entry.qualityCategoryScores,
    );
    return sibling ? assessed(sibling) : null;
  }

  async addDiffEntry(
    id: string,
    input: { parentLocalId: string | null; type: string; title: string; description: string },
  ): Promise<DryRunDiffEntry[]> {
    return this.mutateDiffVersioned(id, (diff, job) => {
      let parentEntry: DryRunDiffEntry | undefined;
      if (input.parentLocalId !== null) {
        parentEntry = diff.find((entry) => entry.localId === input.parentLocalId);
        if (!parentEntry) throw new NotFoundException(`Diff entry ${input.parentLocalId} not found`);
      }

      if (job.mode === 'baseline') {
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
    });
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

    return this.mutateDiffVersioned(id, (diff) => {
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
    });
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
    return this.mutateDiffVersioned(id, (diff) => {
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
    });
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
          resolvedReqTypeField = await this.resolveRequirementTypeField(fieldsByType, reqTypeName, job.adoProject, credential);
        }
        if (mappings.some((m) => Boolean(diffByLocalId.get(m.localId)?.discipline))) {
          resolvedDisciplineField = await this.resolveDisciplineField(fieldsByType, reqTypeName, job.adoProject, credential);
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
        const expectedReqType = JobsService.resolveStatedValue(entry.requirementType, resolvedReqTypeField.allowedValues);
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
        const expectedDiscipline = JobsService.resolveStatedValue(entry.discipline, resolvedDisciplineField.allowedValues);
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
    const { count } = await this.saveReviewed(job, { where: { id, status: 'diff_ready' }, data: { status: 'rejected' } }, () =>
      closingEvents((job.dryRunDiff as unknown as DryRunDiffEntry[] | null) ?? [], 'rejected', () => false),
    );
    if (count === 0) {
      throw new ConflictException(`Job ${id} changed state while it was being rejected (it may be writing now).`);
    }
    await this.prisma.auditEntry.create({ data: { jobId: id, message: 'Job rejected: no work items written' } });
    return { status: 'rejected' };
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

  /** Pauses between the retries of a failed dedup upsert (so a restarting service or a model being loaded has a moment). Overridable in tests. */
  private dedupUpsertRetryDelaysMs: number[] = [2000, 5000];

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
    const claim = await this.saveReviewed(toConfirm, {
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
      if (!JobsService.sameMappingSnapshot(existingMappings, claimedMappings)) {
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

  /**
   * The Write of a claimed job (status 'writing'): creates, links, trace links, figures, then 'succeeded'; on failure back to 'diff_ready',
   * safe to retry (CreatedItemMapping records every item already written). Called by confirm() itself without a WriteRunner, else by the
   * write worker (write.processor.ts), which passes no `prepared` and has everything read again here. A job no longer in 'writing' (its
   * Write already finished, or was put back) is left alone.
   */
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
          customerIdFieldByType.set(entry.type, await this.resolveCustomerIdField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.sourceRef != null && !sourceRefFieldByType.has(entry.type)) {
          sourceRefFieldByType.set(entry.type, await this.resolveSourceRefField(fieldsByType, realType(entry.type), project, credential));
        }
        // Requirement-only, same reasoning as Customer ID above.
        if (entry.type === 'Requirement' && entry.seCoverageRef != null && !seCoverageRefFieldByType.has(entry.type)) {
          seCoverageRefFieldByType.set(entry.type, await this.resolveSeCoverageRefField(fieldsByType, realType(entry.type), project, credential));
        }
        // Requirement-only, same reasoning as Customer ID above: classification
        // (entry.tags) is a per-Requirement attribute (see Phase 3's ingestion-side
        // enforcement) -- Epic/Feature never carry one and never trigger this
        // round-trip. BASELINE jobs never carry tags at all (tree_builder.py
        // never assigns them), so this is a no-op there without needing a
        // separate mode check.
        if (entry.type === 'Requirement' && ((entry.tags?.length ?? 0) > 0 || entry.requirementType) && !requirementTypeFieldByType.has(entry.type)) {
          requirementTypeFieldByType.set(entry.type, await this.resolveRequirementTypeField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.type === 'Requirement' && entry.discipline && !disciplineFieldByType.has(entry.type)) {
          disciplineFieldByType.set(entry.type, await this.resolveDisciplineField(fieldsByType, realType(entry.type), project, credential));
        }
        if (entry.type === 'Requirement' && entry.impactAccepted && entry.impact && impactChoice && impactField === undefined) {
          const available = await this.fieldsFor(fieldsByType, realType(entry.type), project, credential);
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
            fields[sourceRefField] = JobsService.formatSourceRef(entry.sourceRef);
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
              ? JobsService.resolveStatedValue(entry.requirementType, requirementTypeField.allowedValues)
              : JobsService.resolveClassificationValue(entry.tags ?? [], requirementTypeField.allowedValues);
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
              ? JobsService.resolveStatedValue(entry.discipline, disciplineField.allowedValues)
              : null;
          if (value !== null) {
            fields[disciplineField!.referenceName] = value;
          } else {
            unmappableDisciplineLocalIds.push(entry.localId);
          }
        }
        // The tags the file itself states (an ADO-export Tags column) go to System.Tags, which every work-item type has. Nothing derived is
        // ever written there: the review marks (TBD, Should, ...) stay in the app, and the classification goes to its own field above.
        const systemTags = JobsService.systemTagsValue(entry.fileTags ?? []);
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
