import axios from 'axios';
import { httpClient } from './httpClient';
import { loadRuntimeConfig } from './config';
import { useAuthStore } from '../store/authStore';
import type { JobSummary, JobDetail } from '../store/jobsStore';
import type { WarningRecord } from '../utils/warnings';
import type { RetryablePass } from '../utils/warningKinds';

export interface AuditEntry {
  id: string;
  message: string;
  createdAt: string;
}

// Raw model-response captured behind a soft-failure warning (KB relevance
// verification, trace-link inference, Epic/Feature scoring) -- see
// ingestion's app.debug_capture. Empty array is the common case (no soft
// failures occurred during this job's run).
export interface DebugCaptureEntry {
  kind: string;
  identifier: string;
  content: string;
}

export async function getDebugCaptures(id: string): Promise<DebugCaptureEntry[]> {
  const response = await httpClient.get<DebugCaptureEntry[]>(`/jobs/${id}/debug`);
  return response.data;
}

/** One row of a job's token ledger: what the LLM proxy reported for the calls of one pipeline stage on one model. */
export interface TokenUsageRow {
  stage: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}

export async function getTokenUsage(id: string): Promise<TokenUsageRow[]> {
  const response = await httpClient.get<TokenUsageRow[]>(`/jobs/${id}/token-usage`);
  return response.data;
}

// `timeoutMs`: a page refreshing itself gives the request a time limit, so a stalled one ends instead of holding its connection (BE-016).
export async function listJobs(options: { timeoutMs?: number } = {}): Promise<JobSummary[]> {
  const response = options.timeoutMs
    ? await httpClient.get<JobSummary[]>('/jobs', { timeout: options.timeoutMs })
    : await httpClient.get<JobSummary[]>('/jobs');
  return response.data;
}

// The lasting review record (who decided what) as a CSV file: one job's, or every job of yours. It outlives a deleted job.
export async function downloadReviewRecord(jobId?: string): Promise<void> {
  const response = await httpClient.get<Blob>('/review-log', { params: jobId ? { jobId } : {}, responseType: 'blob' });
  const url = URL.createObjectURL(response.data);
  const link = document.createElement('a');
  link.href = url;
  link.download = jobId ? `job-${jobId}-review-record.csv` : 'review-record.csv';
  link.click();
  URL.revokeObjectURL(url);
}

// DESIGN.md §11.2.3.d -- computed server-side (orchestrator's EtaService),
// from this deployment's own real completed-job durations. basis is
// deliberately without a "fitted" state: the shrinkage weight w=n/(n+8) capped at
// 50 samples tops out at ~0.86, so a pure fit is never returned. near_size: the
// estimate comes from recent runs of files this size on this model.
export interface EtaEstimate {
  mode: 'baseline' | 'survey';
  estimateMinutes: number;
  lowerMinutes: number;
  upperMinutes: number;
  basis: 'bootstrap' | 'blended' | 'near_size';
  sampleCount: number;
  // Finished runs of about this document's size (half to double its blocks) behind the fit; 0 means the number is extrapolated. Absent on an older server.
  nearSizeSampleCount?: number;
  modelSampleCount: number;
  modelAdjustment: number;
  windowDays: number;
  /** A SURVEY forecast of what the run will spend, when the request gave the document's size. Absent for BASELINE and an older server. */
  tokens?: TokenForecast;
}

export interface TokenRange {
  low: number;
  likely: number;
  high: number;
}

/** A rough forecast of a SURVEY run's model usage (orchestrator token-estimate.ts). `costUsd` exists only when a price is configured for the model. */
export interface TokenForecast {
  documentTokens: number;
  inputTokens: TokenRange;
  outputTokens: TokenRange;
  costUsd?: { low: number; high: number };
  /** True when the forecast is above the deployment's threshold, so Start asks first. */
  requiresConfirmation: boolean;
}

// DESIGN.md §11.1 -- one row of the wizard step-1 document map, the "honest
// answer to what did it read." number is Block.number_label (e.g. "1.1.1"),
// null for a heading the parser couldn't assign a clause number to.
export interface DocumentMapSection {
  number: string | null;
  title: string;
  blockCount: number;
  figureCount: number;
}

export interface PreviewResult {
  blockCount: number;
  sectionCount: number;
  figureCount: number;
  depth: number;
  fileType: string;
  estimate: EtaEstimate;
  tableCount: number;
  rowCount?: number;
  columnCount?: number;
  openTbdCount: number;
  documentMap: DocumentMapSection[];
  /** The step-3 overview, made from the parsed text and structure alone. Absent from a server that predates it. */
  overview?: DocumentOverview & { profile?: { summaryInput?: string } };
  /** The result-cache hash of the file's bytes (not its name), for getCachedResult. Absent from a server that predates it. */
  fileHash?: string;
  /** The document's size in tokens, passed back to getEstimate for the cost forecast. Absent from a server that predates it. */
  documentTokens?: number;
  /** What the build leaves out as front matter (cover, notices, revision history, contents, ...), each part with its own heading and page; null when
   *  nothing is. Absent from a server that predates it. */
  leftOut?: LeftOut | null;
}

/** Front matter the build leaves out of the items: the document's own heading (or first words) for each part, with its page. */
export interface LeftOut {
  parts: { text: string; page: number | null }[];
  pages: number[];
  blockIds: string[];
  tableIds: string[];
  titleBlockId: string | null;
}

export interface SpreadsheetColumnRole {
  role: 'ID' | 'Section' | 'Title' | 'Details' | 'Type' | 'Group' | 'Column';
  header: string;
}

export interface SpreadsheetSectionCount {
  section: string;
  count: number;
}

// What a With AI review run's AI was told about a spreadsheet (shared/schemas/file-context.schema.json; hand-kept copy, like DocumentOverview).
export interface FileContext {
  version: 1;
  aiStatus: 'not_run' | 'complete' | 'unavailable';
  format: string;
  headerLanguage: 'en' | 'he' | 'mixed' | null;
  contentLanguage: 'en' | 'he' | 'mixed' | null;
  sheets: {
    name: string | null;
    rows: number;
    columns: { header: string; role: 'id' | 'title' | 'text' | 'section' | 'group' | 'type' | 'parent' | 'tags' | 'requirement_type' | 'unused'; readBy: 'code' | 'ai'; example: string | null }[];
    sections: { number: string | null; name: string | null; nameOrigin: 'file' | 'ai' | null; rows: number }[];
    idPattern: string | null;
    // Rows of an export that are not imported, by the item type the file wrote.
    leftOut?: { type: string; rows: number }[];
  }[];
  terms: { term: string; definition: string | null; origin: 'file' | 'ai' }[];
  standards: string[];
  purpose: string | null;
  system: string | null;
  themes: { title: string; detail: string; sections: string[] }[];
  // A text document (Word, PDF): its headings as the file marks them, its table count and how it states requirements. Absent on older jobs.
  outline?: { number: string | null; name: string; level: number }[];
  tableCount?: number;
  conventions?: string | null;
  // The uploader's own words about the file.
  notes?: string | null;
  // Exactly what was sent to the model.
  text: string;
  scoringText: string;
  hash: string;
}

