import { httpClient } from './httpClient';

// ---- Which knowledge base: the user's own or their organisation's ----
//
// The Knowledge Base page shows one knowledge base at a time (a tab each) and sets which here when the tab changes, before the tab's content
// mounts: every knowledge-base request below then goes to it. 'own' sends what it always did (no scope), so nothing changes for a user's
// own. The library switch, the clean-up of orphans and the SharePoint connection are the user's own only and never carry a scope.
export type KbScope = 'own' | 'organisation';
let activeKbScope: KbScope = 'own';

export function setKbScope(scope: KbScope): void {
  activeKbScope = scope;
}

export function getKbScope(): KbScope {
  return activeKbScope;
}

/** The request config with the organisation's scope added, or the config unchanged for the user's own. */
function scoped<T extends { params?: Record<string, unknown> }>(config: T): T {
  return activeKbScope === 'organisation' ? { ...config, params: { ...(config.params ?? {}), scope: 'organisation' } } : config;
}

/** The trailing config argument a request without one needs for the organisation's scope; none for the user's own. */
function scopeArgs(): [] | [{ params: { scope: 'organisation' } }] {
  return activeKbScope === 'organisation' ? [{ params: { scope: 'organisation' } }] : [];
}

/** The same for a POST without a body (the config is its third argument). */
function bodilessPostScopeArgs(): [] | [undefined, { params: { scope: 'organisation' } }] {
  return activeKbScope === 'organisation' ? [undefined, { params: { scope: 'organisation' } }] : [];
}

/** Whether the page offers the organisation's knowledge base, and whether this user may change it. */
export interface KbScopes {
  organisationEnabled: boolean;
  isAdmin: boolean;
}

export async function getKbScopes(): Promise<KbScopes> {
  const response = await httpClient.get<KbScopes>('/kb/scopes');
  return response.data;
}

export interface IngestResult {
  documentName: string;
  driveitemId: string;
  mimeType: string | null;
  sizeBytes: number;
  chunksStored: number;
  // Chunks the vector store holds for the file AFTER this call (what the
  // backend persists as chunkCount) -- unlike chunksStored, non-zero for a
  // skipped-unchanged re-ingest. Absent from an older backend.
  chunksInStore?: number | null;
  skippedUnchanged: boolean;
}

export interface IngestedDocument {
  id: string;
  userId: string;
  driveItemId: string;
  name: string;
  sizeBytes: number;
  mimeType: string | null;
  docType: string | null;
  retrievalMode: string | null;
  ingestedAt: string;
  // Chunks held at last ingest; null = unknown (legacy row).
  chunkCount?: number | null;
  // The SharePoint library the file came from; null/absent = added before it was recorded.
  driveId?: string | null;
  // current / legacy (added before its library was recorded: the folder tree cannot find it) / unsupported (a type req2ado does not read).
  // Absent from an older server, read as current.
  status?: 'current' | 'legacy' | 'unsupported';
}

export interface FolderIngestFile {
  file: string;
  status: string;
  chunksStored: number;
  driveitemId: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  reason: string | null;
  relativePath: string | null;
}

export interface FolderIngestResult {
  files: FolderIngestFile[];
}

export async function ingestUrl(url: string, userId: string, docType?: string): Promise<IngestResult> {
  const response = await httpClient.post<IngestResult>('/kb/ingest-url', { url, userId, docType }, ...scopeArgs());
  return response.data;
}

export async function ingestFolderUrl(
  url: string,
  userId: string,
  docType?: string,
  recursive?: boolean,
): Promise<FolderIngestResult> {
  const response = await httpClient.post<FolderIngestResult>('/kb/ingest-folder-url', { url, userId, docType, recursive }, ...scopeArgs());
  return response.data;
}

// No userId on either call: the session already says whose documents these are (the server reads it from there and ignores a query value),
// and an identity claim in a URL ends up in logs and history.
export async function listIngestedDocuments(): Promise<IngestedDocument[]> {
  const response = await httpClient.get<IngestedDocument[]>('/kb/documents', scoped({ params: {} }));
  return response.data;
}

export async function deleteIngestedDocument(id: string): Promise<void> {
  await httpClient.delete(`/kb/documents/${id}`, ...scopeArgs());
}

// Switches an already-ingested file between similarity-gated retrieval and full-context injection (no re-ingest).
// How a knowledge-base file reaches a job: 'retrieve' = only when a section is similar to it; 'always_include' = its full text in every job.
export type KbRetrievalMode = 'retrieve' | 'always_include';

export async function setRetrievalMode(id: string, retrievalMode: KbRetrievalMode): Promise<void> {
  await httpClient.put(`/kb/documents/${id}/retrieval-mode`, { retrievalMode }, ...scopeArgs());
}

