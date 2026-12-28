// The shapes the pipeline's jobs service takes and returns.
import type { DocumentOverview } from './document-overview.service';
import type { FileContext } from '@req2ado/shared-ts';
import type { WarningRecord } from '../writeback/dry-run.service';
import type { TargetProfile } from './target-profile';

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