export interface SpreadsheetOverviewSummary {
  sheetName: string | null;
  rowCount: number;
  columnCount: number;
  columnRoles: SpreadsheetColumnRole[];
  sections: SpreadsheetSectionCount[];
  idPattern: string | null;
  codedRowCount: number;
  obligationRowCount: number;
  standards: string[];
  unresolvedCount: number;
}

/** The wizard's overview of a document: `lines` is what step 3 shows, each read off the document's text and structure. */
export interface DocumentOverview {
  synopsis: string;
  caveat: string | null;
  lines?: string[];
  /** The optional AI summary the wizard showed, kept so the job page can show it too. Absent when it was not ready at start. */
  aiSummary?: string;
  /** How the file is built, for the SURVEY job's AI stage; carried to the job, never shown. */
  structureHint?: string;
  /** Structured spreadsheet summary for table-only files (columns, roles, sections, content signals). */
  spreadsheetSummary?: SpreadsheetOverviewSummary;
}

/**
 * The optional AI summary of the document: written by the server from the small prepared input the preview returned, and checked against it.
 * Null when there is none, and also when the call fails or is cancelled: the summary is a bonus, never a reason to show an error.
 */
// fresh: "Write it again" -- the server asks the model even when it already holds a summary for this input.
export async function previewSummary(params: { summaryInput: string; model?: string; fresh?: boolean }, signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await httpClient.post<{ summary: string | null }>('/jobs/preview/summary', params, { signal });
    return response.data?.summary ?? null;
  } catch {
    return null;
  }
}

/** Whether a SURVEY job of this file (by preview's fileHash) would be served from the result cache. False on any failure: a courtesy note. */
export async function getCachedResult(
  params: { fileHash: string; mode: 'baseline' | 'survey'; model?: string },
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await httpClient.get<{ cachedResult?: boolean }>('/jobs/cached-result', { params, signal });
    return response.data?.cachedResult === true;
  } catch {
    return false;
  }
}

export async function previewJob(
  file: File,
  // Optional -- NewJobWizard.tsx defaults `mode` to 'baseline' before the
  // user has chosen anything, so the estimate this returns is for whatever
  // mode/model the caller currently has selected, not assumed server-side.
  mode?: 'baseline' | 'survey',
  model?: string,
): Promise<PreviewResult> {
  const form = new FormData();
  form.append('file', file);
  if (mode) form.append('mode', mode);
  if (model) form.append('model', model);
  const response = await httpClient.post('/jobs/preview', form);
  return response.data;
}

/** How a file states its structure, as the pre-study learned it (or the user edited it): what the wizard shows, and what the job is built from. */
export interface RulebookView {
  /** The stored rulebook's id, passed to submitJob. Null when the study learned nothing (nothing is stored for it). */
  id: string | null;
  /** "model" (learned by the model, checked against every row), "user" (an edit that fits the file) or "none" (nothing could be verified). */
  source: 'model' | 'user' | 'none';
  hash: string;
  /** How each table (and the document's headings) will be read, in words. */
  rules: string[];
  warnings: { kind?: string; raw?: string; detail?: Record<string, unknown> }[];
  /** The rulebook's JSON form: what an edit is made on and sent back as. */
  rulebook: Record<string, unknown>;
  /** True when a rulebook stored earlier for this file was returned and no model was asked. */
  reused: boolean;
  /** Why the study was skipped (no model connection for this user), or null. Not a failure: the file is read by its recognised headings and its shape. */
  skipped: string | null;
  /** What the rules make of the file, to check them against it; null for a skipped or empty study and for a rulebook stored before it was kept. */
  details?: RulebookDetails | null;
}

/** One item the rules build, as an example: `row` is the sheet's row number (heading row = 1), null for a document's heading. */
export interface RulebookSample {
  row: number | null;
  title: string;
  /** The parent's title; null for a root. */
  parent: string | null;
}

type LadderCounts = Record<'Epic' | 'Feature' | 'Requirement', number>;

/** What the rules make of the file (ingestion's `_prestudy_response`): capped, display only. */
export interface RulebookDetails {
  /** True when a part of it is an estimate (a document's headings). */
  approximate: boolean;
  tables: {
    name: string;
    totalRows: number;
    typeCounts: LadderCounts;
    /** At most 3 per type. */
    samples: Partial<Record<string, RulebookSample[]>>;
    skipped: {
      count: number;
      /** Reason code -> rows: "type:<the file's value>", "under_skipped", "in_cycle", "no_title" or "no_type". */
      byReason: Record<string, number>;
      /** The first 20; `more` counts the rest. */
      rows: { row: number; reason: string; text: string }[];
      more: number;
    };
  }[];
  /** A document's headings the rules state a type for: an estimate, never exact. */
  document?: { typeCounts: LadderCounts; samples: Partial<Record<string, RulebookSample[]>>; approximate: true } | null;
  /** What the new-job page shows about a studied document (ingestion's app.study.reading); absent for a spreadsheet or an older rulebook. */
  reading?: FileReading | null;
}

/** One Epic or Feature the job will build, with every proposal undecided (the file's original). */
export interface ReadingOutlineItem {
  id: string;
  parent: string | null;
  type: 'Epic' | 'Feature';
  title: string;
  /** The heading it was built from, which a decision names; null for the document's own Epic. */
  headingId: string | null;
  requirements: number;
}

export type ProposalDecision = 'accept' | 'keep';

/** A structure change the study proposes for one heading: never applied until the user accepts it. */
export interface ReadingDecision {
  headingId: string;
  action: 'rename' | 'drop_wrapper';
  title: string;
  newTitle: string | null;
  reason: string;
  decision: ProposalDecision | null;
}

/** The verdict, the decisions, the fixes and the outline of a studied document. */
export interface FileReading {
  // requirements_table: a spreadsheet the study read by its columns (it states no item types); spreadsheet: one it could not read row by row.
  kind: 'requirements_export' | 'requirements_spec' | 'prose_spec' | 'requirements_table' | 'spreadsheet' | 'other' | null;
  coverTitle: string | null;
  requirements: number;
  withIds: number;
  epics: number;
  features: number;
  outline: ReadingOutlineItem[];
  outlineMore: number;
  decisions: ReadingDecision[];
  fixes: { headingId: string; from: string; to: string }[];
  examples: { customerId: string; title: string; under: string | null }[];
  leftOut: { text: string; page?: number | null; pageEnd?: number | null }[];
  context: string[];
}

// Reads how the file states its structure (the model is asked, with the file attached; a rulebook stored for this user and file is returned without
// asking again, unless `relearn`). Takes minutes the first time: the caller shows progress and can abort.
export async function previewRules(file: File, model?: string, relearn = false, signal?: AbortSignal): Promise<RulebookView> {
  const form = new FormData();
  form.append('file', file);
  if (model) form.append('model', model);
  if (relearn) form.append('relearn', 'true');
  const response = await httpClient.post<RulebookView>('/jobs/preview/rules', form, signal ? { signal } : undefined);
  return response.data;
}