export interface FolderTreeEntry {
  id: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number;
  isFolder: boolean;
  driveId: string | null;
  // The drive this item lives in, for files and folders alike (`driveId` above is only for descending into a folder). What a
  // batch ingest addresses a file by, together with its id. Absent from an older backend.
  parentDriveId?: string | null;
  alreadyIngested: boolean;
  // The matched IngestedDocument's id when alreadyIngested is true -- what
  // a row's remove action deletes by. Null for folders and not-yet-ingested
  // files.
  ingestedDocumentId: string | null;
  // Stored chunk count of the matched row: 0 = ingested but no vectors, null/
  // absent = unknown (not ingested, folder, or a legacy row).
  chunkCount?: number | null;
  // The matched row's retrieval mode; a re-ingest passes it back unchanged.
  retrievalMode?: string | null;
  // Files only -- lets a row's ingest action pull this exact file in via
  // POST /kb/ingest-item without a separate sharing link.
  downloadUrl: string | null;
  // On the user's own tab: the organisation's knowledge base holds this file, and jobs read it from there, so it is not offered to add
  // (inOrganisationOnly). Absent from an older backend and on the organisation's own tab.
  inOrganisation?: boolean;
  // On the organisation's tab: the administrator's own knowledge base holds this file. Adding it here is allowed; their own copy is then
  // no longer read. Absent from an older backend and on the user's own tab.
  inOwn?: boolean;
}

// A POST body, not a query string: the sharing link opens the folder (DESIGN.md §11.7.1) and a query string ends up in proxy and access
// logs. The user id is not sent either: the server takes the user from the session. The parameter stays so callers need not change.
export async function browseSharedFolder(url: string, _userId: string): Promise<FolderTreeEntry[]> {
  // The scope in the body too: this route takes nothing from the query string.
  const response = await httpClient.post<FolderTreeEntry[]>('/kb/browse-folder', activeKbScope === 'organisation' ? { url, scope: 'organisation' } : { url });
  return response.data;
}

export async function browseSubfolder(driveId: string, itemId: string, _userId: string, path: string, signal?: AbortSignal): Promise<FolderTreeEntry[]> {
  const response = await httpClient.get<FolderTreeEntry[]>('/kb/browse-children', scoped({ params: { driveId, itemId, path }, signal }));
  return response.data;
}

export async function ingestFolderItem(
  name: string,
  itemId: string,
  downloadUrl: string,
  relativePath: string,
  userId: string,
  // "retrieve" (default, omitted also means this) similarity-gates this
  // file exactly as before; "always_include" injects its full text into
  // every SURVEY prompt unconditionally, no similarity gate -- modeled on
  // Open WebUI's own Knowledge feature (Focused Retrieval vs Full Context).
  // Right for small, static reference material (a CMMI/requirements-
  // writing-standards doc) whose relevance is definitional, not topical.
  retrievalMode?: KbRetrievalMode,
  // The SharePoint library (Graph drive) the file is in. The server refuses a file from a different library than the one the
  // knowledge base already holds (409 kb_drive_mismatch), so it needs to know.
  driveId?: string,
): Promise<IngestResult & { ingestedDocumentId: string }> {
  const response = await httpClient.post<IngestResult & { ingestedDocumentId: string }>('/kb/ingest-item', {
    name,
    itemId,
    downloadUrl,
    relativePath,
    userId,
    retrievalMode,
    driveId,
  }, ...scopeArgs());
  return response.data;
}

// The user agreed to swap libraries: removes the knowledge-base files that came from any other library (or whose library was
// never recorded). `failed` lists the ones that could not be removed; they stay listed and the call can be repeated.
export async function switchKbSource(driveId: string): Promise<{ removed: number; failed: { id: string; name: string }[] }> {
  const response = await httpClient.post<{ removed: number; failed: { id: string; name: string }[] }>('/kb/source/switch', { driveId });
  return response.data;
}

// Stored knowledge-base content the document list has no record of (so it cannot be removed from the list). `sourceId` is null for content that
// carries no source at all (an older version stored none).
export interface KbOrphanSource {
  sourceId: string | null;
  fileNames: string[];
  chunks: number;
}

export interface KbReconcileResult {
  dryRun: boolean;
  orphans: KbOrphanSource[];
  removed: number;
  failed: { sourceId: string | null; fileNames: string[] }[];
}

// Lists the unlisted content (dryRun, nothing is removed) or removes it. Refused with a 409 (`kb_batch_active`) while files are still being added.
export async function reconcileKbOrphans(dryRun: boolean): Promise<KbReconcileResult> {
  const response = await httpClient.post<KbReconcileResult>('/kb/orphans/reconcile', undefined, { params: { dryRun } });
  return response.data;
}

export interface SharePointStatus {
  status: 'not_configured' | 'valid' | 'invalid' | 'unreachable';
  expiresInSeconds: number | null;
}

