import { dropNoticeIdsFromMissingIdWarning, excludeBoilerplate } from './document-boilerplate';
import { classifyFailure, describeFailure } from './failure-reason';
import { attachCustomerLinks, customerLinkWarnings, customerTraceLinks, existingItemLinks, lookupCustomerCodes, releaseDuplicatesOfOwnTarget, stampCustomerIdField } from './customer-links';
import { joinContexts } from './document-profile';
import { JobResultCache, fileHashOf, hashCatalog, isDegradedResult, kbVersionFor, type CachedResult } from './result-cache';
import { DEFAULT_PRIMER_OPTIONS, OVERVIEW_REUSED_KIND, runPrimerStep, type PrimerCache, type PrimerStepOptions } from './primer.step';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { StructureReadingError, type IngestionHttpClient } from './ingestion-http.client';
import { engineFor } from './structure-engine';
import type { CanonicalDoc } from '@req2ado/shared-ts';
import type { OpenWebUiClientFactory } from '../llm/openwebui-client.factory';
import {
  changedSinceWrittenWarning,
  holdUnreconciledIdentities,
  reconcileByCustomerId,
  resolveCrossJobTraceLinks,
  verifyExistingAdoIdsStillExist,
  type WarningRecord,
} from '../writeback/dry-run.service';
import type { DryRunService, DryRunTreeNode, QualityCheckResult } from '../writeback/dry-run.service';
import type { IdempotencyService } from '../writeback/idempotency.service';
import type { BackfillService } from '../writeback/backfill.service';
import { recordDecisions, selectRowsToLog, type DedupCheckObservation } from './dedup-decision-log';
import type { JobEventsPublisher } from './job-events.publisher';
import type { ProgressService } from './progress.service';
import type { McpClient, AdoRequestCredential } from './mcp.client';
import { DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES } from '../../config/customer-id-fields';
import type { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import type { SettingsService } from '../settings/settings.service';
import { splitProposal, type DiffProposal } from './description-html';
import { isCustomerCodeOnly, withCustomerCode, type CustomerCodeRule } from './customer-code-rule';

// A full area-path WIQL scan + batch fetch + embed + upsert (see
// BackfillService.backfillAreaPath) is real cost that shouldn't repeat on
// every single job against a busy, already-backfilled area path -- 24h is
// long enough that a manually-created ADO item still surfaces to the very
// next job submitted against that area path in any realistic same-day
// workflow, short enough that a stale scan self-heals within a day with
// zero manual action.
const AREA_PATH_BACKFILL_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

// The layout of what the backfill puts in the similarity index. Bump it when that changes (this one: each entry carries its kind, and
// the index knows which area paths exist), so every area path is scanned again at once instead of after up to 24 hours.
export const DEDUP_INDEX_VERSION = 2;

/**
 * Closes the "manually-created ADO items are invisible to dedup" gap for
 * THIS job's own areaPath, with no user action ever needed -- previously
 * BackfillService.backfillAreaPath was only reachable via a raw, un-linked
 * POST /backfill admin call (see backfill.controller.ts), so unless
 * someone manually curled it first, req2ado had zero knowledge of an item
 * an engineer created directly in the ADO UI. Throttled per area path
 * (AreaPathBackfill.lastBackfilledAt) so a repeat job against the same
 * area path doesn't re-pay the scan cost. Fail-open, same "must never fail
 * a SURVEY job" philosophy as every other optional pipeline enrichment --
 * a backfill failure only means this job (and any before the next
 * successful backfill) won't see manually-created items, never a reason
 * to fail the job itself.
 */
async function maybeBackfillAreaPath(
  prisma: PrismaClient,
  backfillService: BackfillService,
  areaPath: string,
  credential: AdoRequestCredential | undefined,
  userId?: string,
  // The embedding model the index is built with: a different model starts with an empty index, so a scan made under another one
  // does not count.
  embedModel = '',
): Promise<void> {
  try {
    const existing = await prisma.areaPathBackfill.findUnique({ where: { areaPath } });
    const isStale =
      !existing ||
      existing.indexVersion !== DEDUP_INDEX_VERSION ||
      existing.embedModel !== embedModel ||
      Date.now() - existing.lastBackfilledAt.getTime() > AREA_PATH_BACKFILL_STALE_AFTER_MS;
    if (!isStale) return;
    const result = await backfillService.backfillAreaPath(areaPath, credential, userId);
    if (result?.dedupUpsertFailed || result?.dedupUpsertRefused) {
      // The similarity index was not updated: do not record the area path as done, the next job tries again.
      // eslint-disable-next-line no-console -- worker process logging, not app logging
      console.error(`Area-path backfill for ${areaPath} could not update the dedup index; it will be retried by the next job`);
      return;
    }
    // What it found, so an area path with no items (or a wrong one) can be told apart from "no duplicates".
    if (result) {
      const reasons = Object.entries(result.skippedReasons ?? {})
        .map(([reason, count]) => `${reason}: ${count}`)
        .join(', ');
      // eslint-disable-next-line no-console -- worker process logging, not app logging
      console.info(
        `Area-path backfill for ${areaPath}: scanned ${result.scanned}, seeded ${result.seeded}, skipped ${result.skipped}${reasons ? ` (${reasons})` : ''}` +
          (result.scanned === 0 ? '; no work items were found in this area path, so there is nothing to match against there yet' : ''),
      );
    }
    await prisma.areaPathBackfill.upsert({
      where: { areaPath },
      create: { areaPath, lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel },
      update: { lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel },
    });
  } catch (error) {
    // eslint-disable-next-line no-console -- worker process logging, not app logging
    console.error(`Area-path backfill failed for ${areaPath}:`, error);
  }
}

export interface PipelineJobInput {
  // What the person starting the job said about the file (With AI review only).
  fileNotes?: string;
  id: string;
  areaPath: string;
  // The ADO project this job writes into -- see Job.adoProject's own
  // schema.prisma doc comment. Nullable: an older job predating this column
  // (backfilled by migration, so should only be null for a genuinely
  // inconsistent row). Read-only/best-effort call sites below fall back to
  // undefined when null; write-path call sites hard-fail instead.
  adoProject: string | null;
  // The submitting user's stable ADO identity -- the Knowledge Base scope
  // key threaded into ingestionClient.level() below, kept separate from
  // areaPath (ADO write-back destination + dedup key only). Nullable: an
  // older/mocked job predating this field simply gets no KB grounding.
  userId: string | null;
  // How wide the duplicate check looks: the area path and the ones under it (the default), or the whole project.
  dedupScope?: 'area_path' | 'project' | null;
  mode: 'baseline' | 'survey';
  fileBuffer: Buffer;
  filename: string;
  // Per-job LLM model override (SURVEY only -- BASELINE never calls an
  // LLM). Unset means "use whatever the orchestrator is configured with",
  // matching pre-model-selection behavior exactly.
  model?: string;
  // How the file is built, made from its text and structure when the wizard showed the overview (SURVEY only): context for the AI stage.
  structureHint?: string;
  // What the pre-study learned about this file's conventions (the rulebook's JSON form) and its hash, from the rulebook the wizard stored for it. The job
  // builds from exactly this: it rides on the document to /level, and its hash is part of the result-cache key.
  fileRulebook?: Record<string, unknown> | null;
  fileRulebookHash?: string | null;
  // SURVEY: the framing of the field the business impact goes to, as Start stored it on the job (target-profile.ts). Absent: no drafts.
  impactFraming?: 'justification' | 'impact_assessment' | null;
  // SSE: the reading the wizard preview approved, claimed at submit. /level builds from exactly it (CanonicalDoc.structure_reading)
  // and never reads the file's structure again. Absent: the legacy builders.
  structureReading?: Record<string, unknown> | null;
  // The attempt this run belongs to (plan S1). Absent from jobs queued before this release: those runs are never superseded.
  attempt?: number;
}

// The primer's cache is the narrow Redis shape primer.step.ts declares (get/set only), not the full ioredis type.
type PrimerCacheRedis = PrimerCache;

export interface PipelineWorkerDeps {
  ingestionClient: IngestionHttpClient;
  dryRunService: DryRunService;
  idempotencyService: IdempotencyService;
  prisma: PrismaClient;
  jobEventsPublisher: JobEventsPublisher;
  // Job transparency (B4): present only when LIVE_PROGRESS is on. Optional so
  // every existing caller and test is unaffected; with it absent this worker
  // behaves exactly as before.
  progressService?: ProgressService;
  mcpClient: McpClient;
  // See maybeBackfillAreaPath's own doc comment.
  backfillService: BackfillService;
  // The embedding model of the similarity index, so a scan made under another model is not trusted. Absent: ''.
  embedModel?: string;
  // Resolves the submitting user's vaulted ADO credential (by job.userId)
  // for the real-ADO-backend discovery calls below (discoverLinkTypes,
  // discoverFields) -- previously these ran with NO credential at all
  // (this worker is a separate BullMQ process with no request-scoped
  // header to read), silently 401ing against a real ADO backend and
  // falling back to an empty/seed catalog. The vault is what makes a
  // per-user credential available here at all.
  adoCredentialResolver: AdoCredentialResolver;
  // Phase 6c: whole-document AI context primer (see the primer wiring block
  // in runPipelineJob below). Both optional -- an older/mocked deps object
  // predating this field (every pre-existing test, the concurrency load
  // test) simply never computes a primer; primerContext stays undefined and
  // /level's own behavior is exactly what it always was before this field
  // existed. Also skipped whenever either is absent even for a real SURVEY
  // job, so a deployment can opt out entirely by just not wiring these two.
  //
  // A per-user, per-request-resolved factory, NOT a shared client instance
  // -- this worker is a BullMQ sandboxed process that can run jobs from
  // DIFFERENT users back to back (or, with sufficient concurrency, close
  // together); a single shared OpenWebUiClient would serve every job with
  // whichever user's token it was originally constructed from, silently
  // leaking one user's Open WebUI credential/model into another user's
  // job. See openwebui-client.factory.ts's own doc comment for the same
  // hazard this factory pattern exists to close everywhere else.
  openWebUiClientFactory?: OpenWebUiClientFactory;
  primerCacheRedis?: PrimerCacheRedis;
  // How the file states its structure (the pre-study): learned, or reused from the one stored for this user and file, before every job that was not given
  // one by the wizard, in BASELINE and SURVEY alike. Absent (an older or mocked deps object), or no user, or no model connection: the job is built from the
  // conventions the code recognises, as before.
  fileRulebooks?: { forJob(input: { userId: string; file: Buffer; filename: string; model?: string; jobId?: string; signal?: AbortSignal }): Promise<{ rulebook: Record<string, unknown> | null; hash: string | null }> };
  // Stores a SURVEY job's parsed document and leveled tree so an identical rerun (same file, user, model, knowledge base and
  // release) returns the identical result; see result-cache.ts. Absent: nothing is cached (every older caller and test).
  resultCache?: JobResultCache;
  // LAST-RESORT fallback only, when job.model is unset (the wizard's
  // "Default" option) AND the per-user default can't be resolved (no
  // job.userId, no openWebUiClientFactory wired, or the user's profile was
  // removed after submit but before this ran). The PRIMARY source for
  // "job.model unset" is now the submitting user's own configured default
  // chat model, resolved via openWebUiClientFactory above (see
  // runPipelineJob's own model resolution) -- not this field. Before
  // per-user LLM credentials existed, this WAS the primary source (one
  // shared LLM_CHAT_MODEL env var); keeping it only as a fallback avoids a
  // real mismatch bug the per-user migration would otherwise introduce:
  // without it, job.model unset would resolve the REAL chat() call to the
  // user's own default (openwebui.client.ts's chat() already falls back to
  // its own per-user this.config.LLM_CHAT_MODEL) while sizing ingestion's
  // /level caps budget AND recording Job.model telemetry against a
  // DIFFERENT (stale, global) model name -- ingestion's _resolve_caps(name)
  // has no way to know what actually ran.
  defaultLlmModel: string;
  /** How often a running ingest checks whether the job was cancelled (ms). Default 2000; tests shorten it. */
  cancelPollMs?: number;
  // Settings window (NEW-07) -- optional, same graceful-degrade convention
  // as openWebUiClient/primerCacheRedis above: an older/mocked deps object
  // predating this field simply never fetches a live threshold, and the
  // dedup-check call below passes no override, falling through to
  // check_for_duplicates.py's own unchanged 0.90 default.
  settingsService?: SettingsService;
  // Tesseract OCR language pack(s) for scanned-PDF OCR fallback (NEW-04),
  // e.g. 'heb+eng'. Optional, deployment-configured (OCR_LANGUAGES env var)
  // -- omitted for any deps object predating this field, and ingest() only
  // sends it on if it's actually set, so a deployment that never
  // configures it keeps ingestion's own unchanged 'eng' default.
  ocrLanguages?: string;
  /** Budget, heartbeat and skip memory of the whole-document primer step (see primer.step.ts). Absent: the defaults below. */
  primerOptions?: PrimerStepOptions;
  /** STUDY_PHASE: a SURVEY job reads its document once (ingestion's /study) instead of the primer and /level's background study. */
  studyPhase?: boolean;
}

/**
 * Signals that JobsService.cancel() flipped this job's status to
 * 'cancelled' while the worker was already mid-run (the only case where a
 * cancel request can't just remove the still-queued BullMQ job outright --
 * see cancel()'s own doc comment). Thrown by assertNotCancelled at the
 * cooperative checkpoints below; the outer catch special-cases it so it
 * does NOT get overwritten back to 'failed' the way every other error does.
 */
class JobCancelledError extends Error {
  constructor(jobId: string) {
    super(`Job ${jobId} was cancelled`);
    this.name = 'JobCancelledError';
  }
}

/** This run's attempt is no longer the job's (Retry or an engine change started another): it stops without writing anything. */
/** P0 2026-12-14: the area path changed after the duplicate check read it (a race the server's refusal narrows but cannot rule out). The
 * check's results no longer match where the items would land, so they are not offered for review. */
class DestinationChangedError extends Error {
  constructor(jobId: string) {
    super(`Job ${jobId}: the area path changed while the duplicate check ran`);
    this.name = 'DestinationChangedError';
  }
}

class JobSupersededError extends JobCancelledError {
  constructor(jobId: string) {
    super(jobId);
    this.message = `Job ${jobId}: this run was superseded by a newer attempt`;
    this.name = 'JobSupersededError';
  }
}

// The attempt each job run in this process belongs to (plan S1), read by the checkpoints below.
const runAttempts = new Map<string, number>();

/** Records that a phase of this attempt finished (a marker, never its result). Best effort: a lost marker only costs a re-run. */
// Plan S1/S4: 'running' marks a phase that has started (a reopened page knows the job is reading before the event stream replays its
// progress); 'done' marks it finished. Best effort: a failed mark never stops the run.
async function markPhase(prisma: PrismaClient, jobId: string, phase: string, status: 'done' | 'running' = 'done'): Promise<void> {
  const attempt = runAttempts.get(jobId);
  if (attempt === undefined || !prisma.jobPhase) return;
  await prisma.jobPhase
    .upsert({
      where: { jobId_phase_attempt: { jobId, phase, attempt } },
      create: { jobId, phase, attempt, status },
      update: status === 'done' ? { status, finishedAt: new Date() } : { status },
    })
    .catch(() => undefined);
}

/** What the page says about a structure reading that stopped the job (plan S3), by ingestion's category. Counts and part numbers only. */
function structureFailure(error: StructureReadingError): { failureClass: 'structure_read_failed' | 'structure_part_too_slow' | 'structure_overlap_unresolved'; message: string } {
  const part = error.part ? `part ${error.part}` : 'a part of the file';
  if (error.code === 'part_too_slow') {
    return { failureClass: 'structure_part_too_slow', message: `${part[0].toUpperCase()}${part.slice(1)} was too slow for this model, even in small pieces. Choose a faster model, then retry.` };
  }
  if (error.code === 'overlap_unresolved') {
    return { failureClass: 'structure_overlap_unresolved', message: `The model placed the same text twice in ${part}, even when asked again.` };
  }
  return { failureClass: 'structure_read_failed', message: `The model's answer for ${part} could not be used, even when asked again.` };
}

/**
 * Cooperative-cancellation checkpoint. A cancel() lands in the HTTP process, which
 * cannot reach into this worker, so the job status in the database is the channel:
 * this function reads it and takes effect the next time it is called, not mid-call.
 * The long calls are the exception: withCancelWatch (below) polls the same status
 * while the ingest and the level() call run and aborts them, so a cancel stops a
 * SURVEY run's scoring at once instead of after it.
 */
async function assertNotCancelled(prisma: PrismaClient, jobId: string, withAreaPath = false): Promise<{ areaPath?: unknown } | null> {
  const attempt = runAttempts.get(jobId);
  const select = { status: true, ...(attempt === undefined ? {} : { attempt: true }), ...(withAreaPath ? { areaPath: true } : {}) };
  const current = (await prisma.job.findUnique({ where: { id: jobId }, select })) as { status: string; attempt?: number; areaPath?: unknown } | null;
  if (attempt !== undefined && typeof current?.attempt === 'number' && current.attempt !== attempt) {
    throw new JobSupersededError(jobId);
  }
  if (current?.status === 'cancelled') {
    throw new JobCancelledError(jobId);
  }
  return current;
}

/**
 * A status write that never overwrites a cancel: it only matches a row that is not 'cancelled', so a cancel() landing between the last
 * check and this write (the check and the write are separate round trips) is kept instead of being flipped back to 'running' or
 * 'diff_ready'. No matching row ends as the same JobCancelledError every other cancel does; a row missing for any other reason is still an error.
 */
async function updateUnlessCancelled(prisma: PrismaClient, jobId: string, data: Prisma.JobUpdateInput, areaPathUsed?: string): Promise<void> {
  try {
    const attempt = runAttempts.get(jobId);
    await prisma.job.update({
      where: { id: jobId, status: { not: 'cancelled' }, ...(attempt === undefined ? {} : { attempt }), ...(areaPathUsed === undefined ? {} : { areaPath: areaPathUsed }) },
      data,
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      const current = await assertNotCancelled(prisma, jobId, areaPathUsed !== undefined);
      if (areaPathUsed !== undefined && typeof current?.areaPath === 'string' && current.areaPath !== areaPathUsed) throw new DestinationChangedError(jobId);
    }
    throw err;
  }
}

/** How often the worker looks for a cancel while a long call runs. A cancel() lands in the HTTP process, not here, so the status in the database is the only channel. */
export const CANCEL_POLL_MS = 2_000;


/**
 * Runs `run` with an abort signal that fires within `pollMs` of the job being cancelled, so a long call (the parse and its
 * figure captioning can take many minutes) stops at once instead of at the next checkpoint. Ends as a JobCancelledError, the
 * same as every other cancel. The poll stops when `run` ends, however it ends.
 */
async function withCancelWatch<T>(prisma: PrismaClient, jobId: string, pollMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let polling = false;
  let superseded = false;
  const timer = setInterval(() => {
    if (polling || controller.signal.aborted) return;
    polling = true;
    const attempt = runAttempts.get(jobId);
    prisma.job
      .findUnique({ where: { id: jobId }, select: attempt === undefined ? { status: true } : { status: true, attempt: true } })
      .then((current) => {
        const row = current as { status?: string; attempt?: number } | null;
        // A newer attempt (Retry, an engine change) supersedes this run as surely as a cancel stops it.
        if (attempt !== undefined && typeof row?.attempt === 'number' && row.attempt !== attempt) superseded = true;
        if (row?.status === 'cancelled' || superseded) controller.abort();
      })
      .catch(() => undefined) // a failed read is not a cancel: the next poll tries again
      .finally(() => {
        polling = false;
      });
  }, pollMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw superseded ? new JobSupersededError(jobId) : new JobCancelledError(jobId);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

// Mirrors ingestion's Figure model (app/canonical/model.py, no field
// aliasing -- JSON keys are the literal Python field names) as returned
// inside the /ingest response's `figures` array. caption is null when
// vision is disabled/failed for that image (see main.py's
// _describe_figure), same convention as every other optional caption
// field in this pipeline.
interface LeveledFigure {
  id: string;
  caption: string | null;
  // Why a figure has no caption when the vision call itself failed (ingestion's Figure.caption_status).
  caption_status?: 'insignificant' | 'vision_failed' | null;
  // The vision model's one-line reason for judging a figure not significant (ingestion's Figure.caption_reason).
  caption_reason?: string | null;
  // The author's own short title for this figure (parsed from a document
  // "Figure N: Title" caption line, or an LLM-generated fallback -- see
  // ingestion's Figure.name docstring) -- distinct from `caption`, which
  // is the vision model's prose description. Null when neither source
  // produced one.
  name: string | null;
}

interface LeveledTable {
  id: string;
  caption: string | null;
}

interface LeveledSourceRef {
  document_path: string;
  start_offset: number;
  end_offset: number;
  page: number | null;
  // Last page this node's folded content covers -- see ingestion's
  // WorkItemNode.source_ref.page_end docstring (shared/schemas/work-item-tree.schema.json).
  // Optional for the same backward-compat reason as the scoring fields
  // below: an older/mocked ingestion response predating this field must
  // not crash the mapping.
  page_end?: number | null;
  // Null when page/page_end came from the file's own real pagination,
  // 'rendered'/'interpolated' otherwise -- see ingestion's own docstring
  // for the full distinction. Optional for the same backward-compat
  // reason as page_end above.
  page_provenance?: string | null;
  // Root-first heading/section labels this ref was parsed from -- see
  // ingestion's WorkItemNode.source_ref.section_path docstring. Optional
  // for the same backward-compat reason as page_end above.
  section_path?: string[];
  // A spreadsheet item's sheet and row (as Excel numbers it).
  sheet?: string | null;
  row?: number | null;
  // The item's own first and last block (ingestion's SourceRef.block_id / last_block_id): the review's source panel shows exactly them.
  // Optional: an older ingestion response has neither.
  block_id?: string | null;
  last_block_id?: string | null;
}

interface LeveledNode {
  local_id: string;
  parent_local_id: string | null;
  type: string;
  title: string;
  description: string;
  // Nullable, not just optional: ingestion's WorkItemNode.fidelity_hash is
  // "Required in BASELINE mode, null in SURVEY" (see
  // shared/schemas/work-item-tree.schema.json) -- this field was previously
  // typed as a required non-null `string` here, which was never actually
  // true for a SURVEY node. Found while wiring S10's generated WorkItemNode
  // type in (real type-honesty gap, not just a stale comment) -- harmless in
  // practice only because every read of this field below already falls back
  // via `??` (identity_hash ?? fidelity_hash at diffInputs, legacySourceHash
  // handled by dry-run.service.ts's own `?? undefined`), so this fixes the
  // type to match what the code already defensively assumed at runtime.
  fidelity_hash: string | null;
  // Distinct from fidelity_hash (drift detection only, see ingestion's
  // WorkItemNode.identity_hash doc comment) -- this is what the idempotency
  // lookup below actually keys on, so two nodes with byte-identical
  // description text but different source positions (a genuine verbatim
  // repeat in the source document) resolve as distinct work items rather
  // than the second silently reusing the first's ADO id. Optional for the
  // same backward-compat reason as the scoring fields below: an
  // older/mocked ingestion response predating this field must not crash
  // the mapping -- falls back to fidelity_hash at the diffInputs mapping
  // below, i.e. the pre-identity_hash behavior exactly.
  identity_hash?: string | null;
  // W1 content-aware identity and content hash (see ingestion/app/leveling/identity_v2.py, DryRunTreeNode.identityHashV2). Optional for
  // the same backward-compat reason as identity_hash: an older or cached ingestion result predating them keeps the v1 lookup.
  identity_hash_v2?: string | null;
  content_hash?: string | null;
  customer_id: string | null;
  // The customer requirements this row names (the file's customer-code rule); absent on an older ingestion.
  customer_codes?: string[] | null;
  // The canonical reading (structure engine): the verbatim statement, its notes and trace references. Absent on the legacy path.
  statement?: string | null;
  statement_notes?: string[];
  trace_refs?: string[];
  // C10: the proposed rewrite's own score, beside the original statement's quality_score (never replacing it).
  proposed_quality_score?: number | null;
  proposed_quality_category_scores?: Record<string, number> | null;
  // Grading by KB conditions: the proposal's check results and its categories with an unmet condition. Optional: older ingestion.
  proposed_quality_checks?: QualityCheckResult[] | null;
  proposed_quality_failed_categories?: string[] | null;
  // The Azure DevOps projection of a canonical reading: a node the hierarchy needed that the document does not have, and a moved node's
  // canonical parent.
  mapping_artifact?: boolean;
  canonical_parent_local_id?: string | null;
  // Optional, same backward-compat reason as the scoring fields below --
  // an older/mocked ingestion response predating this field must not crash
  // the mapping. See ingestion's WorkItemNode.se_coverage_ref's own
  // docstring: always null out of ingestion, reviewer-supplied only.
  se_coverage_ref?: string | null;
  // SURVEY-only signals (see ingestion's WorkItemNode) -- null/[] for
  // BASELINE nodes and for any SURVEY node when scoring wasn't enabled.
  // Optional (not just nullable) because they didn't exist on this
  // response shape before this round -- an older/mocked ingestion response
  // in a test omitting them entirely must not crash the mapping below.
  grounding_score?: number | null;
  // Every prompt whose answer was used for this node (ingestion WorkItemNode.prompts). Stored with the diff for audit only.
  prompts?: { name: string; version: number; sha256: string; model?: string | null }[];
  quality_score?: number | null;
  quality_issues?: string[];
  // Per-dimension 0-100 breakdown backing quality_score -- see ingestion's
  // QualityCategoryScores docstring (app.workitem.model). A dynamic
  // key->score map, NOT a fixed 5-field shape -- an org's own ingested KB
  // checklist can define its own category names (see dry-run.service.ts's
  // QualityCategoryScores, DiffTree.tsx, QualityGauge.tsx, all of which
  // already use Record<string, number>; this was the one stale holdout).
  // Optional for the same backward-compat reason as the other scoring
  // fields.
  quality_category_scores?: Record<string, number> | null;
  // Per-category citation text backing a SUBSET of quality_category_scores'
  // keys -- see ingestion's quality_category_checklist docstring
  // (app.workitem.model) and dry-run.service.ts's QualityCategoryChecklist.
  // Optional for the same backward-compat reason as the other scoring
  // fields.
  quality_category_checklist?: Record<string, string> | null;
  // The categories assessed without a score -- see ingestion's QualityCategoryStatus (app.workitem.model). Optional: older ingestion.
  quality_category_status?: Record<string, 'not_applicable' | 'insufficient_evidence'> | null;
  // Grading by the rubric's checks (ingestion app.leveling.checks.grading). Optional: older ingestion, or not graded by checks.
  quality_checks?: QualityCheckResult[] | null;
  quality_category_weights?: Record<string, number> | null;
  // The categories with an unmet knowledge-base condition. Optional: older ingestion, or not graded by checks.
  quality_failed_categories?: string[] | null;
  // SWEEP.md section 7's abstain channel -- see ingestion's
  // QualityConfidence docstring (app.workitem.model). Optional for the same
  // backward-compat reason as the other scoring fields.
  quality_confidence?: 'high' | 'medium' | 'low' | null;
  // Previously computed by ingestion (WorkItemNode.source_ref/tags) but
  // dropped here -- neither reached DryRunTreeNode nor any ADO field.
  // Optional for the same backward-compat reason as the scoring fields above.
  source_ref?: LeveledSourceRef | null;
  tags?: string[];
  // What the file itself states (written to System.Tags and the Requirement Type field; a file-stated type wins), the review marks read
  // from a Requirement's text (filters only, never written) and With AI review's suggested wording (offered, never applied). Optional:
  // an older ingestion response omits them.
  file_tags?: string[];
  requirement_type?: string | null;
  discipline?: string | null;
  derived_marks?: string[];
  description_suggestion?: string | null;
  child_type?: string | null;
  // SURVEY-only, LLM-judged relevance (see ingestion's WorkItemNode) --
  // optional for the same backward-compat reason as the scoring fields
  // above.
  figure_ids?: string[];
  // Ids of tables folded into/relevant to this node -- populated by all 4
  // node-building paths, not SURVEY-only (see ingestion's WorkItemNode.table_ids
  // docstring). A non-empty list means that table's HTML is already embedded
  // into `description`. Optional for the same backward-compat reason as
  // figure_ids above.
  table_ids?: string[];
  // Each table a canonical reading wrote into `description`, by table id (ingestion's WorkItemNode.table_html).
  table_html?: Record<string, string>;
  // Figures that folded into this node's span but produced no caption --
  // disjoint from figure_ids, a figure id appears in exactly one of the two
  // lists (see ingestion's WorkItemNode.uncaptioned_figure_ids docstring).
  // Optional for the same backward-compat reason as figure_ids above.
  uncaptioned_figure_ids?: string[];
  // SUBSET of uncaptioned_figure_ids -- the figures among that list the
  // vision model judged insignificant/decorative rather than a genuine
  // vision_failed case (see ingestion's WorkItemNode.insignificant_figure_ids
  // docstring). Optional for the same backward-compat reason as figure_ids
  // above.
  insignificant_figure_ids?: string[];
}

interface LeveledTraceLink {
  source_local_id: string;
  reference_name: string;
  display_name: string;
  target_kind: 'intraJob' | 'crossJob';
  target_local_id?: string;
  target_customer_id?: string;
  resolution_status: 'resolved' | 'unresolved' | 'pending';
}

// Mirrors ingestion's IntegrityWarning (shared/schemas/work-item-tree.schema.json,
// generated as @req2ado/shared-ts's IntegrityWarning) -- kept as a local,
// hand-annotated interface rather than importing the generated type
// directly, same convention LeveledNode/LeveledTraceLink above already use.
interface LeveledWarning {
  kind: string;
  severity: 'auto_fixed' | 'needs_review' | 'pipeline_issue';
  node_ids: string[];
  detail: Record<string, unknown>;
  raw: string;
}

/**
 * The actual pipeline glue that Phases 1-7 never built: chains the real
 * ingestion service (/ingest -> /level, Phase 1/4) into Phase 7's
 * DryRunService, persisting progress on the Job row (Phase 0's model,
 * unused until this task). `job.mode` is threaded straight through to
 * `ingestionClient.level()`, which defaults to 'baseline' — no BASELINE-path
 * behavior changes as a result.
 */
// job.model unset resolves to the SUBMITTING USER's own configured default
// chat model -- the same value openwebui.client.ts's chat() already falls
// back to internally, so ingestion's /level caps-sizing and Job.model
// telemetry can't drift from what actually ran (see PipelineWorkerDeps.
// defaultLlmModel's own doc comment for the mismatch this closes). Falls
// open to deps.defaultLlmModel only when per-user resolution genuinely
// isn't possible (no job.userId, no factory wired, or the profile vanished
// between submit and run) -- a real SURVEY job from a currently-logged-in
// user always has both, per the first-login configuration gate.
/** Whether the user has a model connection (an Open WebUI profile): a BASELINE job reads the Study only then. */
async function hasModelConnection(userId: string, deps: PipelineWorkerDeps): Promise<boolean> {
  if (!deps.openWebUiClientFactory) return false;
  try {
    await deps.openWebUiClientFactory.getClientFor(userId);
    return true;
  } catch {
    return false;
  }
}

/** The job's warning about its Study: none when every part was read, one saying what was not otherwise (the job carried on, fail-open). */
function studyIncompleteWarnings(study: Record<string, unknown> | null): WarningRecord[] {
  const warning = (raw: string, detail: Record<string, unknown>): WarningRecord[] => [
    { kind: 'document_study_incomplete', severity: 'pipeline_issue', nodeIds: [], detail: { pass: 'study', ...detail }, raw },
  ];
  if (!study) return warning('The document could not be studied, so this job ran without the context it gives.', {});
  const stats = (study.stats ?? {}) as { windows_studied?: number; windows_total?: number; orientation_failed?: boolean };
  const read = stats.windows_studied ?? 0;
  const total = stats.windows_total ?? 0;
  const messages = [
    ...(total > 0 && read < total ? [`The document study read ${read} of ${total} parts of the document.`] : []),
    ...(stats.orientation_failed ? ['The overview of the document could not be written.'] : []),
  ];
  return messages.length ? warning(messages.join(' '), { windowsRead: read, windowsTotal: total }) : [];
}

async function resolveDefaultChatModel(job: PipelineJobInput, deps: PipelineWorkerDeps): Promise<string> {
  let reason: 'no_user' | 'no_factory' | 'resolve_failed' = job.userId ? 'no_factory' : 'no_user';
  if (job.userId && deps.openWebUiClientFactory) {
    try {
      const client = await deps.openWebUiClientFactory.getClientFor(job.userId);
      return client.chatModel;
    } catch {
      // Falls through to deps.defaultLlmModel below.
      reason = 'resolve_failed';
    }
  }
  // A job running on the chart's default (a dev-time value the proxy may not serve) is otherwise silent: say why it did.
  // eslint-disable-next-line no-console -- worker process logging
  console.info(`Job ${job.id}: no model chosen, using the default chat model ${deps.defaultLlmModel} (reason ${reason})`);
  return deps.defaultLlmModel;
}

// SURVEY-only: decides, before /ingest, whether the job's selected model can
// caption figures. Vision always uses the job's own model (there is no
// separate vision-model setting), so a text-only model must skip vision up
// front with a stated reason -- otherwise it either fails once per figure or
// (worse) answers without ever looking at the image. Fails open: if the
// model catalog can't be read, or the model isn't listed (the catalog hides
// presets/custom models), vision is attempted and ingestion's consecutive-
// failure breaker is the safety net.
async function resolveVisionPlan(
  job: PipelineJobInput,
  model: string,
  deps: PipelineWorkerDeps,
): Promise<{ skip: boolean; skipReason?: string }> {
  if (!job.userId || !deps.openWebUiClientFactory) {
    return { skip: false };
  }
  try {
    const client = await deps.openWebUiClientFactory.getClientFor(job.userId);
    const catalog = await client.listSelectableModels();
    const entry = catalog.find((candidate) => candidate.id === model);
    if (entry && !entry.vision) {
      return { skip: true, skipReason: 'model_not_vision_capable' };
    }
  } catch (error) {
    // eslint-disable-next-line no-console -- worker process logging, not app logging
    console.error(`Vision capability check failed for job ${job.id} (attempting vision anyway):`, error);
  }
  return { skip: false };
}

export async function runPipelineJob(
  job: PipelineJobInput,
  deps: PipelineWorkerDeps,
): Promise<ReturnType<DryRunService['diff']> extends Promise<infer T> ? T : never> {
  // The last pipeline stage that was reached, kept for a failure record: where a run stopped is the first thing to know about it.
  let reachedStage: string | null = null;
  if (job.attempt !== undefined) runAttempts.set(job.id, job.attempt);
  deps.jobEventsPublisher.setAttempt?.(job.id, job.attempt);
  try {
    if (job.attempt !== undefined) await deps.progressService?.startAttempt?.(job.id, job.attempt);
    // Narrow but real race: cancel() couldn't remove the BullMQ job because
    // the worker had already picked it up (state 'active') the instant
    // before this line runs, so it flipped Job.status straight to
    // 'cancelled' instead. Without this check the line below would
    // immediately clobber that back to 'running'.
    await assertNotCancelled(deps.prisma, job.id);
    // job.model ?? resolveDefaultChatModel(...) -- always a concrete model
    // name, never undefined. Hoisted here (was resolved later, just before
    // the /level call) so the SAME binding can be persisted as Job.model
    // below -- DESIGN.md §11.2.3.b: written at pending->running, not
    // diff_ready, so a job that fails mid-/level (the longest, most
    // failure-prone stage) still records what it ran under, and a later
    // resubmit() has something real to read.
    const model = job.model ?? (await resolveDefaultChatModel(job, deps));
    // eslint-disable-next-line no-console -- worker process logging
    console.info(`Job ${job.id}: started (mode ${job.mode}, model ${model}${job.attempt !== undefined ? `, attempt ${job.attempt}` : ''})`);
    // Plan S3: an SSE job reads the file's structure itself, after the parse. A job queued with a reading claimed at Start (the older
    // flow) keeps it. The engine is decided as submit decided it (structure-engine.ts): one source of truth, fail closed.
    const sseJob =
      Boolean(job.structureReading) ||
      (deps.ingestionClient.structureStatus !== undefined && engineFor(await deps.ingestionClient.structureStatus(), job.areaPath).engine === 'sse');
    let structureReading: Record<string, unknown> | null = job.structureReading ?? null;
    // Real lifecycle: 'pending' (set on submit) -> 'running' (here) ->
    // 'diff_ready'/'failed'. Without this write the Job row sits at
    // 'pending' for the entire worker run, so the frontend's
    // status === 'running' gate (JobDetail.tsx's SSE subscription and
    // ProgressBanner) never activates.
    //
    // startedAt/model here are the ETA telemetry's write path (DESIGN.md
    // §11.2.3.b) -- model is null for BASELINE, which never calls an LLM at
    // all; `model` above is always a non-empty string regardless of mode
    // (resolveDefaultChatModel's own fallback chain never returns empty),
    // so without this guard every BASELINE row would falsely record a
    // model it never used.
    // readsStructure: the engine this run uses, stored with 'running' so the page's steps never change shape mid-run (finding 2026-12-14).
    await updateUnlessCancelled(deps.prisma, job.id, { status: 'running', startedAt: new Date(), model: job.mode === 'survey' ? model : null, readsStructure: sseJob });
    await deps.jobEventsPublisher.publish(job.id, 'parse');
    reachedStage = 'parse';
    // Resolved BEFORE ingest (rather than after, as before) so it's ready
    // for maybeBackfillAreaPath below without a second, redundant vault
    // lookup -- see PipelineWorkerDeps.adoCredentialResolver's doc comment.
    const credential = job.userId ? await deps.adoCredentialResolver.resolve(job.userId) : undefined;
    // mode threaded through so BASELINE never opens ingestion's vision-LLM
    // gate (see IngestionHttpClient.ingest's own doc comment) -- a real job
    // submission never sets skipVision, unlike /jobs/preview. job.id is
    // passed so ingestion can publish real parse-stage narration (figure
    // vision-captioning progress, parse summary) instead of the parse stage
    // being a silent black box.
    //
    // Whole-document AI context primer (Phase 6c): gives leveling -- and,
    // now that this block runs BEFORE /ingest, ingestion's own figure-vision
    // captioning during parsing too -- a short, model-authored orientation
    // (document type/purpose, the system it specifies, its domain phrasing
    // conventions) so per-branch/per-figure analysis isn't starting cold on
    // an unfamiliar document. SURVEY-only -- BASELINE never calls an LLM at
    // all (see defaultLlmModel's own doc comment above), so computing this
    // for a BASELINE job would only pay real upload/poll/chat cost for a
    // result ingestion's own baseline branch (main.py's /level route) never
    // reads.
    //
    // REQUIRES an Open WebUI-backed LLM_BASE_URL to work at all: the whole
    // mechanism is built on Open WebUI's own file-upload API
    // (POST/DELETE /api/v1/files/, plus the `files` chat extension --
    // openwebui.client.ts), which raw Ollama does not implement. Pointed at
    // raw Ollama (which IS this repo's k8s default -- see
    // k8s/01-configmap.yaml's LLM_BASE_URL) every upload attempt fails, so
    // the primer fails on every job and primerContext simply stays
    // undefined. That degradation is intentional and harmless, but it is
    // NOT silent any more -- see the catch block below.
    //
    // Two gates, both of which just leave primerContext undefined (/level's
    // exact pre-Phase-6c behavior) when they don't pass:
    //   1. SURVEY mode,
    //   2. both optional deps actually wired.
    // No document-size gate any more -- see PRIMER_FIXED_NUM_CTX's own
    // comment above for why (there is no parsed `doc` yet at this point to
    // size against, and per the design's explicit direction, a client-side
    // size heuristic isn't worth reinventing here).
    // Cached by content hash (model included in the key: the same
    // document primed under a different model could read differently) so a
    // resubmitted/duplicate document never re-pays the upload+chat cost.
    // Fail-open, same convention as linkTypeCatalog below -- a primer
    // failure (upload down, stuck/failed processing, malformed chat
    // response) must never block or fail the job; it only means leveling
    // proceeds without this one optional orientation hint, same as it
    // always has.
    let primerContext: string | undefined;
    const primerWarnings: WarningRecord[] = [];
    // The Study phase replaces the primer (its orientation is the captions' and the criteria's context) and /level's own background study.
    // Every SURVEY job reads it; a BASELINE job does when its user has a model connection (it then gets figure captions too).
    const studyPhase =
      deps.studyPhase === true && Boolean(job.userId) && (job.mode === 'survey' || (await hasModelConnection(job.userId!, deps)));
    if (!studyPhase && job.mode === 'survey' && deps.openWebUiClientFactory && deps.primerCacheRedis && job.userId) {
      const openWebUiClientFactory = deps.openWebUiClientFactory;
      const primerCacheRedis = deps.primerCacheRedis;
      const primerUserId = job.userId;
      // The step names each part for the user, is bounded by a budget, and stops within the cancel-poll interval when the job
      // is cancelled (see primer.step.ts). It stays fail-open: it only ever leaves primerContext undefined.
      const primer = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (cancelSignal) =>
        runPrimerStep({
          job,
          model,
          // Resolved fresh per job from job.userId -- never reused across jobs at this call site (the factory has its own
          // per-user cache). See PipelineWorkerDeps.openWebUiClientFactory's doc comment: a shared client would leak credentials.
          getClient: () => openWebUiClientFactory.getClientFor(primerUserId),
          // Indexed under this job, so deleting the job also removes the overview it saved (see JobResultCache.forget).
          cache: deps.resultCache
            ? {
                get: (key) => primerCacheRedis.get(key),
                set: async (key, value, mode, ttl) => {
                  const written = await primerCacheRedis.set(key, value, mode, ttl);
                  if (key.startsWith('primer:')) await deps.resultCache!.track(job.id, key);
                  return written;
                },
              }
            : primerCacheRedis,
          narrate: (narration) =>
            deps.jobEventsPublisher.publishNarration(job.id, { phase: 'primer', blocksDone: 0, blocksTotal: 0, ...narration }),
          options: deps.primerOptions ?? DEFAULT_PRIMER_OPTIONS,
          signal: cancelSignal,
        }),
      );
      primerContext = primer.primerContext;
      primerWarnings.push(...primer.warnings);
    }
    // How the file is built (made from its text and structure when the wizard showed the overview): context for the AI stage, with or without a primer.
    // A BASELINE job makes no model call, so it never gets it.
    if (job.mode === 'survey') {
      primerContext = joinContexts(primerContext, job.structureHint);
    }

    // Runs concurrently with the area-path backfill check (see
    // maybeBackfillAreaPath's own doc comment) -- an independent concern
    // with no data dependency on ingest, so there's no reason to pay its
    // cost serially on top of /ingest's own wall-clock time.
    // BASELINE never captions, so it keeps the exact pre-vision call shape.
    const visionPlan = job.mode === 'survey' ? await resolveVisionPlan(job, model, deps) : null;
    // The link-type catalog is read before the cache lookup: a stored result was built for one catalog (its trace links, and the figures its
    // source job kept), so a different catalog is a full miss.
    // Discovered once per job (not per node/link) — mirrors
    // resolveCustomerIdField's per-confirm-call caching shape in
    // jobs.service.ts. Real ADO backends fall back to a seed catalog on
    // failure (mcp-ado-server's discoverLinkTypes); this call itself never
    // throws in practice, but if it somehow did, an empty catalog is the
    // correct degraded behavior — infer_trace_links just gets nothing to
    // choose from and every node's trace_links stays empty, never blocking
    // the rest of the job.
    //
    // credential already resolved above (before ingest/backfill).
    let linkTypeCatalog: { referenceName: string; name: string; semanticHint?: string }[] = [];
    try {
      linkTypeCatalog = await deps.mcpClient.discoverLinkTypes(job.adoProject ?? undefined, credential);
    } catch {
      linkTypeCatalog = [];
    }
    // Hierarchy-Forward/Reverse ("Child"/"Parent") are real ADO work-item
    // relation types, so they pass discoverLinkTypes' own
    // isWorkItemRelationType filter -- but trace-link inference exists to
    // find relationships the hierarchy DOESN'T already express (coverage,
    // testing, affects), not to re-discover parent-child structure that's
    // already fully captured via each node's parent_local_id. Without this
    // filter the model was redundantly proposing "Parent -> br0_n1" (etc.)
    // for nearly every node, cluttering the diff view with noise that
    // states nothing new. This is the ONLY consumer of this specific
    // catalog (confirmed: discoverLinkTypes has no other caller), so
    // filtering here is safe -- Hierarchy-Forward/Reverse remain legitimate
    // elsewhere (e.g. the actual ADO parent/child writeback).
    linkTypeCatalog = linkTypeCatalog.filter(
      (t) => t.referenceName !== 'System.LinkTypes.Hierarchy-Forward' && t.referenceName !== 'System.LinkTypes.Hierarchy-Reverse',
    );

    // How the file states its structure: every job is built from a rulebook when one can be had. The wizard's own is on the job; otherwise it is learned or
    // reused here, BEFORE the result-cache key below is made (its hash is part of the key). A failed study never fails the job; a cancelled one ends it.
    let fileRulebook = job.fileRulebook ?? null;
    let fileRulebookHash = job.fileRulebookHash ?? null;
    // The customer code the wizard chose can arrive alone (a job with no stored rulebook, SSE included): the file is still studied, and the choice
    // is put on what the study learned, over any rule it proposed.
    const chosenCustomerCode = isCustomerCodeOnly(fileRulebook) ? (fileRulebook!.customer_code as CustomerCodeRule) : null;
    if (chosenCustomerCode) {
      fileRulebook = null;
      fileRulebookHash = null;
    }
    if (!fileRulebook && deps.fileRulebooks && job.userId) {
      const userId = job.userId;
      try {
        const studied = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (signal) =>
          deps.fileRulebooks!.forJob({ userId, file: job.fileBuffer, filename: job.filename, ...(model ? { model } : {}), jobId: job.id, signal }),
        );
        fileRulebook = studied.rulebook;
        fileRulebookHash = studied.hash;
      } catch (error) {
        if (error instanceof JobCancelledError) throw error;
        // eslint-disable-next-line no-console -- worker process logging
        console.warn(`Job ${job.id}: the file's conventions could not be studied (${error instanceof Error ? error.name : 'error'}); building from the recognised ones`);
      }
    }

    if (chosenCustomerCode) {
      const merged = withCustomerCode(fileRulebook, fileRulebookHash, chosenCustomerCode);
      fileRulebook = merged.rulebook;
      fileRulebookHash = merged.hash;
    }

    // An identical earlier SURVEY job (same file, user, model, knowledge base, release) already has its document and tree
    // stored: reuse them instead of asking the models again, so the result is identical. Any problem reading it is a miss.
    let cacheKey: string | null = null;
    let cached: CachedResult | undefined;
    let missLogged = false;
    // What this job stored in the result cache, so that once it has pruned its figures it can say which ones a hit needs.
    let savedEntry: { key: string; result: CachedResult } | null = null;
    // What the stored result depends on, besides the file: the KB documents, the ingestion build and the rubric (the KB profile with the user's
    // pins). Read once before the lookup; the result is STORED under the rubric ingestion reports it was scored with, which can differ from
    // this scope (a profile built by this very job; or a pin the user saved while it ran: that result must not be served for the new rubric).
    let cacheScope: { ingestion: string; profile: string | null } | null = null;
    let cacheKbVersion: string | null = null;
    // The field the business impact goes to, as Start stored it (target-profile.ts): SURVEY only; none, and ingestion drafts nothing.
    const impactFraming = job.mode === 'survey' ? job.impactFraming ?? undefined : undefined;
    const keyFor = (profileVersion: string | null): string | null =>
      deps.resultCache && cacheScope && cacheKbVersion !== null && job.userId
        ? deps.resultCache.keyFor({
            fileHash: fileHashOf(job.fileBuffer),
            userId: job.userId,
            model,
            mode: job.mode,
            kbVersion: cacheKbVersion,
            ingestionVersion: cacheScope.ingestion,
            profileVersion,
            rulebookHash: fileRulebookHash,
            studyPhase,
            impactFraming,
            ...(job.fileNotes ? { fileNotes: job.fileNotes } : {}),
          })
        : null;
    // A job built from a claimed reading never reads or stores the result cache: a cached tree of another engine or reading must not stand in.
    if (deps.resultCache && job.mode === 'survey' && job.userId && !sseJob) {
      // The organisation's knowledge base, when the job reads it (kb-scope.ts), is part of what the result depends on.
      const orgScope = (await deps.ingestionClient.orgScopeOf?.(job.userId)) ?? null;
      cacheKbVersion = orgScope
        ? await kbVersionFor(deps.prisma as never, job.userId, orgScope)
        : await kbVersionFor(deps.prisma as never, job.userId);
      cacheScope = (await deps.ingestionClient.cacheScope?.(job.userId)) ?? null; // not readable: nothing is cached on a guess
      cacheKey = keyFor(cacheScope?.profile ?? null);
      if (cacheKey !== null) {
        cached = await deps.resultCache.lookup(cacheKey);
        if (cached && cached.catalogHash !== hashCatalog(linkTypeCatalog)) {
          cached = undefined;
          missLogged = true;
          // eslint-disable-next-line no-console -- worker process logging
          console.info(`Job ${job.id}: the stored result was built for another link-type catalog, running in full`);
        }
        // The images are not in the cache: they live per job in JobFigureFile. A hit gives this job its own copy of the figures the source job
        // kept for its tree; when the entry does not say which, or the source no longer has all of them (confirm() deletes a row once it is
        // attached to ADO, retention deletes the rest), the hit is a miss, not a result with missing images.
        if (cached && ((cached.doc as { figures?: unknown[] } | null)?.figures ?? []).length > 0) {
          const copyStartedAt = Date.now();
          const copied = await copyFigureRows(deps.prisma, cached.sourceJobId, cached.figureIds, job.id);
          if (copied === null) {
            cached = undefined;
            missLogged = true;
            // eslint-disable-next-line no-console -- worker process logging
            console.info(`Job ${job.id}: the figure rows the stored result needs are no longer available, running in full`);
          } else if (copied > 0) {
            // eslint-disable-next-line no-console -- worker process logging
            console.info(`Job ${job.id}: copied ${copied} figure rows from job ${cached.sourceJobId} in ${Date.now() - copyStartedAt} ms`);
          }
        }
        // eslint-disable-next-line no-console -- worker process logging
        if (cached) {
          console.info(`Job ${job.id}: reusing the stored result of an identical earlier job`);
          // Ingestion writes the run map during /ingest, which this job skips: have it published from the cached document.
          if (deps.progressService) {
            try {
              await deps.ingestionClient.publishDocumentMap?.(cached.doc as CanonicalDoc, job.id);
            } catch (error) {
              // eslint-disable-next-line no-console -- worker process logging
              console.error(`Run map for job ${job.id} could not be published (the job proceeds without it):`, error);
            }
          }
        }
        // eslint-disable-next-line no-console -- worker process logging
        else if (!missLogged) console.info(`Job ${job.id}: no stored result for these inputs, running in full`);
      } else {
        // eslint-disable-next-line no-console -- worker process logging
        console.info(`Job ${job.id}: result cache not consulted (knowledge base or ingestion scope unreadable), running in full`);
      }
    }
    const [ingested] = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (cancelSignal) =>
      Promise.all([
        cached
          ? Promise.resolve(cached.doc as Awaited<ReturnType<typeof deps.ingestionClient.ingest>>)
          : deps.ingestionClient.ingest(
              job.fileBuffer,
              job.filename,
              visionPlan?.skip ?? false,
              job.mode,
              job.id,
              primerContext,
              deps.ocrLanguages,
              job.userId ?? undefined,
              visionPlan ? model : undefined,
              visionPlan?.skipReason,
              cancelSignal,
              // Only when on, so the call with STUDY_PHASE off is exactly today's.
              ...(studyPhase ? [true] : []),
            ),
        maybeBackfillAreaPath(deps.prisma, deps.backfillService, job.areaPath, credential, job.userId ?? undefined, deps.embedModel ?? ''),
        // A job that searches the whole project needs every area of it in the index, not only the ones an earlier job happened to scan:
        // the project's root area path covers all of them.
        ...(job.dedupScope === 'project' && job.areaPath.includes('\\')
          ? [maybeBackfillAreaPath(deps.prisma, deps.backfillService, job.areaPath.split('\\')[0], credential, job.userId ?? undefined, deps.embedModel ?? '')]
          : []),
      ]),
    );

    // The Study phase: one reading of the parsed document, then the figure captions with its orientation as their context. Both fail open:
    // without a Study /level studies the document itself, as today; a caption pass that fails leaves every figure marked as not described.
    let doc = ingested;
    let study: Record<string, unknown> | null = null;
    // The Study's windows move the progress bar, so with the Study phase on the tracking starts here and carries on through /level.
    let studyProgress: (() => Promise<void>) | undefined;
    if (studyPhase && !cached) {
      studyProgress = await deps.progressService?.track(job.id);
      try {
        try {
          study = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (studySignal) =>
            // With the rulebook /level builds from: the tables it states are read row by row, and the wizard's Study (read with the same
            // rulebook) is the same reading, so the cached one is reused.
            deps.ingestionClient.study(fileRulebook ? { ...doc, rulebook: fileRulebook } : doc, {
              userId: job.userId ?? undefined,
              model,
              jobId: job.id,
              signal: studySignal,
              ...(job.mode === 'survey' ? { fileContext: true } : {}),
              ...(job.mode === 'survey' && job.fileNotes ? { notes: job.fileNotes } : {}),
            }),
          );
          // What the AI is told about the file, kept for the job page: saved as soon as it is read, before /level.
          if (study.file_context) {
            await updateUnlessCancelled(deps.prisma, job.id, { fileContext: study.file_context as Prisma.InputJsonValue });
          }
        } catch (error) {
          if (error instanceof JobCancelledError) throw error;
          // eslint-disable-next-line no-console -- worker process logging
          console.warn(`Job ${job.id}: the document could not be studied (${error instanceof Error ? error.name : 'error'}); /level studies it itself`);
        }
        // A BASELINE document is captioned here too (its /ingest never runs vision); a SURVEY one only when vision ran for it.
      if ((doc.vision_active || doc.vision_skip_reason === 'baseline_mode') && (doc.figures ?? []).length > 0) {
          try {
            doc = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (captionSignal) =>
              deps.ingestionClient.captions(doc, job.id, {
                study,
                userId: job.userId ?? undefined,
                visionModel: visionPlan ? model : undefined,
                signal: captionSignal,
              }),
            );
          } catch (error) {
            if (error instanceof JobCancelledError) throw error;
            // eslint-disable-next-line no-console -- worker process logging
            console.warn(`Job ${job.id}: the figure captions could not be written (${error instanceof Error ? error.name : 'error'})`);
            doc = { ...doc, figures: (doc.figures ?? []).map((figure) => ({ ...figure, caption_status: figure.caption_status ?? ('vision_failed' as const) })) };
          }
        }
      } catch (error) {
        await studyProgress?.(); // a cancelled job: nothing follows that would stop it
        throw error;
      }
    }

    // The file is read once the Study has read it too, so the Sections step never starts before "File read" has finished.
    await markPhase(deps.prisma, job.id, 'parse');
    // Plan S3: the structure reading, inside the job. It is all or nothing (a part that cannot be read stops the job: never a partial
    // tree, never another engine). Progress is published as it reads; a cancel stops it within the poll interval.
    try {
      if (sseJob && !structureReading) {
        await markPhase(deps.prisma, job.id, 'structure', 'running');
        await deps.jobEventsPublisher.publish(job.id, 'structure');
        reachedStage = 'structure';
        const startedReading = Date.now();
        const read = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (readSignal) =>
          deps.ingestionClient.readStructure(ingested as CanonicalDoc, fileHashOf(job.fileBuffer), model, job.userId ?? '', {
            jobId: job.id,
            signal: readSignal,
            onProgress: (progress) => {
              const { done, total, attempt: tryNumber, ...openCall } = progress;
              void deps.jobEventsPublisher
                .publishNarration(job.id, {
                  ...openCall,
                  ...(tryNumber !== undefined ? { readingTry: tryNumber } : {}),
                  phase: 'structure',
                  // Plain words for the live log; the page builds its own line from the counts.
                  message: `Finding sections and requirements: part ${Math.min(done + 1, total)} of ${total}`,
                  blocksDone: done,
                  blocksTotal: total,
                })
                .catch(() => undefined);
            },
          }),
        );
        structureReading = read.reading ?? { contract: read.contract };
        await assertNotCancelled(deps.prisma, job.id);
        await markPhase(deps.prisma, job.id, 'structure');
        // eslint-disable-next-line no-console -- worker process logging (counts only, never text)
        console.info(`Job ${job.id}: structure read in ${Date.now() - startedReading} ms`);
      }
    } catch (error) {
      await studyProgress?.(); // the job ends here: stop following the Study's progress
      throw error;
    }

    // What the Study read, said once for the job (any mode): a Study that could not be read at all, or did not read every part.
    const studyWarnings = studyPhase && !cached ? studyIncompleteWarnings(study) : [];

    // Figure storage happens during /ingest, not /level -- a store()
    // failure there (main.py's _describe_figure_with_progress) can never
    // surface as a WorkItemTree IntegrityWarning (those only ever come from
    // /level's response), so it travels back via CanonicalDoc.
    // failed_figure_storage_ids instead and is synthesized into a
    // WarningRecord here, mirroring verificationWarnings' own
    // ado_verification_failed precedent further below (both are kinds the
    // orchestrator adds post-hoc, never present in ingestion's own closed
    // WarningKind vocabulary).
    const figureStorageWarnings: WarningRecord[] = [];
    if ((doc.failed_figure_storage_ids ?? []).length > 0) {
      const failedFigureIds = doc.failed_figure_storage_ids as string[];
      figureStorageWarnings.push({
        kind: 'figure_storage_failed',
        severity: 'pipeline_issue',
        nodeIds: [],
        detail: { figureIds: failedFigureIds },
        raw: `${failedFigureIds.length} figure(s) failed to store and will not be viewable/attachable: ${failedFigureIds.join(', ')}`,
      });
    }

    // A figure whose vision call failed has no caption and, until now, no signal anywhere (4 of 36 in a prod job).
    // Same orchestrator-added pattern as figureStorageWarnings above.
    const captionFailedIds = ((doc.figures ?? []) as LeveledFigure[])
      .filter((figure) => figure.caption_status === 'vision_failed')
      .map((figure) => figure.id);
    const figureCaptionWarnings: WarningRecord[] =
      captionFailedIds.length > 0
        ? [
            {
              kind: 'figure_caption_failed',
              severity: 'needs_review',
              nodeIds: [],
              detail: { figureIds: captionFailedIds },
              raw: `${captionFailedIds.length} figure(s) could not be described by the vision model and have no caption: ${captionFailedIds.join(', ')}`,
            },
          ]
        : [];

    // Captions/names are already here -- no ingestion/`/level` change
    // needed. 1-based index by array position matches the sequential
    // order main.py's per-request vision-call counter narrates figures
    // with (figure_index), which is what the frontend's
    // FigureDescriptions panel keys captions by.
    // Filter widened from "has a real caption" to "has a real caption OR a
    // name" (Task 5) -- a figure the document itself named via its own
    // "Figure N: Title" line (or an LLM title fallback) is now worth
    // showing even when vision produced no caption (disabled/failed).
    // figureId is now carried on each entry too, so jobs.service.ts's ADO
    // attachment-filename builder (Task 6) can look a figure's name up by
    // the SAME id JobFigureFile is keyed by, without a second Job column
    // -- figureDescriptions is already the one JSON field this data rides
    // in (see doc.figures.length vs figureDescriptions.length note below:
    // widening this filter does not change figureCount, which always
    // reads doc.figures.length directly). This is independent of
    // captionedFigureIds just below, which is a separate computation used
    // only for the prune-step guard and is unaffected by this filter.
    const figureDescriptions = ((doc.figures ?? []) as LeveledFigure[])
      .map((figure, index) => ({
        figureIndex: index + 1,
        figureId: figure.id,
        name: figure.name,
        caption: figure.caption,
        // Why there is no caption (vision failed vs. not worth describing); absent when there is a caption.
        ...(figure.caption_status ? { captionStatus: figure.caption_status } : {}),
        ...(figure.caption_reason ? { captionReason: figure.caption_reason } : {}),
      }))
      // A figure that ended without a description is kept too, with why: a reload of the job page can only say what became of it from here
      // (the event history that told it live holds the last 50 events, fewer than a document with many figures produces).
      .filter((entry) => Boolean(entry.caption) || Boolean(entry.name) || Boolean(entry.captionStatus));
    // Every figure with a real caption, regardless of node attachment --
    // used below to keep the prune step from deleting a figure this SAME
    // panel still promises an image for (see that comment for the full
    // story). Read straight off `figure.id`, not re-derived from
    // figureIndex arithmetic above -- two independent off-by-one traps
    // (figureIndex is 1-based, figure.id's own numeric suffix is 0-based)
    // already bit this exact reconciliation once during live debugging.
    const captionedFigureIds = ((doc.figures ?? []) as LeveledFigure[])
      .filter((figure) => Boolean(figure.caption))
      .map((figure) => figure.id);

    // Table.caption, keyed by the table's own id (unlike figureDescriptions'
    // array-position figureIndex) -- a "Table tN" chip (NodeDetailPanel.tsx)
    // already has the real tableId in hand from node.table_ids, so no
    // index-based translation is needed here. Same "nothing to show" rule
    // as figureDescriptions: a table with no real caption is simply absent,
    // not an entry with a null/empty caption.
    const tableDescriptions = ((doc.tables ?? []) as LeveledTable[])
      .filter((table) => Boolean(table.caption))
      .map((table) => ({ tableId: table.id, caption: table.caption as string }));

    // ingestion's /level call runs infer_hierarchy + generate_requirements
    // internally in one HTTP round trip with no intermediate signal back to
    // the orchestrator (SURVEY mode included) — see job-events.publisher.ts's
    // doc comment. The achievable stage granularity is therefore
    // parse -> infer_hierarchy_start -> generate_requirements_done ->
    // diff_ready, not the finer 4-point sequence the JobStage union's other
    // members would imply.

    await deps.jobEventsPublisher.publish(job.id, 'infer_hierarchy_start');
    reachedStage = 'infer_hierarchy_start';
    // job.userId (KB scope), NOT job.areaPath (ADO write-back destination --
    // see diffInputs[].areaPath and checkDuplicate below, both correctly
    // still using job.areaPath).
    // model resolved above (hoisted to the running-transition update) --
    // always a concrete model name, never undefined, so ingestion's
    // _resolve_caps can resolve real caps/tool-support instead of silently
    // falling back to the conservative unknown-model default for the
    // (common) "Default" wizard selection.
    // Follow ingestion's exact stage units for the duration of the leveling call
    // (observation only; tracking failures are swallowed inside the service).
    const stopProgress = studyProgress ?? (await deps.progressService?.track(job.id));
    let levelResult: unknown;
    const catalogHash = hashCatalog(linkTypeCatalog);
    try {
      if (cached) {
        levelResult = cached.tree;
      } else {
        // Only when the result cache is in use is the rubric the job was scored with needed (the out parameter): every other call keeps its shape.
        const scored: { rubricVersion?: string | null; degraded?: boolean } = {};
        const levelStartedAt = Date.now();
        // eslint-disable-next-line no-console -- worker process logging
        console.info(`Job ${job.id}: /level started`);
        // The rulebook stored for this file rides on the document to /level (CanonicalDoc.rulebook), so the job builds from exactly what the wizard showed.
        // The Study rides the same way (CanonicalDoc.study): /level then reads it instead of studying the document again.
        const levelDoc = {
          ...doc,
          ...(fileRulebook ? { rulebook: fileRulebook } : {}),
          ...(study ? { study } : {}),
          ...(structureReading ? { structure_reading: structureReading } : {}),
        };
        // Watched like the parse: a cancel aborts the call, which closes the connection, and ingestion then stops the run and the model
        // call it has open, instead of scoring to the end for a job nobody is waiting for.
        levelResult = await withCancelWatch(deps.prisma, job.id, deps.cancelPollMs ?? CANCEL_POLL_MS, (levelSignal) =>
          deps.ingestionClient.level(
            levelDoc, job.mode, job.userId ?? undefined, linkTypeCatalog, model, job.id, primerContext, deps.resultCache ? scored : undefined, levelSignal,
            // Only a job with a business-impact field sends one: every other call keeps its shape.
            ...(impactFraming ? [impactFraming] : []),
          ),
        );
        // eslint-disable-next-line no-console -- worker process logging
        console.info(`Job ${job.id}: /level finished in ${Date.now() - levelStartedAt} ms, ${(levelResult as { nodes?: unknown[] })?.nodes?.length ?? 0} nodes`);
        const leveled = levelResult as { warnings?: { kind: string }[] };
        const degraded =
          // A reused overview is a healthy run (it only explains why the run was fast); every other primer warning means the overview was missing.
          primerWarnings.some((w) => w.kind !== OVERVIEW_REUSED_KIND) || scored.degraded === true || isDegradedResult(leveled?.warnings, doc.figures as { caption_status?: string }[] | undefined);
        if (deps.resultCache && cacheKey && !degraded) {
          // Under the rubric the job was scored with (an older ingestion that does not say: the scope read before the job).
          const storeKey = keyFor(scored.rubricVersion !== undefined ? scored.rubricVersion : (cacheScope?.profile ?? null));
          if (storeKey) {
            const result: CachedResult = { doc, tree: levelResult, catalogHash, sourceJobId: job.id };
            await deps.resultCache.save(storeKey, result);
            savedEntry = { key: storeKey, result };
          }
        }
      }
    } finally {
      await stopProgress?.();
    }
    const tree = levelResult as {
      nodes: LeveledNode[];
      warnings?: LeveledWarning[];
      kb_citations?: { source_file: string; similarity: number; relevance: string; inclusion?: string; scope?: string | null }[];
      kb_coverage?: { files_available: number; files_cited: number } | null;
      trace_links?: LeveledTraceLink[];
      // The pattern that reads the file's customer code (ingestion builds it); null or absent when the file has no such rule.
      customer_code_pattern?: string | null;
      excluded_figure_ids?: string[];
      excluded_table_ids?: string[];
    };
    await deps.jobEventsPublisher.publish(job.id, 'generate_requirements_done');
    reachedStage = 'generate_requirements_done';
    // The dominant wall-clock cost (15-40+ min for SURVEY) just finished --
    // this is the most valuable checkpoint to notice a cancel() request
    // that arrived while it was running.
    // Plan S6: marked before the area path is read, so from here on the server refuses an area path change (area_path_too_late).
    await markPhase(deps.prisma, job.id, 'level');
    // Plan S6: the same read takes the area path as it is now: it may change while the job runs, until the duplicate check (below).
    const destinationNow = await assertNotCancelled(deps.prisma, job.id, true);
    if (typeof destinationNow?.areaPath === 'string' && destinationNow.areaPath && destinationNow.areaPath !== job.areaPath) {
      // eslint-disable-next-line no-console -- worker process logging
      console.info(`Job ${job.id}: the area path changed while it ran; the duplicate check uses the new one`);
      job.areaPath = destinationNow.areaPath;
    }

    const traceLinksByLocalId = new Map<string, DryRunTreeNode['traceLinks']>();
    for (const link of tree.trace_links ?? []) {
      const existing = traceLinksByLocalId.get(link.source_local_id) ?? [];
      existing.push({
        sourceLocalId: link.source_local_id,
        referenceName: link.reference_name,
        displayName: link.display_name,
        targetKind: link.target_kind,
        targetLocalId: link.target_local_id,
        targetCustomerId: link.target_customer_id,
        resolutionStatus: link.resolution_status,
      });
      traceLinksByLocalId.set(link.source_local_id, existing);
    }

    const diffInputs: DryRunTreeNode[] = tree.nodes.map((node) => {
      // identity_hash is what actually distinguishes two nodes with
      // byte-identical description text (see LeveledNode's own doc
      // comment) -- fidelity_hash alone would silently collapse them via
      // the idempotency lookup below. Falls back to fidelity_hash for an
      // older/mocked response predating identity_hash, matching the exact
      // pre-identity_hash behavior for that case.
      //
      // fidelity_hash is genuinely null for every current SURVEY node (see
      // shared/schemas/work-item-tree.schema.json's own doc comment) -- this
      // fallback is only ever meant to catch a legacy/pre-identity_hash
      // BASELINE response, where fidelity_hash was always required. Both
      // being absent means ingestion sent a node this pipeline cannot
      // idempotency-key at all -- fail loudly rather than let `undefined`
      // silently reach DryRunTreeNode.sourceHash (required, non-null) and
      // corrupt the idempotency lookup below.
      const sourceHash = node.identity_hash ?? node.fidelity_hash;
      if (sourceHash == null) {
        throw new Error(`Node ${node.local_id} has neither identity_hash nor fidelity_hash -- cannot compute a stable sourceHash`);
      }
      return {
        localId: node.local_id,
        parentLocalId: node.parent_local_id,
        type: node.type,
        title: node.title,
        description: splitProposal(node.description).description,
        sourceHash,
        // Migration-safety fallback for IdempotencyService.lookup -- see
        // DryRunTreeNode.legacySourceHash's own doc comment. Only meaningful
        // when identity_hash is actually present and differs from
        // fidelity_hash; dry-run.service.ts's `?? undefined` handles the
        // null case for an older/mocked node shape.
        legacySourceHash: node.fidelity_hash,
        identityHashV2: node.identity_hash_v2 ?? undefined,
        contentHash: node.identity_hash_v2 ? (node.content_hash ?? null) : undefined,
        customerId: node.customer_id,
        ...(node.statement ? { statement: node.statement, statementNotes: node.statement_notes ?? [], traceRefs: node.trace_refs ?? [] } : {}),
        ...(node.mapping_artifact ? { mappingArtifact: true } : {}),
        ...(node.canonical_parent_local_id ? { canonicalParentLocalId: node.canonical_parent_local_id } : {}),
        // A check-graded proposal with no graded category has no overall number, but its grades still travel.
        ...(node.proposed_quality_score != null || node.proposed_quality_checks
          ? {
              proposedQualityScore: node.proposed_quality_score ?? null,
              proposedQualityCategoryScores: node.proposed_quality_category_scores ?? null,
              ...(node.proposed_quality_checks
                ? { proposedQualityChecks: node.proposed_quality_checks, proposedQualityFailedCategories: node.proposed_quality_failed_categories ?? null }
                : {}),
            }
          : {}),
        // Always null coming out of ingestion (see WorkItemNode.
        // se_coverage_ref's own docstring) -- carried through purely so a
        // reviewer's later edit (editDiffEntry) has somewhere to persist
        // to on the SAME diff entry, exactly like customerId itself.
        seCoverageRef: node.se_coverage_ref ?? null,
        areaPath: job.areaPath,
        groundingScore: node.grounding_score ?? null,
        // Absent when no model answer was used for the node (BASELINE, or every answer rejected).
        ...(node.prompts?.length ? { prompts: node.prompts } : {}),
        qualityScore: node.quality_score,
        qualityIssues: node.quality_issues,
        qualityCategoryScores: node.quality_category_scores,
        qualityCategoryChecklist: node.quality_category_checklist,
        // Only when some category was assessed without a score (not applicable, insufficient evidence).
        ...(node.quality_category_status ? { qualityCategoryStatus: node.quality_category_status } : {}),
        ...(node.quality_checks ? { qualityChecks: node.quality_checks } : {}),
        ...(node.quality_failed_categories ? { qualityFailedCategories: node.quality_failed_categories } : {}),
        ...(node.quality_category_weights ? { qualityCategoryWeights: node.quality_category_weights } : {}),
        // node.quality_confidence is typed as the literal union on LeveledNode
        // above, but that interface is only a compile-time label on parsed
        // ingestion JSON -- nothing narrows it at runtime. An unexpected
        // string here (e.g. differently-cased) must fall back to null rather
        // than silently pass through as a false-typed literal that
        // isFlaggedDiffEntry would then read as "not low" -- a silently
        // unflagged item.
        qualityConfidence:
          node.quality_confidence === 'high' || node.quality_confidence === 'medium' || node.quality_confidence === 'low'
            ? node.quality_confidence
            : null,
        sourceRef: node.source_ref
          ? {
              documentPath: node.source_ref.document_path,
              startOffset: node.source_ref.start_offset,
              endOffset: node.source_ref.end_offset,
              page: node.source_ref.page,
              pageEnd: node.source_ref.page_end ?? null,
              pageProvenance: node.source_ref.page_provenance ?? null,
              sectionPath: node.source_ref.section_path ?? [],
              blockId: node.source_ref.block_id ?? null,
              lastBlockId: node.source_ref.last_block_id ?? null,
              ...(node.source_ref.row != null ? { sheet: node.source_ref.sheet ?? null, row: node.source_ref.row } : {}),
            }
          : null,
        tags: node.tags ?? [],
        fileTags: node.file_tags ?? [],
        requirementType: node.requirement_type ?? null,
        ...(node.discipline ? { discipline: node.discipline } : {}),
        derivedMarks: node.derived_marks ?? [],
        descriptionSuggestion: node.description_suggestion ?? null,
        childType: node.child_type,
        traceLinks: traceLinksByLocalId.get(node.local_id) ?? [],
        figureIds: node.figure_ids ?? [],
        tableIds: node.table_ids ?? [],
        ...(node.table_html && Object.keys(node.table_html).length > 0 ? { tableHtml: node.table_html } : {}),
        uncaptionedFigureIds: node.uncaptioned_figure_ids ?? [],
        insignificantFigureIds: node.insignificant_figure_ids ?? [],
      };
    });

    // Ingestion stored a JobFigureFile row for EVERY figure at ingest time
    // (relevance wasn't known yet then) -- now that the real tree exists,
    // prune down to only the figures some node's figureIds/uncaptionedFigureIds
    // actually references, UNION the figures the job-wide figureDescriptions
    // panel still shows a caption for (see JobFigureFile's own Prisma model
    // comment for the full lifecycle). The figureDescriptions union is a
    // real, confirmed fix, not defensive padding: a figure Stage 2 mapping
    // excludes from every node (decorative scope, see excludedFigureIds)
    // is correctly absent from both node-level lists, but figureDescriptions
    // itself is scoped document-wide and keeps showing its real caption
    // regardless of exclusion -- without this, that panel's own promise
    // ("full vision-model output for each embedded figure") broke for
    // exactly the excluded-but-captioned figures: a real, permanent 404 on
    // a fully-completed job, reproduced live, not the known SSE-vs-storage
    // race the retry budget already covers. Best-effort: a failure here
    // must never fail the whole job over what's purely a storage-cost
    // cleanup step -- a leftover row just means one extra figure sticks
    // around until confirm() deletes it on successful attachment upload,
    // or the retention sweep's safety net eventually reclaims it.
    try {
      const referencedFigureIds = [
        ...new Set([
          ...diffInputs.flatMap((node) => [...(node.figureIds ?? []), ...(node.uncaptionedFigureIds ?? [])]),
          ...captionedFigureIds,
          // A canonical reading's figures no item contains (assets_unattached) are kept for the reviewer, never pruned.
          ...(tree.warnings ?? [])
            .filter((w) => w.kind === 'assets_unattached')
            .flatMap((w) => (Array.isArray(w.detail?.figure_ids) ? (w.detail.figure_ids as string[]) : [])),
        ]),
      ];
      // Real, confirmed bug: Prisma's `notIn: []` matches EVERY row, not
      // zero, so a job where NO node references any figure at all
      // (referencedFigureIds === []) would delete ALL of this job's stored
      // figure bytes instead of leaving them untouched. Guard explicitly
      // rather than relying on notIn's empty-array semantics happening to
      // mean "match nothing" -- it means the opposite.
      if (referencedFigureIds.length > 0) {
        await deps.prisma.jobFigureFile.deleteMany({
          where: { jobId: job.id, figureId: { notIn: referencedFigureIds } },
        });
      }
      // Now that the kept figures are known, the stored result can say which ones a hit needs (none when nothing references a figure).
      if (savedEntry && deps.resultCache) {
        const kept = referencedFigureIds.length > 0 ? await deps.prisma.jobFigureFile.findMany({ where: { jobId: job.id }, select: { figureId: true } }) : [];
        await deps.resultCache.save(savedEntry.key, { ...savedEntry.result, figureIds: kept.map((row) => row.figureId) });
      }
    } catch (error) {
      console.error(`JobFigureFile prune failed for job ${job.id}:`, error);
    }

    const customerIdFieldCandidates = DEFAULT_CUSTOMER_ID_FIELD_CANDIDATES;
    // Hoisted above the crossJob-only if-block below so the SAME value is
    // also in scope for queryIds's project param further down -- both
    // operate on this job's ADO project, not just the Requirement-category
    // resolution. job.adoProject (not areaPath.split('\\')[0]) -- see
    // Job.adoProject's own schema.prisma doc comment. Every use in this
    // function is fail-open/best-effort (discovery for the diff, not an
    // actual ADO write -- that happens later in confirm()), so this falls
    // back to undefined rather than hard-failing on a null value; the
    // hard-fail belongs at the actual write path.
    const project = job.adoProject ?? undefined;
    // Cross-job trace-link targets are always Requirement-CATEGORY items in
    // practice (System/Customer requirement pairs — the driving use case),
    // so a single discoverFields call is enough; if this assumption stops
    // holding, thread the actual target type through instead of hardcoding
    // it here. Confirmed real bug (fixed here): 'Requirement' is req2ado's
    // internal category label, not necessarily the real ADO type name for
    // this project's process template (Agile's is "User Story", Scrum's is
    // "Product Backlog Item") -- resolved via the same
    // discoverWorkItemTypeCategories concept jobs.service.ts's confirm()
    // uses at write time.
    // Same vaulted credential as discoverLinkTypes above.
    let resolvedCustomerIdField: string | null = null;
    // A canonical reading's items are also looked up by Customer ID (reconcileByCustomerId), so the field is resolved for them too.
    const canonicalReading = tree.nodes.some((n) => !!n.statement);
    // Rows that name a customer code (the file's customer-code rule) are linked to the item carrying it, found by that field.
    const namesCustomerCodes = !!tree.customer_code_pattern && tree.nodes.some((n) => (n.customer_codes ?? []).length > 0);
    if ((tree.trace_links ?? []).some((l) => l.target_kind === 'crossJob') || canonicalReading || namesCustomerCodes) {
      const realRequirementType = await deps.mcpClient
        .discoverWorkItemTypeCategories(project, credential)
        .then((categories) => categories.Requirement)
        .catch(() => 'Requirement');
      const availableFields = await deps.mcpClient.discoverFields(realRequirementType, project, credential).catch(() => [] as string[]);
      resolvedCustomerIdField =
        customerIdFieldCandidates.find((candidate) => availableFields.includes(candidate)) ?? null;
    }

    // Always run the near-duplicate check -- deciding whether a work item
    // already exists under this area path is a required step of every
    // ingestion, not an opt-in extra a user has to remember to tick. A
    // first-time area path simply has nothing indexed yet, so every check
    // legitimately comes back "not a duplicate" at negligible cost (one
    // embed call per node, already fail-open on any dedup-service error --
    // see dryRunService.diff's own doc comment). (This used to be gated on
    // a now-removed Job.followUp flag, WID 300567 -- the flag was never
    // wired to anything real; this check has always run unconditionally.)
    // Previously this whole burst (confirmed live: ~543 nodes on a real
    // job) published NO progress signal at all -- 'diff_ready' was the very
    // next event after 'generate_requirements_done', so a job could sit
    // silent for however long the idempotency/dedup-check burst took with
    // no way to tell it from a stall.
    await deps.jobEventsPublisher.publish(job.id, 'dedup_check');
    reachedStage = 'dedup_check';
    // Fetched once per job, not per node -- a live-editable value read
    // hundreds of times in a tight loop would be needless DB load for a
    // number that can't meaningfully change mid-job. Fail-open (same
    // convention as every other dedup-adjacent call in this function): a
    // Settings lookup failure must never fail a job, it just means this
    // job runs against ingestion's own unchanged 0.90 default, identical to
    // before this feature existed.
    const dedupThreshold = await deps.settingsService?.get().then(
      (settings) => settings.dedupThreshold,
      () => undefined,
    );
    // Job transparency (B9b): passed only when live progress is configured, so
    // every existing call keeps exactly its previous arguments.
    const liveJobId: string | undefined = deps.progressService ? job.id : undefined;
    const dedupScope = job.dedupScope === 'project' ? 'project' : 'area_path';
    // How many checks could not run (the embedding service was down or refused): each such item is created as if there were no
    // duplicate check, so the reviewer is told rather than left to assume none were found.
    let dedupChecksFailed = 0;
    // Timed per call: the duplicate check is one embed (and sometimes one judge call) per node, and a slow rerun cannot be explained without
    // knowing how long each took. One counts-only summary line below.
    const dedupDurations: number[] = [];
    const dedupObservations: DedupCheckObservation[] = [];
    // Items the judge found equivalent to an existing one whose skip was withheld (different known Customer IDs or section paths): both
    // are kept, and one Check notice lists them so the reviewer sees the match and its reason.
    const skipsWithheld: { localId: string; existingAdoId: number | null; reason: string }[] = [];
    const dedupStartedAt = Date.now();
    const diff = await deps.dryRunService.diff(
      diffInputs,
      deps.idempotencyService,
      async (text, title, areaPath, typeCategory, localId, canonical) => {
        const startedAt = Date.now();
        try {
          const checked = await deps.ingestionClient.checkDuplicate(text, title, areaPath, dedupThreshold, job.userId ?? undefined, liveJobId, {
            typeCategory,
            scope: dedupScope,
            // C4: the canonical statement, Customer ID and section path, and the job's own model for the judge (never another model).
            ...canonical,
            model,
          });
          if (checked.skipWithheldReason) {
            const existing = checked.matchedItemId !== null ? Number(checked.matchedItemId) : null;
            skipsWithheld.push({ localId, existingAdoId: existing !== null && Number.isFinite(existing) ? existing : null, reason: checked.skipWithheldReason });
          }
          // What each check found, for the decision log below (which keeps only the ones that reached the threshold).
          dedupObservations.push({
            localId, itemType: typeCategory, areaPath, title, text,
            isDuplicate: checked.isDuplicate, matchedItemId: checked.matchedItemId, matchedText: checked.matchedText ?? null,
            similarity: checked.similarity, judgeVerdict: checked.judgeVerdict ?? null,
          });
          return checked;
        } catch (error) {
          dedupChecksFailed += 1;
          throw error;
        } finally {
          dedupDurations.push(Date.now() - startedAt);
        }
      },
      (completed, total, currentTitle) => {
        void deps.progressService?.record(job.id, { stage: 'dedup', unit: 'items', done: completed, total });
        void deps.jobEventsPublisher.publishNarration(job.id, {
          phase: 'dedup_check',
          blocksDone: completed,
          blocksTotal: total,
          currentTitle,
          message: `Checking for existing/duplicate work items -- ${completed} of ${total} (${currentTitle})`,
        });
      },
    );

    // Why items were skipped, kept for a while after this job is gone. Best-effort: never fails the job.
    await recordDecisions(deps.prisma, selectRowsToLog(job.id, dedupScope, dedupThreshold, dedupObservations));

    // Generated sections (proposed acceptance criteria, "Needs author input") were held out of the description above, so the dedup check and
    // the reviewer's text never contain them; they travel on the entry and reach ADO only when the reviewer accepts them (confirm()).
    const proposalByLocalId = new Map<string, DiffProposal>();
    // The business impact ingestion drafted (Requirements only), held apart the same way: written to the field Start chose only when accepted.
    const impactByLocalId = new Map<string, string>();
    for (const node of tree.nodes) {
      const { proposal, impact } = splitProposal(node.description);
      if (proposal) proposalByLocalId.set(node.local_id, proposal);
      if (impact && node.type === 'Requirement') impactByLocalId.set(node.local_id, impact);
    }
    // Every entry gets the key (null when there is no proposal): a diff without it predates this and still has the section in its description.
    for (const entry of diff as { localId: string; proposal?: DiffProposal | null; impact?: { text: string } | null }[]) {
      entry.proposal = proposalByLocalId.get(entry.localId) ?? null;
      const impact = impactByLocalId.get(entry.localId);
      if (impact) entry.impact = { text: impact }; // only where there is a draft: an absent key means none
    }

    if (dedupDurations.length > 0) {
      const sorted = [...dedupDurations].sort((a, b) => a - b);
      const at = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
      const actions: Record<string, number> = {};
      for (const entry of diff as { action: string }[]) actions[entry.action] = (actions[entry.action] ?? 0) + 1;
      const actionText = Object.keys(actions).sort().map((k) => `${k}=${actions[k]}`).join(' ');
      // eslint-disable-next-line no-console -- worker process logging
      console.info(
        `Job ${job.id}: dedup check n=${sorted.length} p50=${at(0.5)} p90=${at(0.9)} max=${sorted[sorted.length - 1]} ms, total=${Date.now() - dedupStartedAt} ms, actions ${actionText}`,
      );
    }

    // Real gap this closes (confirmed live): a reuse/dedup_skip match is
    // recorded once and trusted forever after, even once the ADO item it
    // points at is deleted directly in ADO -- see verifyExistingAdoIdsStillExist's
    // own doc comment. Runs BEFORE the crossJob trace-link resolution below
    // so a stale match is already downgraded to 'create' in what that step
    // (and the Prisma write after it) both operate on.
    const verificationWarnings: WarningRecord[] = [];
    if (dedupChecksFailed > 0) {
      verificationWarnings.push({
        kind: 'dedup_check_failed',
        severity: 'pipeline_issue',
        nodeIds: [],
        detail: { failed: dedupChecksFailed, total: dedupDurations.length },
        raw: `${dedupChecksFailed} of ${dedupDurations.length} duplicate checks could not run`,
      });
    }
    const identityVerifiedDiff = await verifyExistingAdoIdsStillExist(
      diff,
      (ids) => deps.mcpClient.getWorkItemsBatch(ids, credential),
      (message) => {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort verification pass, not app logging
        console.error(`verifyExistingAdoIdsStillExist failed for job ${job.id}:`, message);
        verificationWarnings.push({ kind: 'ado_verification_failed', severity: 'pipeline_issue', nodeIds: [], detail: {}, raw: message });
      },
      // W1: an old mapping has no content hash, so the text in ADO is compared instead -- only for verbatim BASELINE text.
      { compareText: job.mode === 'baseline' },
    );
    // SSE re-upload safety: an item of the reading no identity matched, whose Customer ID is already in Azure DevOps, is held as a
    // proposed skip for the reviewer; a failed lookup holds it as a fix-before-writing finding. The legacy path is untouched.
    const verifiedDiff = canonicalReading
      ? holdUnreconciledIdentities(
          await reconcileByCustomerId(identityVerifiedDiff, async (customerId) => {
            if (resolvedCustomerIdField === null) throw new Error('no Customer ID field');
            return deps.mcpClient.queryIds({ [resolvedCustomerIdField]: customerId }, project, credential);
          }),
        )
      : identityVerifiedDiff;
    // A skip withheld on one match can still happen on another (an exact hash, or the Customer ID), so only items still to be created
    // are reported as not skipped. Asked after those checks, which decide the final action.
    const actionById = new Map(verifiedDiff.map((entry) => [entry.localId, entry.action]));
    const keptAsNew = skipsWithheld.filter((item) => (actionById.get(item.localId) ?? 'create') === 'create');
    if (keptAsNew.length > 0) {
      const count = keptAsNew.length;
      verificationWarnings.push({
        kind: 'near_duplicate_kept',
        severity: 'needs_review',
        nodeIds: keptAsNew.map((item) => item.localId),
        detail: { count, items: keptAsNew },
        raw: `${count === 1 ? '1 item reads' : `${count} items read`} the same as an existing work item, but their Customer IDs or sections differ, so nothing was skipped. Check each one.`,
      });
    }
    const identityUnchecked = verifiedDiff.filter((entry) => entry.matchedBy === 'lookup_failed').map((entry) => entry.localId);
    if (identityUnchecked.length > 0) {
      verificationWarnings.push({
        kind: 'identity_check_failed',
        severity: 'needs_review',
        nodeIds: identityUnchecked,
        detail: {},
        raw: `${identityUnchecked.length} item(s) could not be checked against Azure DevOps by Customer ID; check each one before writing.`,
      });
    }
    // Canonical reading over a document imported before: every uncoded item no identity, Customer ID or exact text matched (see
    // holdUnreconciledIdentities), decided per item before writing.
    const identityUnreconciled = verifiedDiff.filter((entry) => entry.matchedBy === 'unreconciled').map((entry) => entry.localId);
    if (identityUnreconciled.length > 0) {
      verificationWarnings.push({
        kind: 'identity_unreconciled',
        severity: 'needs_review',
        nodeIds: identityUnreconciled,
        detail: { count: identityUnreconciled.length },
        raw:
          identityUnreconciled.length === 1
            ? 'This file was imported before, and 1 item without a Customer ID matched nothing already written. Check it before writing.'
            : `This file was imported before, and ${identityUnreconciled.length} items without a Customer ID matched nothing already written. Check each one before writing.`,
      });
    }
    // W1: one Check notice listing every reused item whose content changed since it was written (nothing is updated in ADO, D-W1b).
    const changedWarning = changedSinceWrittenWarning(verifiedDiff);
    if (changedWarning) verificationWarnings.push(changedWarning);
    // Best-effort cleanup: a 'reuse' (exact-hash IdempotencyMapping) match
    // that just got downgraded means that row now points at a dead ADO
    // id -- delete it so this SAME node doesn't match the same stale id
    // again on every future job against this area path. Failure here must
    // never fail the job itself; the downgrade to 'create' has already
    // happened either way.
    const staleReuseIds = diff
      .filter((entry, i) => entry.action === 'reuse' && verifiedDiff[i].action === 'create')
      .map((entry) => entry.existingAdoId as number);
    for (const staleId of staleReuseIds) {
      try {
        await deps.idempotencyService.deleteByAdoWorkItemId(staleId);
      } catch (error) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort cleanup path, not app logging
        console.error(`Failed to delete stale IdempotencyMapping row for ADO id ${staleId}:`, error);
      }
    }

    // Same cleanup for a 'dedup_skip' (Chroma similarity) match that just
    // got downgraded -- previously had no equivalent per-id delete path
    // (confirmed live: a deleted-in-ADO item kept surfacing as a dedup
    // match on every subsequent job against the same area path, because
    // its Chroma entry outlived the ADO item it pointed at).
    const staleDedupSkipIds = diff
      .filter((entry, i) => entry.action === 'dedup_skip' && verifiedDiff[i].action === 'create')
      .map((entry) => entry.existingAdoId as number);
    for (const staleId of staleDedupSkipIds) {
      try {
        await deps.ingestionClient.deleteDedupEntry(String(staleId), job.areaPath);
      } catch (error) {
        // eslint-disable-next-line no-console -- operational visibility for a best-effort cleanup path, not app logging
        console.error(`Failed to delete stale dedup vector entry for ADO id ${staleId}:`, error);
      }
    }

    const resolvedDiffBeforeNotices =
      resolvedCustomerIdField !== null
        ? await Promise.all(
            verifiedDiff.map(async (entry) => ({
              ...entry,
              traceLinks: entry.traceLinks
                ? await resolveCrossJobTraceLinks(entry.traceLinks, async (customerId) =>
                    deps.mcpClient.queryIds({ [resolvedCustomerIdField as string]: customerId }, project, credential),
                  )
                : entry.traceLinks,
            })),
          )
        : verifiedDiff;
    // The customer requirements the rows name (owner decision 2026-12-17): each distinct code is looked up in the whole project, and each row
    // gets an Affects link per code, resolved, to choose between, or unresolved (customer-links.ts). Best effort: a lookup that fails leaves the
    // job as it was, with those links unresolved.
    const affectsType = linkTypeCatalog.find((t) => t.referenceName.endsWith('Affects-Forward'));
    let resolvedDiffWithCustomerLinks = resolvedDiffBeforeNotices;
    let customerWarnings: WarningRecord[] = [];
    // On whenever the file has a customer-code rule that is switched on; the project has no Affects type, or the job no project: nothing is linked.
    if (tree.customer_code_pattern && affectsType && project) {
      const affects = { referenceName: affectsType.referenceName, displayName: 'Affects' };
      const customerLinks = [];
      let lookups: Awaited<ReturnType<typeof lookupCustomerCodes>> = new Map();
      if (namesCustomerCodes && resolvedCustomerIdField !== null) {
        const codeNodes = tree.nodes.filter((n) => (n.customer_codes ?? []).length > 0);
        lookups = await lookupCustomerCodes({
          codes: codeNodes.flatMap((n) => n.customer_codes ?? []),
          pattern: tree.customer_code_pattern,
          customerIdField: resolvedCustomerIdField,
          project,
          queryIds: (fieldMatch) => deps.mcpClient.queryIds(fieldMatch, project, credential),
          getItems: (ids) => deps.mcpClient.getWorkItemsBatch(ids, credential),
        });
        customerLinks.push(...customerTraceLinks({ nodes: codeNodes, lookups, affects }));
      }
      customerWarnings = customerLinkWarnings({ nodes: tree.nodes, lookups }) as WarningRecord[];
      // An item that already exists keeps its parent: the new Feature above it is joined to it instead.
      customerLinks.push(...existingItemLinks(resolvedDiffBeforeNotices, affects));
      resolvedDiffWithCustomerLinks = releaseDuplicatesOfOwnTarget(attachCustomerLinks(resolvedDiffBeforeNotices, customerLinks));
      if (resolvedCustomerIdField !== null) resolvedDiffWithCustomerLinks = stampCustomerIdField(resolvedDiffWithCustomerLinks, resolvedCustomerIdField);
    }
    // SURVEY drafts a document's own notices (a disclaimer, a revision table) as Requirements; they are left out by default, with one Info warning.
    const { diff: resolvedDiff, warning: boilerplateWarning } = excludeBoilerplate(resolvedDiffWithCustomerLinks, job.mode);

    // Third and final cooperative-cancellation checkpoint. The two earlier
    // checkpoints (before ingest(), right after level()) do not cover the
    // dedup/verification/trace-link-resolution tail that runs between them
    // and this write (dryRunService.diff's embed-based dedup checks,
    // verifyExistingAdoIdsStillExist's ADO batch lookup, the stale-mapping
    // cleanup loops, resolveCrossJobTraceLinks' cross-job WIQL queries) --
    // real jobs have seen a 543-node embed round-trip in this window alone.
    // Without this check, a cancel() landing anywhere in that tail (a user
    // action, or the automated stale-job watchdog) is silently overwritten
    // by the unconditional write below, resurrecting a job the user already
    // cancelled. The existing catch block's JobCancelledError handling
    // (does not overwrite status, writes an audit entry, publishes
    // 'cancelled') already covers this throw correctly -- no other change
    // needed.
    await assertNotCancelled(deps.prisma, job.id);

    // `resolvedDiff` is a plain JSON-serializable array of DryRunDiffEntry;
    // cast past Prisma's generated InputJsonValue type (its structural check
    // does not resolve concrete array-of-interface types against the JSON
    // union even though the runtime value is valid JSON).
    // P0 2026-12-14: written only while the area path is still the one the duplicate check used (job.areaPath, read at the checkpoint).
    await updateUnlessCancelled(deps.prisma, job.id, {
        status: 'diff_ready',
        dryRunDiff: resolvedDiff as any,
        warnings: [
          ...dropNoticeIdsFromMissingIdWarning(
            (tree.warnings ?? []).map(
              (w): WarningRecord => ({ kind: w.kind, severity: w.severity, nodeIds: w.node_ids, detail: w.detail, raw: w.raw }),
            ),
            boilerplateWarning?.nodeIds ?? [],
          ),
          ...verificationWarnings,
          ...figureStorageWarnings,
          ...figureCaptionWarnings,
          ...primerWarnings,
          ...studyWarnings,
          ...(boilerplateWarning ? [boilerplateWarning] : []),
          ...customerWarnings,
        ] as any,
        kbCitations: (tree.kb_citations ?? []).map((c) => ({
          sourceFile: c.source_file,
          similarity: c.similarity,
          relevance: c.relevance,
          inclusion: c.inclusion,
          // Which knowledge base, when the organisation's was read beside the user's own; left out otherwise (kb-scope.ts).
          ...(c.scope ? { scope: c.scope } : {}),
        })) as any,
        // Explicit NULL when ingestion reported no coverage (BASELINE, SURVEY
        // without KB grounding, listing failure) so a re-run never keeps a
        // previous run's stale value -- same overwrite-every-time convention
        // as kbCitations above.
        kbCoverage: tree.kb_coverage
          ? { filesAvailable: tree.kb_coverage.files_available, filesCited: tree.kb_coverage.files_cited }
          : Prisma.DbNull,
        figureDescriptions: figureDescriptions as any,
        tableDescriptions: tableDescriptions as any,
        // Doc-wide figure/table ids the mapping stage judged decorative/
        // irrelevant, or that failed mapping -- NOT an exhaustive
        // accounting of every table/figure not attached to a node (see
        // Job.excludedTableIds' schema.prisma doc comment for the
        // EMPTY_TABLE_CONTENT caveat).
        excludedFigureIds: (tree.excluded_figure_ids ?? []) as any,
        excludedTableIds: (tree.excluded_table_ids ?? []) as any,
        // ETA telemetry write path, part 2 (DESIGN.md §11.2.3.b). Real
        // pipeline completion, independent of whether/how a human later
        // reviews it -- diffReadyAt is deliberately NOT set in confirm()
        // or reject(). doc.figures.length (every figure), not
        // figureDescriptions.length (already filtered to captioned-or-named
        // figures above) -- must match the same quantity
        // jobs.controller.ts's preview() counts, or the ETA fit trains on
        // a different quantity than it predicts against. Part B's
        // excludedFigureIds/excludedTableIds above do NOT belong in this
        // subtraction either, for the same reason: an excluded figure was
        // still parsed, still captioned by the vision model, and still
        // carried through the mapping call that excluded it, so it cost
        // what every other figure cost. Netting it out here would make
        // figureCount mean something preview() cannot compute.
        blockCount: (doc.blocks ?? []).length,
        figureCount: (doc.figures ?? []).length,
        tableCount: (doc.tables ?? []).length,
        cellCount: (doc.tables ?? []).reduce((n, t) => n + (t.cells ?? []).reduce((rn, row) => rn + row.length, 0), 0),
        diffReadyAt: new Date(),
    }, job.areaPath);
    await deps.prisma.auditEntry.create({
      data: {
        jobId: job.id,
        message: `Dry-run diff ready: ${resolvedDiff.length} node(s), ${resolvedDiff.filter((e) => e.action === 'create').length} to create`,
      },
    });

    // One structured, durable row per skipped duplicate (see schema.prisma's
    // DedupSkipAudit doc comment) -- distinct from the free-text AuditEntry
    // above, and from the in-memory dedupSkipCount the frontend derives from
    // dryRunDiff. createMany is a no-op for an empty array (no dedup_skip
    // entries in this diff), matching upsertDedupEntriesBatch's own
    // no-call-for-empty-input convention elsewhere in this pipeline.
    const dedupSkips = resolvedDiff.filter(
      (e) => e.action === 'dedup_skip' && e.existingAdoId !== null && e.similarity !== null,
    );
    if (dedupSkips.length > 0) {
      await deps.prisma.dedupSkipAudit.createMany({
        data: dedupSkips.map((e) => ({
          jobId: job.id,
          localId: e.localId,
          similarity: e.similarity as number,
          existingAdoId: e.existingAdoId as number,
        })),
      });
    }

    // The 100% progress event goes out BEFORE diff_ready: the browser event
    // stream closes on diff_ready, so anything published after it is never seen
    // (verified against the real stack: progress otherwise ends at 99).
    await markPhase(deps.prisma, job.id, 'dedup');
    await deps.progressService?.finish(job.id);
    await deps.jobEventsPublisher.publish(job.id, 'diff_ready');
    return resolvedDiff;
  } catch (error) {
    if (error instanceof JobSupersededError) {
      // A newer attempt owns the job now: this run writes nothing, publishes nothing, and does not fail the queue entry.
      // eslint-disable-next-line no-console -- worker process logging
      console.info(error.message);
      return [];
    }
    if (error instanceof JobCancelledError) {
      // Status is already 'cancelled' (set by JobsService.cancel(), which
      // is what threw this via assertNotCancelled) -- must NOT be
      // overwritten to 'failed' the way every other error below is.
      await deps.prisma.auditEntry.create({
        data: { jobId: job.id, message: 'Pipeline stopped: job was cancelled' },
      });
      await deps.jobEventsPublisher.publish(job.id, 'cancelled');
      return [];
    }
    // Guard against a DIFFERENT error (not JobCancelledError) throwing from
    // the tail after a concurrent cancel() already wrote status:
    // 'cancelled' -- an unconditional write here would resurrect the job to
    // 'failed', the same symptom the JobCancelledError branch above exists
    // to prevent, just reached via the error path instead of the success
    // path (SWEEP.md section 8a). `count === 0` means the row was already
    // 'cancelled' when this ran.
    const structureStop = error instanceof StructureReadingError && ['read_failed', 'part_too_slow', 'overlap_unresolved'].includes(error.code) ? structureFailure(error) : null;
    const attemptNow = runAttempts.get(job.id);
    const failureWrite = await deps.prisma.job.updateMany({
      where: { id: job.id, status: { not: 'cancelled' }, ...(attemptNow === undefined ? {} : { attempt: attemptNow }) },
      // Why it failed, stored with the status in one write: the cause, its class and the stage reached. The audit line below says the same in
      // text; these are what the job page and the Jobs list read without parsing it.
      data: structureStop
        ? { status: 'failed', failedStage: 'structure', failureClass: structureStop.failureClass, failureMessage: structureStop.message }
        : error instanceof DestinationChangedError
          ? {
              status: 'failed', failedStage: 'dedup_check', failureClass: 'destination_changed',
              failureMessage: 'The area path changed while the duplicate check ran, so its results no longer match where the items would land. Retry runs the analysis for the new area path.',
            }
          : { status: 'failed', failedStage: reachedStage, failureClass: classifyFailure(error), failureMessage: describeFailure(error) },
    });
    if (failureWrite.count === 0) {
      // Do not rethrow: this runs inside a BullMQ sandboxed processor
      // (pipeline.processor.ts). A thrown error here would surface as a
      // spurious BullMQ job failure for a job that's actually fine (it's
      // cancelled, not failed) -- and if retries are ever configured on
      // this queue, rethrowing would also re-run an already-cancelled job.
      await deps.prisma.auditEntry.create({
        data: {
          jobId: job.id,
          message: `Pipeline error occurred after cancellation, job remains cancelled: ${describeFailure(error)}`,
        },
      });
      return [];
    }
    await deps.prisma.auditEntry.create({
      data: { jobId: job.id, message: `Pipeline failed: ${describeFailure(error)}` },
    });
    await deps.jobEventsPublisher.publish(job.id, 'failed');
    throw error;
  } finally {
    runAttempts.delete(job.id);
    deps.jobEventsPublisher.setAttempt?.(job.id, undefined);
  }
}