/** One part of a customer code's shape, in the form a rule is stored in: runs of letters or digits with a length range, and separators. */
export type CustomerCodeSegment =
  | { kind: 'letters'; min: number; max: number; case?: string }
  | { kind: 'digits'; min: number; max: number }
  | { kind: 'separator'; text: string };

/** Where a row names the customer's requirement and what its code looks like. Sent with the job; `enabled: false` is the user's "no links". */
export interface CustomerCodeRule {
  column: string;
  segments: CustomerCodeSegment[];
  example: string;
  enabled: boolean;
}

export interface CustomerCodeShape {
  signature: string;
  /** In plain words: "1 letter, dash, 3 letters, dash, 3 digits". */
  words: string;
  example: string;
  count: number;
  segments: CustomerCodeSegment[];
}

/** One column of the file that could hold the customer's code, with what the study found in it. */
export interface CustomerCodeColumn {
  label: string;
  rows: number;
  with_code: number;
  /** Every code is the whole cell: the row's own ID, never a reference to the customer's requirement. */
  identity_like: boolean;
  shape: CustomerCodeShape;
  other_shapes: CustomerCodeShape[];
  /** Real cells, with the part that matched (offsets into `text`). */
  samples: { text: string; start: number; end: number }[];
  /** The first rows with no code: they are created without a link. */
  no_code: { row: number; text: string }[];
  no_code_more: number;
}

/** The customer-code pass of the study (by code, no model): the proposal and every candidate column. */
export interface CustomerCodeStudy {
  rule: CustomerCodeRule | null;
  details: { columns: CustomerCodeColumn[]; selected: { column: string; enabled: boolean } | null };
}

export async function previewCustomerCode(file: File, signal?: AbortSignal): Promise<CustomerCodeStudy> {
  const form = new FormData();
  form.append('file', file);
  const response = await httpClient.post<CustomerCodeStudy>('/jobs/preview/customer-code', form, signal ? { signal } : undefined);
  return response.data;
}

/** The Study of a document (ingestion's /study): what the job's later steps are given as context. Display only in the wizard. */
export interface DocumentStudy {
  orientation: { document_type: string; purpose: string; system: string; conventions: string };
  glossary: { term: string; definition: string }[];
  placeholder_tokens: string[];
  verification_statements: string[];
  standards_cited: string[];
  table_roles: { table: string; role: string }[];
  vocabulary: { table: string; column: string; values: string[]; more: number }[];
  // stopped_by 'empty': the document had no text to read (no model was asked).
  stats: { windows_studied: number; windows_total: number; budget_stopped: boolean; orientation_failed: boolean; from_cache: boolean; stopped_by?: string };
  warnings: string[];
}

/** What the wizard's Study step ended with: the Study, or `skipped` when this job reads none (no model connection for a BASELINE job). */
export type StudyPreviewResult = { kind: 'study'; study: DocumentStudy } | { kind: 'skipped' };

/** Thrown when the reading stops with an error; `status` is the HTTP status the server gave (in a stream, carried on its error line). */
export class StudyPreviewError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