export async function getSharePointStatus(): Promise<SharePointStatus> {
  const response = await httpClient.get<SharePointStatus>('/kb/sharepoint/status');
  return response.data;
}

export async function reconnectSharePoint(token: string): Promise<SharePointStatus> {
  const response = await httpClient.post<SharePointStatus>('/kb/sharepoint/reconnect', { token });
  return response.data;
}


export interface RubricCategory {
  name: string;
  passCondition: string | null;
  // What the rubric derived for it (a pinned category's text is the user's): what an unpin hands the category back to. null for the user's own.
  basePassCondition?: string | null;
  guidance: string | null;
  pinned: boolean;
  origin: 'kb' | 'default' | 'custom';
  sources: string[];
  mergedFrom: string[];
  // What the knowledge base shows as meeting / missing it (verbatim).
  goodExamples?: string[];
  badExamples?: string[];
  // What the knowledge base states it requires, each condition with the sentences stating it (absent from an ingestion that predates them).
  conditions?: RubricCondition[];
  // The fixed checks it is judged by; checksDrafted false: none were drafted and the one check is its pass condition.
  checks?: RubricCheck[];
  checksDrafted?: boolean;
  // Whether the user's pin sets the checks, and what the rubric derived (what an unpin hands back; null for the user's own).
  checksPinned?: boolean;
  baseChecks?: RubricCheck[] | null;
}

/**
 * One thing the knowledge base states a category requires: `origin` 'rule' when it comes from an organisation rule, each sentence stating it
 * with its document, and whether a check tests it (`checked` false: past the per-category check limit, listed but not graded).
 */
export interface RubricCondition {
  id: string;
  text: string;
  origin: 'kb' | 'rule' | string;
  quotes: { quote: string; source: string }[];
  checked: boolean;
}

/** One fixed check of a category: a yes/no question the AI model answers (owner rule, 2026-12-16). */
export interface RubricCheck {
  kind: 'judgment';
  question: string;
  // The knowledge-base condition it tests (absent or null: a check a person wrote).
  conditionId?: string | null;
}

/** The rubric the user's jobs are graded against: derived from their knowledge base, or the built-in one, with their pins and removals applied. */
export interface Rubric {
  version: string;
  source: 'kb' | 'default';
  builtAt: string | null;
  categories: RubricCategory[];
  removed: string[];
  // With the organisation's knowledge base, on the user's own rubric: the organisation's categories (they grade every job first) and each
  // entry of the user's own that the organisation's overrode. Absent without it.
  organisation?: {
    version: string;
    // What the KB states each requires and how it is judged (absent from an ingestion that predates them). No weights.
    categories: { name: string; passCondition: string | null; conditions?: RubricCondition[]; checks?: RubricCheck[]; checksDrafted?: boolean }[];
  };
  conflicts?: KbConflict[];
}

/** One entry of the user's own knowledge base that the organisation's overrode, with both values. */
export interface KbConflict {
  kind: 'category' | 'pinned' | 'removed' | 'type_definition' | 'glossary' | 'obligation_form' | 'document';
  name: string;
  personal: string | null;
  organisation: string | null;
}

export interface RubricInput {
  pinned: { name: string; passCondition: string; checks?: RubricCheck[] }[];
  removed: string[];
}

export async function getRubric(): Promise<Rubric> {
  const response = await httpClient.get<Rubric>('/kb/rubric', ...scopeArgs());
  return response.data;
}

// Stores the user's pins (a category fixed, or one of their own) and removals; empty lists return to the derived rubric. Answers with the
// rubric that results.
export async function putRubric(input: RubricInput): Promise<Rubric> {
  const response = await httpClient.put<Rubric>('/kb/rubric', input, ...scopeArgs());
  return response.data;
}

// ---- Batch ingest: many files added by one request, ingested one after another by the server ----

export type KbIngestBatchStatus = 'queued' | 'running' | 'paused' | 'completed' | 'completed_with_errors' | 'cancelled' | 'failed';
export type KbIngestItemState = 'queued' | 'running' | 'added' | 'unchanged' | 'failed' | 'skipped' | 'cancelled';