const FIGURE_COPY_CHUNK = 20;

/** Gives `targetJobId` its own copy of the figure images a stored result needs, from `sourceJobId`. Returns how many rows it copied, or
 *  null when the result cannot be served with its images (the entry does not say which figures it needs, or a needed row is gone). */
async function copyFigureRows(
  prisma: PipelineWorkerDeps['prisma'],
  sourceJobId: string | undefined,
  figureIds: string[] | undefined,
  targetJobId: string,
): Promise<number | null> {
  if (!figureIds) return null;
  if (figureIds.length === 0) return 0;
  if (!sourceJobId) return null;
  // Only the rows the result needs: each carries its image bytes.
  const rows = await prisma.jobFigureFile.findMany({ where: { jobId: sourceJobId, figureId: { in: figureIds } } });
  if (new Set(rows.map((r) => r.figureId)).size < figureIds.length) return null;
  for (let i = 0; i < rows.length; i += FIGURE_COPY_CHUNK) {
    await prisma.jobFigureFile.createMany({
      data: rows.slice(i, i + FIGURE_COPY_CHUNK).map((r) => ({ jobId: targetJobId, figureId: r.figureId, bytes: r.bytes, mimeType: r.mimeType })),
      skipDuplicates: true, // a retried job copies again
    });
  }
  return rows.length;
}