// The wizard's "Reading and analyzing the document" step: the same reading the job will do, streamed (fetch, not axios: axios cannot hand a
// browser stream over as it arrives). `onProgress` gets the windows read so far as each heartbeat line arrives; aborting `signal` stops it.
export async function previewStudy(
  input: { file: File; mode: 'baseline' | 'survey'; model?: string; rulebookId?: string },
  // waitingForModel: the study's first call still waits in the model server's queue (another reading goes first): not reading yet.
  onProgress: (done: number, total: number, waitingForModel?: boolean) => void,
  signal?: AbortSignal,
): Promise<StudyPreviewResult> {
  const form = new FormData();
  form.append('file', input.file);
  form.append('mode', input.mode);
  if (input.model) form.append('model', input.model);
  if (input.rulebookId) form.append('rulebookId', input.rulebookId);
  const { apiBaseUrl } = await loadRuntimeConfig();
  const response = await fetch(`${apiBaseUrl}/jobs/preview/study`, { method: 'POST', body: form, credentials: 'include', signal });
  if (response.status === 401) {
    useAuthStore.getState().logout(); // the same expired-session handling httpClient's interceptor gives every other call
    window.location.assign('/login');
  }
  if (!response.ok || !response.body) {
    let message = `The document could not be read (status ${response.status}).`;
    // The server limits readings per minute: say so in words, never its "ThrottlerException: Too Many Requests".
    if (response.status === 429) throw new StudyPreviewError('Too many files were read in the last minute. Wait a minute, then try again.', 429);
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // not JSON: keep the plain sentence
    }
    throw new StudyPreviewError(message, response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  // Released however the reading ends (answer, error line, a line that does not parse, abort): a reader left locked keeps the
  // response, and with it the connection, open until the server closes it (BE-016).
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffered += value;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const text = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        if (!text) continue;
        const line = JSON.parse(text) as { type: string; windowsDone?: number; windowsTotal?: number; waitingForModel?: boolean; study?: DocumentStudy; status?: number; detail?: string };
        if (line.type === 'heartbeat' && typeof line.windowsTotal === 'number' && line.windowsTotal > 0) onProgress(line.windowsDone ?? 0, line.windowsTotal, line.waitingForModel === true);
        else if (line.type === 'skipped') return { kind: 'skipped' };
        else if (line.type === 'result' && line.study) return { kind: 'study', study: line.study };
        else if (line.type === 'error') throw new StudyPreviewError(line.detail || 'The document could not be read.', line.status ?? 502);
      }
      if (done) throw new StudyPreviewError('The reading ended without an answer.', 502);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/** A user's edit of the rulebook, checked against the file. Rejects with the server's reason in `response.data.message` when it does not fit. */
export async function editRules(file: File, rulebook: Record<string, unknown>, model?: string): Promise<RulebookView> {
  const form = new FormData();
  form.append('file', file);
  if (model) form.append('model', model);
  form.append('rulebook', JSON.stringify(rulebook));
  const response = await httpClient.post<RulebookView>('/jobs/preview/rules/edit', form);
  return response.data;
}

// Re-prices without re-uploading -- the reviewer changing mode/model on
// step 2 needs a fresh estimate, and re-uploading a (potentially 40MB)
// file just to change which number is shown would be absurd.
export async function getEstimate(params: {
  blockCount: number;
  figureCount: number;
  mode: 'baseline' | 'survey';
  model?: string;
  documentTokens?: number;
}): Promise<EtaEstimate> {
  const response = await httpClient.get<EtaEstimate>('/jobs/estimate', { params });
  return response.data;
}

export interface SubmitJobParams {
  file: File;
  areaPath: string;
  // SURVEY: the field the business impact goes to, when the project's Requirement type offers more than one (orchestrator target-profile.ts).
  businessImpactField?: string;
  // The customer-code rule the wizard's study proposed and the user confirmed (or switched off): sent for every engine. Absent: the file has none.
  customerCode?: CustomerCodeRule;
  // The ADO project this job writes into -- optional at this layer (a
  // non-ADO-session mock context has no project to send), but the backend
  // validates it against areaPath's own project segment when both are
  // present.
  adoProject?: string;
  mode: 'baseline' | 'survey';
  state?: string;
  iterationPath?: string;
  // How wide the duplicate check looks: the area path and everything under it (the default; not sent) or the whole project.
  dedupScope?: 'area_path' | 'project';
  // With AI review on a spreadsheet: facts the file does not state, given to the AI as background.
  fileNotes?: string;
  // SURVEY-only LLM model override (BASELINE never calls an LLM). Unset
  // means "use whatever the orchestrator is configured with".
  model?: string;
  // Generated by the wizard's SURVEY-only "Confirm understanding" step
  // (previewExposition above) -- undefined/null for BASELINE or a failed
  // generation.
  documentOverview?: DocumentOverview | null;
  // The stored rulebook the wizard showed (RulebookView.id): the job is built from exactly it. Unset: the file is not studied for this job.
  rulebookId?: string;
  // SSE: the structure reading the preview made (previewStructure). The job takes exactly that reading.
  readingSessionId?: string;
  // Plan S1: the setup screen's key for this file; the same key again returns the same job.
  intakeKey?: string;
  // Optional existing Azure DevOps parent work item id (links the document's top-level items, one or many, under this parent).
  parentWorkItemId?: number | null;
}

// SSE (inactive unless the server enables it): the structure preview. The server reads the file's structure once with the chosen model
// and keeps the reading for this user for a short time, for the job to take at submit. A 409 with code 'structure_engine_disabled' means the
// legacy flow applies.
export interface StructurePreview {
  readingSessionId: string;
  expiresAt: number;
  model: string;
  contract: { sections: unknown[]; requirements: unknown[]; findings: unknown[] };
  // The reading's figures and tables, from the same attachment the job makes (counts only). Absent from an older server.
  assets?: StructureAssets;
  // The tree the job builds from this reading (the page's "What it will build"). Absent from an older server or when it could not be built.
  outline?: StructureOutline;
}

export interface StructureOutlineRow {
  title: string;
  type: 'Epic' | 'Feature';
  depth: number;
  requirements: number;
  // A Feature Azure DevOps needs over requirements placed directly under an Epic: structure only, it repeats the Epic's title.
  bridge: boolean;
}

export interface StructureOutline {
  rows: StructureOutlineRow[];
  more: number;
  epics: number;
  features: number;
  requirements: number;
}

export interface StructureAssets {
  figures: number;
  tables: number;
  unattached: number;
  to_decide: number;
  references_unresolved: number;
  tables_read_by_code: number;
  // Sections kept as the document's context that hold no requirement and are not written as items. Absent from an older server.
  sections_not_items?: number;
  model_calls: number;
}

/** How far a structure reading is: parts read of the parts known, the time the rest should take at the model's measured speed (absent
 *  while nothing is measured), and the sections and requirements found so far. */
export interface StructureReadingProgress {
  done: number;
  total: number;
  secondsLeft?: number;
  sectionsFound?: number;
  requirementsFound?: number;
}

/** Why a structure reading stopped, shaped like an HTTP client error (`response.status`, `response.data.code` / `.message`) so the page reads
 *  a streamed failure and a refused request the same way. */
export class StructurePreviewError extends Error {
  readonly response: { status: number; data: { code?: string; message?: string } };
  constructor(status: number, data: { code?: string; message?: string }) {
    super(data.message ?? `The structure could not be read (status ${status}).`);
    this.response = { status, data };
  }
}

// The structure reading, streamed (fetch, not axios: axios cannot hand a browser stream over as it arrives). A file of many parts takes
// several model calls of minutes each: `onProgress` gets the parts read so far as each line arrives; aborting `signal` stops the reading.
export async function previewStructure(
  file: File,
  model: string | undefined,
  signal?: AbortSignal,
  onProgress?: (progress: StructureReadingProgress) => void,
): Promise<StructurePreview> {
  const form = new FormData();
  form.append('file', file);
  if (model) form.append('model', model);
  const { apiBaseUrl } = await loadRuntimeConfig();
  const response = await fetch(`${apiBaseUrl}/jobs/preview/structure/stream`, { method: 'POST', body: form, credentials: 'include', signal });
  if (response.status === 401) {
    useAuthStore.getState().logout(); // the same expired-session handling httpClient's interceptor gives every other call
    window.location.assign('/login');
  }
  if (!response.ok || !response.body) {
    let data: { code?: string; message?: string } = {};
    try {
      const body = (await response.json()) as { code?: unknown; message?: unknown };
      data = {
        ...(typeof body?.code === 'string' ? { code: body.code } : {}),
        ...(typeof body?.message === 'string' ? { message: body.message } : Array.isArray(body?.message) ? { message: body.message.join('; ') } : {}),
      };
    } catch {
      // not JSON: the page says its plain sentence
    }
    throw new StructurePreviewError(response.status, data);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  // Released however the reading ends (answer, error line, a line that does not parse, abort): a reader left locked keeps the
  // response, and with it the connection, open until the server closes it (BE-016).
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffered += value;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const text = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        if (!text) continue;
        const line = JSON.parse(text) as { type: string; status?: number; code?: string; message?: string } & Partial<StructureReadingProgress> &
          Partial<StructurePreview>;
        if (line.type === 'progress' && typeof line.total === 'number' && line.total > 0) {
          onProgress?.({
            done: line.done ?? 0,
            total: line.total,
            ...(typeof line.secondsLeft === 'number' ? { secondsLeft: line.secondsLeft } : {}),
            ...(typeof line.sectionsFound === 'number' ? { sectionsFound: line.sectionsFound } : {}),
            ...(typeof line.requirementsFound === 'number' ? { requirementsFound: line.requirementsFound } : {}),
          });
        }
        else if (line.type === 'result') {
          const { type: _type, ...reading } = line;
          return reading as StructurePreview;
        } else if (line.type === 'error') {
          throw new StructurePreviewError(line.status ?? 502, { ...(line.code ? { code: line.code } : {}), ...(line.message ? { message: line.message } : {}) });
        }
      }
      if (done) throw new StructurePreviewError(502, { message: 'The reading ended without an answer.' });
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

// Which structure engine a job for this area path gets (the server's own rule at submit): SSE (the default), or the legacy
// engine on the explicit rollback or outside the initial activation scope. An empty area path asks about the deployment as a whole.
export interface StructureEngineStatus {
  // 'sse': the Semantic Structure Engine. An older server says 'candidate_c' (its working name): read anything but 'legacy' as SSE.
  engine: 'sse' | 'legacy' | 'candidate_c';
  reason: 'default' | 'rollback' | 'outside_scope';
  storageAuthorized: boolean;
  /** The engine depends on the area path (an activation scope): with no area path chosen, this answer does not settle it. */
  scoped?: boolean;
}

export async function getStructureStatus(areaPath: string, signal?: AbortSignal): Promise<StructureEngineStatus> {
  const response = await httpClient.get('/jobs/structure/status', { params: { areaPath }, signal });
  return response.data;
}

// The reviewer left the wizard or changed the file or model: the temporary reading is deleted now instead of expiring.
export async function cancelStructure(readingSessionId: string): Promise<void> {
  await httpClient.post('/jobs/preview/structure/cancel', { readingSessionId });
}

export async function submitJob(params: SubmitJobParams): Promise<{ jobId: string }> {
  const form = new FormData();
  form.append('file', params.file);
  form.append('areaPath', params.areaPath);
  if (params.adoProject) form.append('adoProject', params.adoProject);
  form.append('mode', params.mode);
  if (params.state) form.append('state', params.state);
  if (params.iterationPath) form.append('iterationPath', params.iterationPath);
  if (params.dedupScope === 'project') form.append('dedupScope', params.dedupScope);
  if (params.fileNotes) form.append('fileNotes', params.fileNotes);
  if (params.model) form.append('model', params.model);
  if (params.documentOverview) form.append('documentOverview', JSON.stringify(params.documentOverview));
  if (params.rulebookId) form.append('rulebookId', params.rulebookId);
  if (params.intakeKey) form.append('intakeKey', params.intakeKey);
  if (params.readingSessionId) form.append('readingSessionId', params.readingSessionId);
  if (params.parentWorkItemId != null) form.append('parentWorkItemId', String(params.parentWorkItemId));
  if (params.businessImpactField) form.append('businessImpactField', params.businessImpactField);
  if (params.customerCode) form.append('customerCode', JSON.stringify(params.customerCode));
  const response = await httpClient.post('/jobs', form);
  return response.data;
}

// What the app can state about one selectable model; every field is something it did or observed, not a quality rating.
export interface ModelDetail {
  id: string;
  name: string;
  describesFigures: boolean;
  runs: number;
  speedVsTypical: number | null;
  finishedShare: number | null;
}

export interface ModelListing {
  models: string[];
  recommended: string | null;
  details: ModelDetail[];
}

export async function listModels(): Promise<ModelListing> {
  const response = await httpClient.get<Partial<ModelListing> & { models: string[] }>('/jobs/models');
  // An older orchestrator sends only the ids: the extras are optional, the list is not.
  return { models: response.data.models, recommended: response.data.recommended ?? null, details: response.data.details ?? [] };
}

export async function getJob(id: string): Promise<JobDetail> {
  const response = await httpClient.get<JobDetail>(`/jobs/${id}`);
  return response.data;
}

// `startStateNotes`: one line per type whose workflow lacks the job's chosen state, so its items started in their own default state.
// `reviewed` (plan S2): the versions of the write summary the person approved. The server refuses the write (409 review_changed or
// destination_changed) when the plan changed since, so what is written is what was approved.
// `queued`: the server handed the write to its worker and answered at once (status 'writing'); the result comes later, from
// waitForQueuedWrite. Without it the answer is the finished write's own result.
export interface ConfirmResult {
  status: string;
  createdCount: number;
  linkedInsteadCount?: number;
  startStateNotes?: string[];
  queued?: boolean;
}

export async function confirmJob(
  id: string,
  reviewed: { diffVersion: number; destinationVersion: number },
): Promise<ConfirmResult> {
  const response = await httpClient.post(`/jobs/${id}/confirm`, { diffVersion: reviewed.diffVersion, destinationVersion: reviewed.destinationVersion });
  return response.data;
}

// The job's most recent write, read from its audit log: what a queued write's toast or error is built from.
export interface LastWrite {
  outcome: 'succeeded' | 'failed';
  at: string;
  createdCount?: number;
  linkedInsteadCount?: number;
  startStateNotes?: string[];
  reason?: string;
}

export async function getLastWrite(id: string): Promise<LastWrite | null> {
  const response = await httpClient.get<LastWrite | null>(`/jobs/${id}/last-write`);
  return response.data ?? null;
}

// A queued write that ended without writing everything; `reason` is the server's own message, written for people.
export class QueuedWriteFailedError extends Error {
  constructor(readonly reason: string | null) {
    super(reason ?? 'Write failed');
    this.name = 'QueuedWriteFailedError';
  }
}

export const QUEUED_WRITE_POLL_MS = 2000;

// Waits for a queued write to end: reads the job every couple of seconds (one small request at a time, independent of the live stream,
// so a dropped stream cannot leave the page waiting) until it is no longer 'writing', then reads how the write went. Returns the
// finished write's result, throws QueuedWriteFailedError when it failed, and returns null when `isCancelled` says the page went away.
export async function waitForQueuedWrite(
  id: string,
  isCancelled: () => boolean,
  pollMs: number = QUEUED_WRITE_POLL_MS,
): Promise<ConfirmResult | null> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    if (isCancelled()) return null;
    const job = await getJob(id).catch(() => null);
    if (isCancelled()) return null;
    if (!job || job.status === 'writing') continue;
    const last = await getLastWrite(id);
    if (!last || last.outcome === 'failed') throw new QueuedWriteFailedError(last?.reason ?? null);
    return {
      status: job.status,
      createdCount: last.createdCount ?? 0,
      linkedInsteadCount: last.linkedInsteadCount,
      startStateNotes: last.startStateNotes,
    };
  }
}