export interface KbIngestItem {
  id: string;
  ordinal: number;
  itemId: string;
  name: string;
  relativePath: string;
  sizeBytes: number;
  retrievalMode: KbRetrievalMode;
  state: KbIngestItemState;
  attempts: number;
  errorKind: 'transient' | 'permanent' | 'auth' | null;
  reason: string | null;
  chunksStored: number | null;
  chunksInStore: number | null;
  ingestedDocumentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface KbIngestCounts {
  total: number;
  queued: number;
  running: number;
  added: number;
  unchanged: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

export interface KbIngestBatch {
  id: string;
  status: KbIngestBatchStatus;
  // Why a paused batch waits, e.g. "sharepoint_token" (replace the token, and it carries on by itself).
  pauseReason: string | null;
  cancelRequested: boolean;
  driveId: string;
  folderItemId: string | null;
  folderPath: string;
  docType: string | null;
  // Changes whenever anything in the batch does.
  version: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  counts: KbIngestCounts;
  // Present for one batch, absent in a list.
  items?: KbIngestItem[];
}

export interface CreateKbIngestBatchInput {
  driveId: string;
  folderItemId?: string | null;
  folderPath: string;
  docType?: string | null;
  items: { itemId: string; name: string; relativePath: string; sizeBytes: number; retrievalMode: KbRetrievalMode }[];
}

export async function createKbIngestBatch(input: CreateKbIngestBatchInput): Promise<KbIngestBatch> {
  const response = await httpClient.post<KbIngestBatch>('/kb/ingest-batches', input, ...scopeArgs());
  return response.data;
}

export async function listKbIngestBatches(options: { active?: boolean; limit?: number } = {}): Promise<KbIngestBatch[]> {
  const params: Record<string, string | number> = {};
  if (options.active) params.active = 'true';
  if (options.limit !== undefined) params.limit = options.limit;
  const response = await httpClient.get<KbIngestBatch[]>('/kb/ingest-batches', scoped({ params }));
  return response.data;
}

export async function getKbIngestBatch(id: string): Promise<KbIngestBatch> {
  const response = await httpClient.get<KbIngestBatch>(`/kb/ingest-batches/${id}`, ...scopeArgs());
  return response.data;
}

export async function cancelKbIngestBatch(id: string): Promise<KbIngestBatch> {
  const response = await httpClient.post<KbIngestBatch>(`/kb/ingest-batches/${id}/cancel`, ...bodilessPostScopeArgs());
  return response.data;
}

export async function retryFailedKbIngestBatch(id: string): Promise<KbIngestBatch> {
  const response = await httpClient.post<KbIngestBatch>(`/kb/ingest-batches/${id}/retry-failed`, ...bodilessPostScopeArgs());
  return response.data;
}

export async function resumeKbIngestBatch(id: string): Promise<KbIngestBatch> {
  const response = await httpClient.post<KbIngestBatch>(`/kb/ingest-batches/${id}/resume`, ...bodilessPostScopeArgs());
  return response.data;
}

// ---- The grading rubric the knowledge base builds, as the ingestion report shows it ----

export type KbProfileState = 'none' | 'queued' | 'building' | 'ready' | 'no_model';

export interface KbProfileDocument {
  file: string;
  status: 'contributed' | 'not_relevant' | 'extracted_nothing' | 'failed' | string;
  reason: string | null;
  categories: number;
  rules: number;
  typeDefinitions: number;
  glossary: number;
  // A user chose to use it although it was judged not relevant ("Use it anyway").
  usedAnyway?: boolean;
}

// Uses a file the rubric judged not relevant anyway, or takes that back; the rubric is rebuilt. `requestedAt` is the server's time: a rubric
// built before it does not reflect the choice yet.
export async function setKbFileUsedAnyway(file: string, use: boolean): Promise<{ useAnyway: string[]; requestedAt: string }> {
  const response = await httpClient.put<{ useAnyway: string[]; requestedAt: string }>('/kb/documents/use-anyway', { file, use }, ...scopeArgs());
  return response.data;
}

export interface KbProfile {
  state: KbProfileState;
  builtAt: string | null;
  version: string | null;
  builtWith: string | null;
  docsInKb: number;
  docsContributing: number;
  truncated: boolean;
  docs: KbProfileDocument[];
  // `contradiction`: two conditions of one category the documents state differently (an administrator decides); each variant with the
  // documents stating it.
  conflicts: { kind: string; key: string; variantCount: number; variants?: { text: string; sources: string[] }[] }[];
  // The stored rubric no longer matches the documents (one was added, changed or removed since it was built): jobs use the last build.
  outdated?: boolean;
  // Normative sentences no graded category took, each with why: writing guidance only, never part of a grade.
  ungraded?: { quote: string; source: string; reason: string }[];
}

export async function getKbProfile(): Promise<KbProfile> {
  const response = await httpClient.get<KbProfile>('/kb/profile', ...scopeArgs());
  return response.data;
}

// Rebuilds the grading rubric now (the KB page's Rebuild, #10); the organisation's only for an administrator. `requestedAt` is the server's
// time: a rubric built before it is not the rebuild yet.
export async function rebuildProfile(): Promise<{ requestedAt: string }> {
  const response = await httpClient.post<{ requestedAt: string }>('/kb/profile/rebuild', ...bodilessPostScopeArgs());
  return response.data;
}