// Rebuilds this job's duplicate index from its own records (no Azure DevOps call); a repair for a confirm whose index update failed.
export async function reindexDedup(id: string): Promise<{ indexed: number }> {
  const response = await httpClient.post<{ indexed: number }>(`/jobs/${id}/dedup/reindex`);
  return response.data;
}

export async function getAudit(id: string): Promise<AuditEntry[]> {
  const response = await httpClient.get<AuditEntry[]>(`/jobs/${id}/audit`);
  return response.data;
}

// Durable counterpart to the live SSE narration stream (JobEventPersistenceService
// writes every stage/narration event to Postgres as it's published) --
// unlike the SSE stream's 50-entry replay buffer, this survives past the
// job's own completion/failure and past Redis's 1-hour narration-log TTL.
// `detail` is the exact narration/stage payload as received (phase-specific
// fields like sampleTitles/subtreeIndex/errorType, not just `message`).
export interface JobEventRecord {
  id: string;
  jobId: string;
  phase: string;
  message: string;
  detail: Record<string, unknown> | null;
  severity: 'info' | 'warning' | 'error';
  createdAt: string;
}

export async function getEventHistory(id: string): Promise<JobEventRecord[]> {
  const response = await httpClient.get<JobEventRecord[]>(`/jobs/${id}/event-history`);
  return response.data;
}

export async function setRequirementMetadata(
  jobId: string,
  patch: { requirementType?: string | null; discipline?: string | null; localIds?: string[] },
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/requirement-metadata`, patch);
  return response.data;
}

export async function editDiffEntry(
  jobId: string,
  localId: string,
  patch: {
    title?: string;
    description?: string;
    customerId?: string | null;
    tags?: string[];
    seCoverageRef?: string | null;
    requirementType?: string | null;
    discipline?: string | null;
    // Applying an assistant's suggestion: keep what it replaces (for Undo) and mark that suggestion accepted.
    snapshot?: boolean;
    suggestionId?: string;
  },
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}`, patch);
  return response.data;
}

// Keeps the assistant's newest suggestion with the item, so it survives closing the chat and stepping to another item. See JobsService.setSuggestion.
export async function setSuggestion(
  jobId: string,
  localId: string,
  suggestion: { proposedTitle: string | null; proposedDescription: string | null },
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.put(`/jobs/${jobId}/diff/${localId}/suggestion`, suggestion);
  return response.data;
}

// What the reviewer did with the suggestion. An accept is recorded by the edit that applies it. See JobsService.decideSuggestion.
export async function decideSuggestion(
  jobId: string,
  localId: string,
  decision: 'rejected' | 'discussed',
  suggestionId?: string,
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/suggestion`, { decision, suggestionId });
  return response.data;
}

// Undo of an applied suggestion: the text and the scores it replaced come back. Refused (409) once the item was edited since.
export async function revertDiffEntry(jobId: string, localId: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/revert`);
  return response.data;
}

// "To be discussed": park a proposed rewrite in the ADO Discussion at write time without touching the baseline text. See JobsService.addDiscussionEntry.
export async function addDiscussionEntry(
  jobId: string,
  localId: string,
  entry: { proposedTitle?: string; proposedDescription?: string },
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/discussion`, entry);
  return response.data;
}

export async function removeDiscussionEntry(jobId: string, localId: string, entryId: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.delete(`/jobs/${jobId}/diff/${localId}/discussion/${entryId}`);
  return response.data;
}

// "Create as new item" on a skipped near-duplicate: it becomes a new item that remembers what it matched, optionally linked into the job's tree
// and optionally Related to the item it matched. The existing item is never changed. See JobsService.overrideDuplicate.
export async function overrideDuplicate(jobId: string, localId: string, options: { linkTree: boolean; relateToExisting: boolean }): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/duplicate-override`, options);
  return response.data;
}

// A proposed near-duplicate skip holds only once approved; until then the write is blocked (here and on the server).
// The existing items that carry a customer code a row names (orchestrator customer-links.ts): what the reviewer needs to tell them apart.
export interface CustomerCandidate {
  adoId: number;
  type: string;
  title: string;
  areaPath: string;
  parentId: number | null;
  // The field as Azure DevOps holds it ("SHAPE-023#"), so the reviewer sees what matched.
  customerId: string;
}

// What a customer link adds to a trace link: where it came from, who carries the code, and why a link stayed unresolved.
export interface CustomerLinkFields {
  origin?: 'customer_code' | 'existing_item';
  candidates?: CustomerCandidate[];
  lookup?: 'not_found' | 'failed';
}

// Chooses which existing items a row's customer code links to (several carry it), or none (an empty list). An unchosen code blocks the write.
export async function chooseCustomerLink(jobId: string, localId: string, code: string, adoIds: number[]): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/customer-link`, { code, adoIds });
  return response.data;
}

// Opts in to filling an existing item's empty Customer ID with `value` (null takes it back); written at the write, only if still empty.
export async function setCustomerIdFill(jobId: string, localId: string, value: string | null): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.put(`/jobs/${jobId}/diff/${localId}/customer-id-fill`, { value });
  return response.data;
}

export async function setDuplicateSkipApproval(jobId: string, localId: string, approved: boolean): Promise<{ dryRunDiff: unknown; changed: number }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/skip-approval`, { approved });
  return response.data;
}

// Approves exactly the listed skips (all or none); `expectedCount` is the count the reviewer confirmed, checked by the server.
export async function approveDuplicateSkips(jobId: string, localIds: string[]): Promise<{ dryRunDiff: unknown; changed: number }> {
  const response = await httpClient.post(`/jobs/${jobId}/skip-approvals`, { localIds, expectedCount: new Set(localIds).size });
  return response.data;
}

export async function undoDuplicateOverride(jobId: string, localId: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.delete(`/jobs/${jobId}/diff/${localId}/duplicate-override`);
  return response.data;
}

export async function setDiffEntryExcluded(jobId: string, localId: string, excluded: boolean): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/exclude`, { excluded });
  return response.data;
}

// The review gate for a generated acceptance-criteria proposal: it is written to ADO only while accepted. See JobsService.setProposalAccepted.
export async function setProposalAccepted(jobId: string, localId: string, accepted: boolean): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/proposal`, { accepted });
  return response.data;
}

// The reviewer's decision on an entry's business impact: an edit of the drafted text (empty removes it), and whether it is written to the
// field Start chose. See JobsService.setImpact.
export async function setImpact(jobId: string, localId: string, change: { text?: string; accepted?: boolean }): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/impact`, change);
  return response.data;
}

// Advisory "I've checked these" flag, set for many items in one request --
// see JobsService.setDiffEntriesReviewed. Never changes what Confirm writes.
export async function setDiffEntriesReviewed(jobId: string, localIds: string[], reviewed: boolean): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/reviewed`, { localIds, reviewed });
  return response.data;
}

// Marks integrity warnings handled. By kind (all records of it) or, with
// `raws`, only the records with that exact text -- see
// JobsService.setWarningsAcknowledged for why not by array index.
export async function setWarningsAcknowledged(
  jobId: string,
  input: { kind: string; raws?: string[]; acknowledged: boolean },
): Promise<{ warnings: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/warnings/acknowledged`, input);
  return response.data;
}

// Re-runs a failed optional enhancement pass for a batch of the items its
// warning lists (see JobsService.retryEnhancement). The caller sends one
// batch at a time and loops; `enhanced` ids changed, `failed` ids got
// nothing usable from the model, `skipped` ids were excluded, edited since,
// or otherwise left alone.
export interface RetryEnhancementResult {
  dryRunDiff: unknown;
  warnings: unknown;
  enhanced: string[];
  failed: string[];
  skipped: string[];
}

export async function retryEnhancement(
  jobId: string,
  input: { kind: string; pass: RetryablePass; localIds: string[] },
): Promise<RetryEnhancementResult> {
  const response = await httpClient.post(`/jobs/${jobId}/warnings/retry-enhancement`, input);
  return response.data;
}

// CR-7d rescore: re-judges ONE Requirement entry's CURRENT description
// (post-edit), forced against its own existing category rubric server-side
// -- see JobsService.rescoreDiffEntry's own docstring. Throws on failure;
// the caller is responsible for reverting its own "Re-checking" UI state
// back to Stale, never fabricating a fresh number locally.
export async function rescoreDiffEntry(jobId: string, localId: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/rescore`);
  return response.data;
}

export interface AddDiffEntryInput {
  // null creates a top-level item (Epic, or a Feature when no Epic exists
  // yet) -- BASELINE jobs never send null (their type is inherited from a
  // real parent's own childType, so there's no top-level type to infer
  // without one; see jobs.service.ts's addDiffEntry doc comment).
  parentLocalId: string | null;
  type: string;
  title: string;
  description: string;
}

export async function addDiffEntry(jobId: string, input: AddDiffEntryInput): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff`, input);
  return response.data;
}

export interface MoveDiffEntryInput {
  // null moves the entry to the top level.
  parentLocalId: string | null;
  // Omit both for "append last under the new parent" -- only needed to
  // land the entry at a specific position among siblings (a reorder, or a
  // reparent that also needs a specific slot).
  anchorLocalId?: string | null;
  placement?: 'before' | 'after';
}

// How the file was read for a job (the new-job page's reading, from the rulebook the job was built from) and the code shape it learned; a
// null reading for a job built without one.
export async function getJobFileReading(jobId: string): Promise<{ reading: FileReading | null; codes: string[] }> {
  const response = await httpClient.get(`/jobs/${jobId}/file-reading`);
  return response.data;
}

// Changes an item's type within the ladder (owner decision, 2026-11-25). The server allows only a type the item's parent allows and that allows
// its children, only for an item this job creates and has not written; Undo is the same call with the entry's `retypedFrom`.
export async function changeDiffEntryType(jobId: string, localId: string, type: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/type`, { type });
  return response.data;
}

export async function moveDiffEntry(jobId: string, localId: string, input: MoveDiffEntryInput): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${localId}/move`, input);
  return response.data;
}

// Moves one figure of an entry to another entry before the write (same list kind), or detaches it when targetLocalId is null
// (the image stays stored but is no longer attached). Returns the updated diff; the server refuses written, excluded or
// identical targets and a figure that is not on the source. See JobsService for the rules.
// Moves a table the reading attached to this entry to another entry (Undo is the same move back); the server moves its HTML with it.
export async function moveTable(jobId: string, sourceLocalId: string, tableId: string, targetLocalId: string): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${sourceLocalId}/tables/${tableId}`, { targetLocalId });
  return response.data;
}

export async function moveFigure(
  jobId: string,
  sourceLocalId: string,
  figureId: string,
  targetLocalId: string | null,
): Promise<{ dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/diff/${sourceLocalId}/figures/${figureId}`, { targetLocalId });
  return response.data;
}

// The reviewer's decision about a figure or table no item carries: attach it to an item, mark it not needed, or undo (JobsService.resolveAsset).
export async function resolveAsset(
  jobId: string,
  assetId: string,
  decision: 'attach' | 'not_needed' | 'undo',
  targetLocalId: string | null,
): Promise<{ warnings: unknown; dryRunDiff: unknown }> {
  const response = await httpClient.patch(`/jobs/${jobId}/assets/${encodeURIComponent(assetId)}`, { decision, targetLocalId });
  return response.data;
}

// One review decision for many items in one write, all or none (orchestrator review-decisions.service.ts, POST jobs/:id/review-decisions).
// `expectedCount` is the number of distinct items the reviewer was shown the decision for: the server refuses the decision (400) when the
// request names a different number. A refusal (400 invalid, 404 unknown id, 409 changed by another request) reaches the caller as the
// server sent it, status and message, like every other decision call here.
type ByLocalIds = 'exclude' | 'include' | 'reviewed' | 'unreviewed' | 'approve_skip' | 'unapprove_skip' | 'undo_create_as_new';

export type ReviewDecisionRequest = { expectedCount: number } & (
  | { decision: ByLocalIds | 'unsplit'; localIds: string[] }
  | { decision: 'split'; localIds: string[]; params: { at: number; customerId: string | null } }
  | { decision: 'create_as_new'; localIds: string[]; params: { linkTree: boolean; relateToExisting: boolean } }
  | { decision: 'customer_link'; items: { localId: string; code: string; adoIds: number[] }[] }
  | { decision: 'attach_asset'; items: { assetId: string; targetLocalId: string }[] }
  | { decision: 'asset_not_needed' | 'asset_undo'; assetIds: string[] }
  | { decision: 'acknowledge'; kind: string; raws: string[] }
);

export interface ReviewDecisionResult {
  decision: ReviewDecisionRequest['decision'];
  // How many distinct items the decision was applied to.
  applied: number;
  // Only the entries the decision changed, decorated as a job read decorates them; merge them into the diff by localId.
  entries: Array<{ localId: string } & Record<string, unknown>>;
  // The whole warnings list, only when the decision changed warnings (assets, acknowledgements, splits).
  warnings?: Array<WarningRecord | string>;
  // Items the decision removed (undoing a split).
  removedLocalIds?: string[];
}

export async function applyReviewDecision(jobId: string, request: ReviewDecisionRequest): Promise<ReviewDecisionResult> {
  const response = await httpClient.post(`/jobs/${jobId}/review-decisions`, request);
  return response.data;
}

// An existing work item as Compare shows it (orchestrator JobsService.readExistingItems): a field Azure DevOps did not return is null.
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

// Reads up to 200 existing items for Compare in one request; `missing` lists the ids Azure DevOps did not return, in the order asked.
export async function readExistingItems(jobId: string, adoIds: number[]): Promise<{ items: ExistingItem[]; missing: number[] }> {
  const response = await httpClient.post(`/jobs/${jobId}/existing-items/read`, { adoIds });
  return response.data;
}

export async function rejectJob(id: string): Promise<{ status: string }> {
  const response = await httpClient.post(`/jobs/${id}/reject`);
  return response.data;
}

export async function cancelJob(id: string): Promise<{ status: string }> {
  const response = await httpClient.post(`/jobs/${id}/cancel`);
  return response.data;
}

export async function deleteJob(id: string): Promise<{ deleted: true }> {
  const response = await httpClient.delete(`/jobs/${id}`);
  return response.data;
}

// Re-runs a job's ORIGINAL upload without the user re-selecting the file --
// only available when the source bytes were retained (JobSourceFile,
// capped at MAX_UPLOAD_SIZE_MB server-side). Creates a brand-new job; the
// source job is untouched. Same sourceHash as the original, so confirm()
// reuses existing ADO items via IdempotencyMapping rather than duplicating
// them -- expected, not a bug, but worth the caller surfacing that copy.
// Plan S7 (D5): the server's one upload limit, in bytes. null when it cannot be read: the server still refuses a larger file.
export async function getUploadConfig(): Promise<{ maxUploadBytes: number } | null> {
  try {
    const response = await httpClient.get<{ maxUploadBytes: number }>('/jobs/config');
    return typeof response.data?.maxUploadBytes === 'number' && response.data.maxUploadBytes > 0 ? response.data : null;
  } catch {
    return null;
  }
}

// Plan S6: changes the parent or the area path of a job without reading the file again. destinationVersion is the one the page shows;
// a newer one on the server refuses the change (409 destination_changed).
export async function changeJobDestination(
  id: string,
  change: { destinationVersion: number; parentWorkItemId?: number | null; areaPath?: string },
): Promise<{ destinationVersion: number; attempt: number; restarted: boolean }> {
  const response = await httpClient.patch<{ destinationVersion: number; attempt: number; restarted: boolean }>(`/jobs/${id}/destination`, change);
  return response.data;
}

// Plan S3/S4: runs a failed or stopped job again as a new attempt of the same job, from its kept file (optionally on another model).
export async function retryJob(id: string, model?: string): Promise<{ jobId: string; attempt: number }> {
  const response = await httpClient.post<{ jobId: string; attempt: number }>(`/jobs/${id}/retry`, model ? { model } : {});
  return response.data;
}

export async function resubmitJob(id: string): Promise<{ jobId: string }> {
  const response = await httpClient.post(`/jobs/${id}/resubmit`);
  return response.data;
}

export interface JobSummaryReport {
  created: number;
  reused: number;
  dedupSkipped: number;
  flagged: number;
  warnings: (WarningRecord | string)[];
}

export async function getSummary(id: string): Promise<JobSummaryReport> {
  const response = await httpClient.get<JobSummaryReport>(`/jobs/${id}/summary`);
  return response.data;
}

// What a write would do for this job right now, computed by the server with the rules the write itself uses (GET /jobs/:id/write-preview).
export interface WritePreview {
  createdTotal: number;
  createdLocalIds: string[];
  createdByType: Record<string, number>;
  excluded: { direct: number; viaAncestor: number };
  parentLinks: number;
  existingGettingChildren: number;
  existingWithoutNewParentLink: number;
  // Distinct existing items the write changes (children, links, a Customer ID fill), and what changes in each.
  existingItemsChanged: number;
  existingChanges: { adoId: number; title: string | null; links: { fromLocalId: string; fromTitle: string; referenceName: string }[]; fillCustomerId: string | null }[];
  traceLinks: { planned: number; skipped: number };
  alreadyWritten: number;
  // Figure attachments still to upload; counts as work.
  figuresToAttach: number;
  // Figures that have no stored file and will not be attached; does not count as work.
  figuresUnavailable: number;
  // Set by the server: the write has anything left to do, and only figures are left.
  hasWork: boolean;
  figuresOnly: boolean;
  // Plan S2: the versions of the plan this summary describes; Write sends them back (absent from an older orchestrator).
  diffVersion?: number;
  destinationVersion?: number;
}

export async function getWritePreview(id: string): Promise<WritePreview> {
  const response = await httpClient.get<WritePreview>(`/jobs/${id}/write-preview`);
  return response.data;
}

// WID 300578: post-write validation, diffing the real ADO state of every
// created/resumed work item against what the confirmed dryRunDiff expected
// -- catches ADO-side field-length truncation/picklist coercion silently
// altering what was written, not just "did the item get created at all."
// `field` can be the synthetic value 'existence' (JobsService.
// validateCreatedTree's own convention) when the ADO item itself is simply
// missing, rather than one of its real field ref names.
export interface ValidationMismatch {
  localId: string;
  adoWorkItemId: number;
  field: string;
  expected: string;
  actual: string;
}

export interface ValidationResult {
  valid: boolean;
  checkedCount: number;
  mismatches: ValidationMismatch[];
}

export async function validateCreatedTree(id: string): Promise<ValidationResult> {
  const response = await httpClient.get<ValidationResult>(`/jobs/${id}/validate`);
  return response.data;
}

export interface DedupSkipEntry {
  id: string;
  localId: string;
  similarity: number;
  existingAdoId: number;
  createdAt: string;
}

export async function getDedupSkips(id: string): Promise<DedupSkipEntry[]> {
  const response = await httpClient.get<DedupSkipEntry[]>(`/jobs/${id}/dedup-skips`);
  return response.data;
}

// Fetches a stored figure's compressed image bytes (JobFigureFile) as a
// Blob, through the same session-cookie-carrying httpClient every other
// request already uses -- pointing an <img src="..."> tag directly at the
// API origin would need its own crossOrigin="use-credentials" wiring and
// server-side CORS-with-credentials config, independent of (and easy to
// drift from) the axios session this app is otherwise built around. The
// caller turns the returned Blob into an object URL (URL.createObjectURL)
// to actually render it. Returns null (not a thrown error) for a 404 --
// the figure was never stored, or was already attached to ADO and deleted
// server-side (see attachFigureToAdo below) -- both are normal states the
// caller renders a quiet placeholder for, not application errors.
// The original wording behind one item, read again from the job's kept upload (the evidence strip). 'section' is a SURVEY
// item's whole source section (its words are written from it, not copied); 'table' is the table, or the row, it came from.
// 'unavailable' is a normal answer (no kept original, no span of its own, a parse that failed or timed out).
export type EntrySource =
  | { kind: 'text' | 'table' | 'section'; text: string; truncated: boolean }
  | { kind: 'unavailable'; reason?: 'no_original' | 'no_span' | 'parse_failed' };

export async function getEntrySource(jobId: string, localId: string, signal?: AbortSignal): Promise<EntrySource> {
  const response = await httpClient.get<EntrySource>(`/jobs/${jobId}/diff/${localId}/source`, { signal });
  const data = response.data as Partial<{ kind: unknown; text: unknown; truncated: unknown; reason: unknown }> | undefined;
  if ((data?.kind === 'text' || data?.kind === 'table' || data?.kind === 'section') && typeof data.text === 'string' && data.text) {
    return { kind: data.kind, text: data.text, truncated: data.truncated === true };
  }
  // Anything else is shown as "no wording", never as a quote.
  if (data?.reason === 'no_original' || data?.reason === 'no_span' || data?.reason === 'parse_failed') return { kind: 'unavailable', reason: data.reason };
  return { kind: 'unavailable' };
}

export async function getFigureFile(jobId: string, figureId: string): Promise<Blob | null> {
  try {
    const response = await httpClient.get(`/jobs/${jobId}/figures/${figureId}`, { responseType: 'blob' });
    return response.data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) return null;
    throw err;
  }
}

// Manually (re-)triggers the same ADO attachment jobs.service.ts's confirm()
// already performs automatically for newly-created work items -- the only
// way to attach a figure to a 'reuse'/'dedup_skip' entry (which never goes
// through confirm()'s create/writeback path at all) or to retry a single
// figure that failed confirm()'s best-effort automatic pass. Deletes the
// server-side JobFigureFile row on success, same as the automatic path --
// a re-click after success 404s via getFigureFile above rather than
// re-uploading a duplicate attachment.
export async function attachFigureToAdo(jobId: string, localId: string, figureId: string): Promise<{ attached: true; adoId: number }> {
  const response = await httpClient.post(`/jobs/${jobId}/diff/${localId}/figures/${figureId}/attach`);
  return response.data;
}

// Manual retry for a trace link that failed to write during confirm() --
// mirrors attachFigureToAdo above (POST with no body, server-resolved
// credential/ids).
export async function retryTraceLinkWrite(jobId: string, failureId: string): Promise<{ written: true; sourceAdoId: number; targetAdoId: number }> {
  const response = await httpClient.post(`/jobs/${jobId}/trace-links/${failureId}/retry`);
  return response.data;
}


/** Why an item got the scores it did: one short reason per category asked about, and what the category is held to. */
export interface ScoreExplanation {
  explanations: { category: string; score: number | null; reason: string | null; passCondition: string | null }[];
  basis: 'knowledge_base' | 'built_in';
  rubric: { source: string; version: string | null };
}

// Read-only, one short model call, on demand. Without `categories` the weakest categories are explained.
export async function explainScore(jobId: string, localId: string, categories?: string[]): Promise<ScoreExplanation> {
  const response = await httpClient.post<ScoreExplanation>(`/jobs/${jobId}/diff/${localId}/score-explain`, categories?.length ? { categories } : {});
  return response.data;
}
