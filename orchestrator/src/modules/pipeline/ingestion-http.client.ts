import { KB_ORG_SCOPE_HEADER } from '../kb/kb-scope';
import type { QualityCheckResult } from '../writeback/dry-run.service';
import { Injectable } from '@nestjs/common';
import type { StructureStatus } from './structure-engine';
import { Agent } from 'undici';
import type { CanonicalDoc, WorkItemTree } from '@req2ado/shared-ts';
import type { FolderIngestFile } from '../kb/kb.service';
import type { IngestionSourceExcerpt, SourceExcerptRequest } from './source-excerpt';
import type { ItemRelatives } from './diff-summary';

// undici's default headersTimeout (300s) is shorter than a real local LLM
// can take for SURVEY mode's two sequential calls (infer_hierarchy +
// generate_requirements_for_document) on CPU/GPU-constrained hardware —
// observed directly: a 12b-class Ollama model took several minutes per
// call. /level and /kb/ingest-url (Graph fetch + parse + per-chunk embedding)
// are the only calls that can run this long (BASELINE never touches an LLM;
// /ingest, /dedup/check, /dedup/upsert are all fast); scoped to a dedicated
// Agent rather than raising the timeout for every ingestion call.
//
// Raised 30min -> 60min after a live run against a large document (152
// SURVEY branches, ~2 sequential LLM calls each) hit UND_ERR_HEADERS_TIMEOUT
// at the 30min mark even on a fast, GPU-accelerated small model -- branch
// count, not model speed, dominates total /level wall time. A real fix
// (parallelizing or streaming per-branch progress) is tracked separately;
// this is the immediate unblock.
//
// This is the OUTERMOST timeout in the SURVEY call ladder (orchestrator ->
// ingestion -> ingestion's own /llm/chat proxy -> the LLM backend) --
// deliberately the widest, so an inner layer's own timeout always fires
// first and this one only ever catches a genuinely wedged /level call, not
// a merely-slow one. Now constructor-configurable (default unchanged) so
// the ladder's ordering can be verified/tuned without a code change.
const DEFAULT_INGESTION_REQUEST_TIMEOUT_MS = 3_600_000;

/** What POST /prestudy answers: the rulebook (its JSON form), its hash, how each table will be read in words, and what happened (warnings). */
/** Ingestion answers only callers that present the bearer the two services share. Every call to it goes through here. */
function ingestionFetch(url: string, init?: Parameters<typeof fetch>[1] & { dispatcher?: unknown }): Promise<Response> {
  const token = process.env.LLM_PROXY_BEARER;
  if (!token) return fetch(url, init);
  return fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } });
}

export interface PrestudyResult {
  rulebook: Record<string, unknown>;
  hash: string;
  version: string;
  /** "model" (learned), "user" (an edit that passed the checks) or "none" (nothing learned). */
  source: 'model' | 'user' | 'none';
  rules: string[];
  warnings: unknown[];
  /** What the rules make of the file (counts, examples, rows not imported), for the wizard; null when the rules state nothing. Display only. */
  details?: Record<string, unknown> | null;
}

/** The pre-study asks the model several times, one after another, with the file attached: it may take minutes. */
const PRESTUDY_TIMEOUT_MS = 15 * 60_000;

export interface RewriteScore {
  /** Check-graded: the plain average of the graded categories (null when none is graded). */
  score: number | null;
  issues: string[];
  categoryScores: Record<string, number> | null;
  confidence: string | null;
  /** Grading by KB conditions: each check's result and the categories with an unmet condition. Absent when not graded by checks. */
  checks?: QualityCheckResult[] | null;
  failedCategories?: string[] | null;
}

/** What POST /rewrite/compare answers: the original and the proposal scored together, and what can be seen in the two texts. */
export interface RewriteComparison {
  before: RewriteScore;
  after: RewriteScore;
  /** after - before; null when the model could not score both texts (the warnings still stand). */
  delta: number | null;
  categoryDeltas: Record<string, number>;
  warnings: { code: string; severity: 'high' | 'notice'; detail: string }[];
}

export interface RubricCategory {
  name: string;
  passCondition: string | null;
  guidance: string | null;
  pinned: boolean;
  origin: 'kb' | 'default' | 'custom';
  sources: string[];
  mergedFrom: string[];
  // What the knowledge base shows as meeting / missing it (verbatim), its stated weight, and the fixed checks it is judged by.
  goodExamples?: string[];
  badExamples?: string[];
  weight?: number | null;
  checks?: RubricCheck[];
  // False when none were drafted: the single check is then its pass condition.
  checksDrafted?: boolean;
}

/** One fixed check of a rubric category: a yes/no question the model answers (owner rule, 2026-12-16). */
export interface RubricCheck {
  kind: 'judgment';
  question: string;
}

/** A pinned category as the user sends it: name and pass condition, optionally the checks a KB admin set and its weight. */
export interface RubricPinInput {
  name: string;
  passCondition: string;
  checks?: { kind: string; question: string }[];
  weight?: number;
}

/** The rubric a user's jobs are graded against (the knowledge base's, or the built-in one), with the user's pins and removals applied. */
export interface Rubric {
  version: string;
  source: 'kb' | 'default';
  builtAt: string | null;
  categories: RubricCategory[];
  removed: string[];
}

/** Why an item got the scores it did: one short reason per category asked about, and what the category is held to. */
export interface ScoreExplanation {
  explanations: { category: string; score: number | null; reason: string | null; passCondition: string | null }[];
  basis: 'knowledge_base' | 'built_in';
  rubric: { source: string; version: string | null };
}

/** GET /kb/profile as ingestion returns it (only the parts the knowledge-base page reads are typed). */
export interface StoredKbProfile {
  version: string;
  builtWith: string;
  docsInKb: number;
  docsContributing: number;
  // The stored profile no longer matches the KB (a document added, changed or removed, or a use-anyway choice made since it was
  // built). Absent from an older ingestion service.
  outdated?: boolean;
  profile: {
    built_at?: string | null;
    truncated?: boolean;
    docs?: { file: string; status: string; reason: string | null; categories: number; rules: number; type_definitions: number; glossary: number; used_anyway?: boolean }[];
    conflicts?: { kind: string; key: string; variants: { text?: string; sources?: string[] }[] }[];
    // Normative statements of the KB about no graded category, with the reason (shown on the KB page, never graded).
    ungraded?: { quote: string; source: string; reason?: string }[];
  };
}

export class IngestionHttpError extends Error {
  // traceback: ingestion's own Python traceback, present only when ingestion
  // runs with EXPOSE_ERROR_DETAILS on. Kept off `message` so audit trails and
  // toasts stay one readable line.
  constructor(public readonly status: number, message: string, public readonly traceback?: string) {
    super(message);
  }
}

// Confirmed real UX gap (user-reported): every one of this client's
// non-ok checks previously threw `new Error(\`... failed: ${status}\`)`,
// discarding whatever real error detail ingestion's response body carried
// -- so a failed job's audit trail only ever showed a bare status code
// ("Ingestion /level request failed: 500"), useless for figuring out what
// actually went wrong. ingestion's own exception handlers (main.py) now
// return `{"detail": "<the real exception message>"}` on failure -- this
// reads that detail (falling back to the raw response text, then the bare
// status, for a body that isn't the expected JSON shape) so the real
// message survives all the way to the job's audit entry.
async function _readErrorDetail(response: Response): Promise<{ detail: string; traceback?: string }> {
  const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
  if (!text) return { detail: String(response.status) };
  try {
    const parsed = JSON.parse(text) as { detail?: unknown; traceback?: unknown };
    if (typeof parsed.detail === 'string' && parsed.detail.length > 0) {
      return {
        detail: parsed.detail,
        ...(typeof parsed.traceback === 'string' ? { traceback: parsed.traceback } : {}),
      };
    }
  } catch {
    // Not JSON (e.g. a proxy/gateway's own HTML error page) -- fall through
    // to the raw text below rather than losing it entirely.
  }
  return { detail: text };
}

async function _ingestionError(response: Response, prefix: string): Promise<IngestionHttpError> {
  const { detail, traceback } = await _readErrorDetail(response);
  return new IngestionHttpError(response.status, `${prefix}${detail}`, traceback);
}

/**
 * Calls the Python ingestion service's real /ingest and /level endpoints
 * (Phase 1/4, already built and tested) directly over HTTP — plain
 * service-to-service calls, NOT the MCP protocol (which is reserved for
 * ADO writes via mcp-ado-server, see McpClient). CanonicalDoc/WorkItemTree
 * are passed through as loosely-typed JSON on the TS side — the
 * orchestrator's job here is orchestration, not re-validating Python's own
 * pydantic-enforced shapes.
 */
// The caller's identity and the whole-document overview (a model-written summary of the customer's document) travel in
// headers, never in the URL: the ingestion server's access log records the full URL of every request, which put both
// in its pod log on every job. The overview can be in any language, so it is base64 of its UTF-8 text. Ingestion still
// accepts the old query form for one release.
function identityHeaders(userId?: string, primerContext?: string): Record<string, string> {
  return {
    ...(userId ? { 'X-Req2Ado-User-Id': userId } : {}),
    ...(primerContext ? { 'X-Req2Ado-Primer-Context': Buffer.from(primerContext, 'utf8').toString('base64') } : {}),
  };
}

const NDJSON = 'application/x-ndjson';

/** A streamed /level answers with heartbeat lines while it works; this is how long the connection may stay silent. */
const DEFAULT_LEVEL_IDLE_TIMEOUT_MS = 5 * 60_000;
/** The whole streamed run's limit, a guard against a run that never ends (its heartbeats keep the connection alive). */
const DEFAULT_LEVEL_MAX_DURATION_MS = 3 * 60 * 60_000;

export interface IngestionClientLimits {
  /** Silence (no heartbeat, no result) after which a streamed /level is given up on. */
  idleTimeoutMs?: number;
  /** Total time after which a streamed /level is stopped (the connection is closed, so ingestion cancels the run). */
  maxDurationMs?: number;
}

type LevelLine =
  | { type: 'heartbeat'; elapsed?: number }
  | { type: 'result'; tree: WorkItemTree; rubric?: { version?: string | null; degraded?: boolean } }
  | { type: 'error'; status?: number; detail?: string };

function seconds(ms: number): string {
  return String(ms / 1000);
}

/** One stored source of a user's KB as ingestion reports it (see KbVectorStore.list_sources). */
export interface KbSourceEntry {
  source_id: string | null;
  source_files: string[];
  file_hashes: string[];
  chunks: number;
}

@Injectable()
/** A refused reading-session call, with ingestion's own code (see IngestionHttpClient.readStructure). */
export class StructureReadingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    public readonly jobId?: string,
    /** The part of the file the reading stopped at (1-based), when it says. */
    public readonly part?: number,
  ) {
    super(message);
  }
}

/** How far a structure reading is: parts read of the parts known, the time the rest should take at the model's measured speed (absent
 *  while nothing is measured), and the sections and requirements found so far. */
export interface StructureProgress {
  done: number;
  total: number;
  secondsLeft?: number;
  sectionsFound?: number;
  requirementsFound?: number;
  // The call that is open now: what it reads, whether it is a second try, and how far through the file the accepted parts are.
  fromHeading?: string;
  toHeading?: string;
  sectionTitles?: string[];
  attempt?: number;
  retryReason?: string;
  charsRead?: number;
  charsTotal?: number;
  callSeconds?: number;
  overrun?: boolean;
}

function openCallOf(line: Record<string, unknown>): Partial<StructureProgress> {
  const out: Record<string, unknown> = {};
  for (const key of ['fromHeading', 'toHeading', 'retryReason']) if (typeof line[key] === 'string') out[key] = line[key];
  for (const key of ['attempt', 'charsRead', 'charsTotal', 'callSeconds']) if (typeof line[key] === 'number') out[key] = line[key];
  if (Array.isArray(line.sectionTitles)) out.sectionTitles = line.sectionTitles.filter((t): t is string => typeof t === 'string');
  if (line.overrun === true) out.overrun = true;
  return out as Partial<StructureProgress>;
}

// Ingestion's streamed structure reading: heartbeat lines (`partsDone`/`partsTotal`, `secondsLeft`, `sectionsFound`/`requirementsFound`), then
// one result line (the plain answer's fields) or one error line (`status`, and `detail` as the plain route's error body gives it).
async function readStructureStream(response: Response, onProgress?: (progress: StructureProgress) => void): Promise<Record<string, unknown>> {
  if (!response.body) throw new StructureReadingError(502, 'error', 'The reading ended without an answer.');
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      const text = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
      if (!text) continue;
      const line = JSON.parse(text) as {
        type?: string;
        partsDone?: number;
        partsTotal?: number;
        secondsLeft?: number | null;
        sectionsFound?: number;
        requirementsFound?: number;
        status?: number;
        detail?: unknown;
      } & Record<string, unknown>;
      if (line.type === 'heartbeat') {
        if (typeof line.partsTotal === 'number' && line.partsTotal > 0) {
          onProgress?.({
            done: line.partsDone ?? 0,
            total: line.partsTotal,
            ...(typeof line.secondsLeft === 'number' ? { secondsLeft: line.secondsLeft } : {}),
            ...(typeof line.sectionsFound === 'number' ? { sectionsFound: line.sectionsFound } : {}),
            ...(typeof line.requirementsFound === 'number' ? { requirementsFound: line.requirementsFound } : {}),
            ...openCallOf(line),
          });
        }
      } else if (line.type === 'result') {
        return line;
      } else if (line.type === 'error') {
        const detail = line.detail;
        const coded = detail && typeof detail === 'object' ? (detail as { code?: string; message?: string; problems?: unknown; part?: unknown }) : undefined;
        const message = typeof detail === 'string' ? detail : (coded?.message ?? `Ingestion /structure/reading failed: ${line.status ?? 502}`);
        const part = typeof coded?.part === 'number' && Number.isInteger(coded.part) && coded.part > 0 ? coded.part : undefined;
        throw new StructureReadingError(line.status ?? 502, coded?.code ?? 'error', message, undefined, undefined, part);
      }
    }
  }
  throw new StructureReadingError(502, 'error', 'The reading ended without an answer.');
}

// The optional passes "Retry enhancement" can run again (ingestion POST /enhance-items). The two suggestion passes answer with a suggestion
// for the reviewer only (descriptionSuggestion), never a new title or description.
export type EnhancementPass = 'title_tag' | 'synthesis' | 'parent_summary' | 'summary_suggestions' | 'wording_suggestions';
export const ENHANCEMENT_PASSES: readonly EnhancementPass[] = ['title_tag', 'synthesis', 'parent_summary', 'summary_suggestions', 'wording_suggestions'];

export class IngestionHttpClient {
  private readonly longRunningAgent: Agent;
  /** /level only: its limit on a silent body is the idle timeout, not the whole request's, because the stream proves the run is alive. */
  private readonly levelAgent: Agent;
  private readonly idleTimeoutMs: number;
  private readonly maxDurationMs: number;
  // The caller's organisation knowledge base (kb-scope.ts), sent beside the user on every call that reads a knowledge base or a rubric.
  private orgScopeFor?: (userId: string) => Promise<string | null>;
  // OCR_LANGUAGES (e.g. 'heb+eng'): what a knowledge-base document's scanned pages are read with, the same as a job's file.
  private kbOcrLanguages?: string;

  constructor(
    private readonly baseUrl: string,
    requestTimeoutMs: number = DEFAULT_INGESTION_REQUEST_TIMEOUT_MS,
    limits: IngestionClientLimits = {},
  ) {
    this.longRunningAgent = new Agent({ headersTimeout: requestTimeoutMs, bodyTimeout: requestTimeoutMs });
    this.idleTimeoutMs = limits.idleTimeoutMs ?? DEFAULT_LEVEL_IDLE_TIMEOUT_MS;
    this.maxDurationMs = limits.maxDurationMs ?? DEFAULT_LEVEL_MAX_DURATION_MS;
    // An ingestion that does not stream answers only at the end, after headers: headersTimeout still bounds that old behaviour.
    this.levelAgent = new Agent({ headersTimeout: requestTimeoutMs, bodyTimeout: this.idleTimeoutMs });
  }

  /** Reads each user's organisation knowledge base beside their own from now on (kb-scope.ts orgScopeResolver). */
  useOrgScope(resolver: (userId: string) => Promise<string | null>): this {
    this.orgScopeFor = resolver;
    return this;
  }

  /** Reads knowledge-base documents' scanned pages and images with these OCR languages (OCR_LANGUAGES); unset reads English. */
  useOcrLanguages(languages: string | undefined): this {
    this.kbOcrLanguages = languages || undefined;
    return this;
  }

  private kbOcrLanguagesField(): { languages?: string } {
    return this.kbOcrLanguages ? { languages: this.kbOcrLanguages } : {};
  }

  /** The user's organisation knowledge base scope (kb-scope.ts), or null: unset, unknown or unreadable. */
  async orgScopeOf(userId: string): Promise<string | null> {
    if (!this.orgScopeFor) return null;
    try {
      return await this.orgScopeFor(userId);
    } catch {
      return null;
    }
  }

  /** The organisation-scope header for this user, or none: unset, unknown, or unreadable all mean only the user's own is read. */
  private async orgScopeHeader(userId?: string | null): Promise<Record<string, string>> {
    if (!userId || !this.orgScopeFor) return {};
    try {
      const scope = await this.orgScopeFor(userId);
      return scope ? { [KB_ORG_SCOPE_HEADER]: scope } : {};
    } catch {
      return {};
    }
  }

  // skipVision: /jobs/preview's caller (jobs.controller.ts) only needs
  // blockCount/sectionCount/fileType -- never figure captions -- passes
  // true here so a previewed document's images don't pay the full
  // per-image vision-LLM cost (confirmed live: turned a ~30ms preview into
  // 28s for one small embedded image). Real job submission
  // (pipeline.worker.ts) omits this -- captions still matter there, and a
  // real document's images (each a sequential describe_figure LLM call,
  // same cold-start-latency profile as /level's calls) can comfortably
  // exceed undici's default 300s headersTimeout -- confirmed live: a real
  // 36-figure docx failed with HeadersTimeoutError at exactly 5:04 after
  // submit. Needs the SAME longRunningAgent dispatcher /level already
  // uses below, not the plain default-timeout fetch.
  // mode: threaded straight through to ingestion's /ingest so BASELINE jobs
  // never open the vision-LLM gate there (see main.py's ingest() docstring)
  // -- BASELINE is contractually verbatim/no-AI, and a figure caption is
  // model-authored text. Defaults to 'baseline', matching /ingest's own
  // default and every pre-mode-gate call site (preview never sets it,
  // matching its existing skipVision=true behavior either way).
  async ingest(
    fileBuffer: Buffer,
    filename: string,
    skipVision = false,
    mode: 'baseline' | 'survey' = 'baseline',
    // Optional -- present only for a real job submission (pipeline.worker.ts
    // passes job.id), absent for /jobs/preview's own call. Lets ingestion
    // publish real parse-stage narration (figure-by-figure vision progress,
    // parse summary) on the same job-events channel /level's SURVEY
    // narration already uses, instead of the parse stage being a total
    // black box for however long figure captioning takes.
    jobId?: string,
    // Whole-document AI context primer (now computed BEFORE /ingest, see
    // pipeline.worker.ts) -- threaded through so figure vision calls during
    // parsing can judge significance relative to the whole document, not
    // just in visual isolation. Optional/omitted for every call site
    // predating this field (e.g. /jobs/preview), matching jobId's own
    // backward-compat convention above.
    primerContext?: string,
    // Tesseract OCR language pack(s) for a scanned PDF's OCR fallback (e.g.
    // 'heb+eng') -- optional, appended last per this method's existing
    // backward-compat convention. Omitted (undefined) sends nothing, so
    // ingestion's own "eng" default governs, byte-identical to every call
    // site predating this param (deliberately NOT defaulted to 'eng' here
    // too, to keep "not sent at all" and "sent as eng" distinguishable if
    // that ever matters).
    languages?: string,
    // Knowledge Base scope key -- same submitting-user identity level()
    // above already threads as `user_id`, now also needed here so this
    // route's own figure-vision describe_figure calls (during /ingest's
    // parse, not /level) can resolve the caller's per-user Open WebUI
    // connection. Optional/omitted for every call site predating this
    // field (e.g. /jobs/preview, which sets skipVision=true anyway --
    // vision never fires there, so a missing user_id is moot).
    userId?: string,
    // The job's selected model -- figure captions are generated by the SAME
    // model as the rest of the job (there is no separate vision-model
    // setting). Omitted: ingestion's /llm/vision falls back to the user's
    // own profile vision/chat model.
    visionModel?: string,
    // Why the orchestrator itself decided to skip vision (paired with
    // skipVision=true), e.g. 'model_not_vision_capable' -- ingestion
    // surfaces it on the job's vision-disabled warning. Omitted otherwise.
    visionSkipReason?: string,
    // Aborting it closes the connection, which makes ingestion stop the figure captioning that is running (a cancelled job).
    signal?: AbortSignal,
    // STUDY_PHASE: parse and store the figures but write no caption (captions() writes them after the Study).
    deferCaptions?: boolean,
  ): Promise<CanonicalDoc> {
    const form = new FormData();
    form.append('file', new Blob([fileBuffer]), filename);
    const params = new URLSearchParams({ mode });
    if (skipVision) {
      params.set('skip_vision', 'true');
    }
    if (jobId) {
      params.set('job_id', jobId);
    }
    if (languages) {
      params.set('languages', languages);
    }
    if (visionModel) {
      params.set('vision_model', visionModel);
    }
    if (visionSkipReason) {
      params.set('vision_skip_reason', visionSkipReason);
    }
    if (deferCaptions) {
      params.set('defer_captions', 'true');
    }
    const url = `${this.baseUrl}/ingest?${params.toString()}`;
    const response = await ingestionFetch(url, {
      method: 'POST',
      headers: identityHeaders(userId, primerContext),
      body: form,
      dispatcher: this.longRunningAgent,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /ingest request failed: `);
    }
    return (await response.json()) as CanonicalDoc;
  }

  async level(
    doc: CanonicalDoc,
    mode: 'baseline' | 'survey' = 'baseline',
    // Knowledge Base scope key -- the submitting user's stable ADO identity
    // (see Job.userId's own doc comment), NOT the job's ADO areaPath. Kept
    // as a distinct param/arg name from checkDuplicate/upsertDedupEntry*'s
    // areaPath below, which is a legitimate, unrelated ADO-scoped concern.
    userId?: string,
    linkTypeCatalog?: { referenceName: string; name: string; semanticHint?: string }[],
    model?: string,
    jobId?: string,
    // Whole-document AI context primer (Phase 6c, pipeline.worker.ts's own
    // primer wiring block) -- a short, model-authored orientation covering
    // document type/purpose/domain phrasing, computed once per job (ingestion
    // already accepts and forwards this to build_survey_tree, see main.py's
    // /level route). Optional/omitted for every call site predating this
    // field, matching model/jobId's own backward-compat convention above.
    primerContext?: string,
    // Out parameter: which rubric ingestion scored this job with (`rubricVersion`: null when none, left undefined by an ingestion that does not
    // report it) and whether it did not get the one it should have (`degraded`). The result cache stores under the rubric the job really used.
    scored?: { rubricVersion?: string | null; degraded?: boolean },
    // Stops the call when its caller gives up (the wizard's baseline preview): the request is cancelled instead of left running.
    signal?: AbortSignal,
    // SURVEY: the framing of the field the business impact goes to (target-profile.ts); omitted, ingestion drafts none.
    impactFraming?: string,
  ): Promise<WorkItemTree> {
    const params = new URLSearchParams({ mode });
    if (model) params.set('model', model);
    if (impactFraming) params.set('impact_framing', impactFraming);
    if (jobId) params.set('job_id', jobId);
    if (linkTypeCatalog) {
      // ingestion (Python) expects snake_case keys (reference_name/name/
      // semantic_hint) -- AdoLinkType on this side is camelCase. Map at the
      // wire boundary rather than changing either side's native casing.
      params.set(
        'link_type_catalog',
        JSON.stringify(
          linkTypeCatalog.map((t) => ({
            reference_name: t.referenceName,
            name: t.name,
            semantic_hint: t.semanticHint ?? null,
          })),
        ),
      );
    }
    const limit = AbortSignal.timeout(this.maxDurationMs);
    try {
      const response = await ingestionFetch(`${this.baseUrl}/level?${params.toString()}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: `${NDJSON}, application/json`,
          ...identityHeaders(userId, primerContext),
          ...(await this.orgScopeHeader(userId)),
        },
        body: JSON.stringify(doc),
        dispatcher: this.levelAgent,
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      if (!response.ok) {
        throw await _ingestionError(response, `Ingestion /level request failed: `);
      }
      if (response.headers?.get?.('content-type')?.startsWith(NDJSON)) {
        const answer = await this.readLevelStream(response);
        if (scored) {
          const version = answer.rubric?.version;
          scored.rubricVersion = version === undefined || version === '' ? null : version;
          scored.degraded = answer.rubric?.degraded === true;
        }
        return answer.tree;
      }
      // An ingestion that does not stream: the tree is the body, the rubric is in headers.
      if (scored) {
        const version = response.headers?.get?.('x-req2ado-rubric-version');
        if (version !== null && version !== undefined) scored.rubricVersion = version === '' ? null : version;
        scored.degraded = response.headers?.get?.('x-req2ado-rubric-degraded') === '1';
      }
      return (await response.json()) as WorkItemTree;
    } catch (error) {
      throw this.describeLevelFailure(error, limit);
    }
  }

  /** The streamed /level answer: heartbeat lines (ignored; they only keep the connection from looking dead), then one result or error line. */
  private async readLevelStream(response: Response): Promise<{ tree: WorkItemTree; rubric?: { version?: string | null; degraded?: boolean } }> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const handle = (raw: string): { tree: WorkItemTree; rubric?: { version?: string | null; degraded?: boolean } } | undefined => {
      if (!raw.trim()) return undefined;
      const parsed = JSON.parse(raw) as LevelLine;
      if (parsed.type === 'error') {
        throw new IngestionHttpError(parsed.status ?? 502, `Ingestion /level request failed: ${parsed.detail ?? 'the run failed'}`);
      }
      return parsed.type === 'result' ? { tree: parsed.tree, rubric: parsed.rubric } : undefined;
    };
    let lastChunkAt = Date.now();
    for (;;) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch (error) {
        // undici ends a body that stayed silent past its idle limit with a bare "terminated"; the time since the last chunk is what says why.
        if (Date.now() - lastChunkAt >= this.idleTimeoutMs * 0.9) {
          throw new Error(`Ingestion /level went silent for ${seconds(this.idleTimeoutMs)} s (no heartbeat), so the run was given up on`);
        }
        throw error;
      }
      lastChunkAt = Date.now();
      const { done, value } = chunk;
      buffer += decoder.decode(value, { stream: !done });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const found = handle(buffer.slice(0, newline));
        if (found) return found;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (done) break;
    }
    const found = handle(buffer);
    if (found) return found;
    throw new Error('Ingestion /level ended without a result (the connection closed before the run finished)');
  }

  /** A stop by the total-duration limit says so; every other failure is passed on unchanged (the worker describes its network cause). */
  private describeLevelFailure(error: unknown, limit: AbortSignal): unknown {
    if (limit.aborted) {
      return new Error(`Ingestion /level was stopped: the run took longer than ${seconds(this.maxDurationMs)} s`);
    }
    return error;
  }

  // CR-7d rescore: re-judges ONE already-formalized requirement's current
  // description after a manual/AI-chat edit, without re-running /level's
  // whole-document pipeline. `categoryChecklist`, when supplied (the
  // item's OWN previously-scored qualityCategoryScores keys), forces the
  // rescore to judge the SAME rubric as the original scoring pass -- see
  // ingestion's score_single_requirement_text docstring for the
  // determinism guarantee this provides.
  async scoreItem(
    description: string,
    categoryChecklist?: string[] | null,
    userId?: string | null,
    model?: string | null,
    // The item's parents and children: the model grades it with them, as the job did (owner rule, 2026-12-16).
    relatives?: ItemRelatives | null,
    // The job's scoring background (Job.fileContext.scoringText); ingestion uses it only when its setting says so.
    background?: string | null,
  ): Promise<{
    qualityScore: number | null;
    qualityIssues: string[];
    qualityCategoryScores: Record<string, number> | null;
    qualityCategoryStatus: Record<string, 'not_applicable' | 'insufficient_evidence'> | null;
    qualityConfidence: string | null;
    qualityChecks: QualityCheckResult[] | null;
    qualityCategoryWeights: Record<string, number> | null;
    // The categories with an unmet knowledge-base condition; null when not graded by checks (or an older ingestion).
    qualityFailedCategories: string[] | null;
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/score-item`, {
      method: 'POST',
      // A model call behind it: the long-running dispatcher, so fetch's default 300 s header cut does not end it first.
      dispatcher: this.longRunningAgent,
      headers: { 'Content-Type': 'application/json', ...(await this.orgScopeHeader(userId)) },
      body: JSON.stringify({
        description,
        category_checklist: categoryChecklist ?? null,
        user_id: userId ?? null,
        model: model ?? null,
        ...(relatives ? { parents: relatives.parents, children: relatives.children } : {}),
        ...(background ? { background } : {}),
      }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /score-item request failed: `);
    }
    const body = (await response.json()) as {
      quality_score: number | null;
      quality_issues: string[];
      quality_category_scores: Record<string, number> | null;
      // Optional: an ingestion deployed before it existed sends none.
      quality_category_status?: Record<string, 'not_applicable' | 'insufficient_evidence'> | null;
      // Grading by the rubric's checks; optional: an older ingestion, or not graded by checks.
      quality_checks?: QualityCheckResult[] | null;
      quality_category_weights?: Record<string, number> | null;
      quality_failed_categories?: string[] | null;
      // SWEEP.md section 7's abstain channel. Optional in the parse (not
      // `string | null`) so an ingestion deployed before this field existed
      // still parses -- it reads as undefined, mapped to null below.
      quality_confidence?: string | null;
    };
    return {
      qualityScore: body.quality_score,
      qualityIssues: body.quality_issues,
      qualityCategoryScores: body.quality_category_scores,
      qualityCategoryStatus: body.quality_category_status ?? null,
      qualityConfidence: body.quality_confidence ?? null,
      qualityChecks: body.quality_checks ?? null,
      qualityCategoryWeights: body.quality_category_weights ?? null,
      qualityFailedCategories: body.quality_failed_categories ?? null,
    };
  }

  async getRubric(userId: string): Promise<Rubric> {
    // The user is identified by a header, not in the URL: ingestion's access log records URLs.
    const response = await ingestionFetch(`${this.baseUrl}/kb/rubric`, { headers: { ...identityHeaders(userId), ...(await this.orgScopeHeader(userId)) } });
    if (!response.ok) throw await _ingestionError(response, `Ingestion /kb/rubric request failed: `);
    return (await response.json()) as Rubric;
  }

  // Stores the user's pins (a category fixed, or one of their own) and removals, and returns the rubric that results. Empty lists return to
  // the derived rubric. Ingestion refuses a list that makes no sense with a 400 and a reason.
  async putRubric(userId: string, input: { pinned: RubricPinInput[]; removed: string[] }): Promise<Rubric> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/rubric`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(await this.orgScopeHeader(userId)) },
      body: JSON.stringify({ user_id: userId, pinned: input.pinned, removed: input.removed }),
    });
    if (!response.ok) throw await _ingestionError(response, `Ingestion /kb/rubric update failed: `);
    return (await response.json()) as Rubric;
  }

  /** Stores a choice to use a knowledge-base file judged not relevant ("Use it anyway"), or takes it back; every file used anyway. */
  async putRelevanceOverride(scopeKey: string, file: string, use: boolean): Promise<{ useAnyway: string[] }> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/relevance-override`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: scopeKey, file, use }),
    });
    if (!response.ok) throw await _ingestionError(response, `Ingestion /kb/relevance-override failed: `);
    return (await response.json()) as { useAnyway: string[] };
  }

  async explainScores(input: {
    title: string | null;
    description: string;
    type: string;
    categoryScores: Record<string, number> | null;
    categories?: string[];
    context: unknown;
    userId?: string | null;
    model?: string | null;
  }): Promise<ScoreExplanation> {
    const response = await ingestionFetch(`${this.baseUrl}/score-explain`, {
      method: 'POST',
      // A model call behind it: the long-running dispatcher, so fetch's default 300 s header cut does not end it first.
      dispatcher: this.longRunningAgent,
      headers: { 'Content-Type': 'application/json', ...(await this.orgScopeHeader(input.userId)) },
      body: JSON.stringify({
        title: input.title,
        description: input.description,
        type: input.type,
        category_scores: input.categoryScores,
        ...(input.categories ? { categories: input.categories } : {}),
        context: input.context,
        user_id: input.userId ?? null,
        model: input.model ?? null,
      }),
    });
    if (!response.ok) throw await _ingestionError(response, `Ingestion /score-explain request failed: `);
    return (await response.json()) as ScoreExplanation;
  }

  // The original wording at one item's stored span (the review dialog's evidence strip): ingestion re-parses the job's kept
  // upload with the pipeline's loader, since the offsets index extracted text, not file bytes. No model call. Throws on a
  // failed request; the caller turns that into an "unavailable" answer.
  async sourceExcerpt(
    fileBuffer: Buffer,
    filename: string,
    request: SourceExcerptRequest & { languages?: string },
    signal?: AbortSignal,
  ): Promise<IngestionSourceExcerpt> {
    const form = new FormData();
    form.append('file', new Blob([fileBuffer]), filename);
    const params = new URLSearchParams({ start_offset: String(request.startOffset), end_offset: String(request.endOffset), extent: request.extent });
    if (request.blockId) params.set('block_id', request.blockId);
    if (request.lastBlockId) params.set('last_block_id', request.lastBlockId);
    if (request.page != null) params.set('page', String(request.page));
    if (request.rowHint) params.set('row_hint', request.rowHint);
    if (request.languages) params.set('languages', request.languages);
    const response = await ingestionFetch(`${this.baseUrl}/source-excerpt?${params.toString()}`, {
      method: 'POST',
      body: form,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw await _ingestionError(response, `Ingestion /source-excerpt request failed: `);
    return (await response.json()) as IngestionSourceExcerpt;
  }

  // A job served from the result cache skips /ingest and /level, which is where ingestion writes the run map: this asks it to publish
  // the map from the cached document. Display only: false (never an error) when it could not.
  async publishDocumentMap(doc: CanonicalDoc, jobId: string): Promise<boolean> {
    try {
      const response = await ingestionFetch(`${this.baseUrl}/document-map?job_id=${encodeURIComponent(jobId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(doc),
      });
      if (!response.ok) return false;
      return ((await response.json()) as { published?: unknown }).published === true;
    } catch {
      return false;
    }
  }

  // What a stored job result depends on besides the file: this ingestion build and the version of the profile the user's jobs are
  // scored with (null without one). null when it cannot be read: the caller then caches nothing rather than guess.
  async cacheScope(userId: string): Promise<{ ingestion: string; profile: string | null } | null> {
    try {
      const response = await ingestionFetch(`${this.baseUrl}/cache-scope`, { headers: { ...identityHeaders(userId), ...(await this.orgScopeHeader(userId)) } });
      if (!response.ok) return null;
      const body = (await response.json()) as { ingestion?: unknown; profile?: unknown };
      if (typeof body?.ingestion !== 'string') return null;
      return { ingestion: body.ingestion, profile: typeof body.profile === 'string' ? body.profile : null };
    } catch {
      return null;
    }
  }

  // How a file states its structure (the pre-study). Without `rulebook`: the model is asked (the uploaded file, when there is one, is attached to its calls);
  // with it: a user's edit is checked against the document, no model involved. A rulebook that does not fit the file answers 422 with the reason.
  async prestudy(
    doc: CanonicalDoc,
    // `fresh`: ask the model again instead of reusing its cached answers (the wizard's "Read again").
    // `jobId`: the job the reading is for, so its live screen names the step (absent for the wizard).
    options: { userId?: string; model?: string; fileId?: string; rulebook?: Record<string, unknown>; fresh?: boolean; jobId?: string; signal?: AbortSignal } = {},
  ): Promise<PrestudyResult> {
    const timeout = AbortSignal.timeout(PRESTUDY_TIMEOUT_MS);
    const jobQuery = options.jobId ? `?${new URLSearchParams({ job_id: options.jobId }).toString()}` : '';
    const response = await ingestionFetch(`${this.baseUrl}/prestudy${jobQuery}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...identityHeaders(options.userId),
        ...(options.fileId ? { 'X-Req2Ado-File-Id': options.fileId } : {}),
      },
      body: JSON.stringify({ doc, ...(options.model ? { model: options.model } : {}), ...(options.rulebook ? { rulebook: options.rulebook } : {}), ...(options.fresh ? { fresh: true } : {}) }),
      // Ingestion answers only when every ask is done: without this dispatcher fetch's default 300 s header cut fires before PRESTUDY_TIMEOUT_MS.
      dispatcher: this.longRunningAgent,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (!response.ok) throw await _ingestionError(response, 'Ingestion /prestudy request failed: ');
    return (await response.json()) as PrestudyResult;
  }

  // The customer-code pass of the study on its own (ingestion's /customer-code/study): by code, no model, the same for every engine. `rule` is the
  // proposal in the rule's JSON form (null when no column fits); `details` lists every candidate column for the wizard.
  async customerCodeStudy(doc: CanonicalDoc, options: { signal?: AbortSignal } = {}): Promise<{ rule: Record<string, unknown> | null; details: Record<string, unknown> }> {
    const response = await ingestionFetch(`${this.baseUrl}/customer-code/study`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc }),
      dispatcher: this.longRunningAgent,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw await _ingestionError(response, 'Ingestion /customer-code/study request failed: ');
    return (await response.json()) as { rule: Record<string, unknown> | null; details: Record<string, unknown> };
  }

  // The Study of a parsed document (ingestion's /study): one reading of it, its grounded facts and orientation. Fail-open on ingestion's
  // side (a partial Study, never an error for a model that fails); aborting the signal cancels the reading.
  // `jobId`: the job the reading is for, so its study stage counts the windows as they are read.
  async study(
    doc: CanonicalDoc,
    // fileContext: a With AI review job, which also wants a spreadsheet described (Study.file_context).
    options: { userId?: string; model?: string; jobId?: string; signal?: AbortSignal; fileContext?: boolean; notes?: string } = {},
  ): Promise<Record<string, unknown>> {
    const query = options.jobId ? `?${new URLSearchParams({ job_id: options.jobId }).toString()}` : '';
    const response = await ingestionFetch(`${this.baseUrl}/study${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...identityHeaders(options.userId) },
      body: JSON.stringify({ doc, ...(options.model ? { model: options.model } : {}), ...(options.fileContext ? { file_context: true } : {}), ...(options.notes ? { notes: options.notes } : {}) }),
      dispatcher: this.longRunningAgent,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw await _ingestionError(response, 'Ingestion /study request failed: ');
    return (await response.json()) as Record<string, unknown>;
  }

  // The same reading streamed (the wizard): heartbeat lines with windowsDone/windowsTotal, then one result line with the Study. Returns the
  // response body to relay as it arrives; aborting the signal closes it, which cancels the reading.
  async studyStream(doc: CanonicalDoc, options: { userId?: string; model?: string; signal?: AbortSignal } = {}): Promise<ReadableStream<Uint8Array>> {
    const response = await ingestionFetch(`${this.baseUrl}/study`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: NDJSON, ...identityHeaders(options.userId) },
      body: JSON.stringify({ doc, ...(options.model ? { model: options.model } : {}) }),
      dispatcher: this.longRunningAgent,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok || !response.body) throw await _ingestionError(response, 'Ingestion /study request failed: ');
    return response.body;
  }

  // The figure captions of a document parsed with deferCaptions, written after its Study with the Study's orientation as their context.
  async captions(
    doc: CanonicalDoc,
    jobId: string,
    options: { study?: Record<string, unknown> | null; userId?: string; visionModel?: string; signal?: AbortSignal } = {},
  ): Promise<CanonicalDoc> {
    const response = await ingestionFetch(`${this.baseUrl}/captions?${new URLSearchParams({ job_id: jobId }).toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...identityHeaders(options.userId) },
      body: JSON.stringify({
        doc,
        ...(options.study ? { study: options.study } : {}),
        ...(options.visionModel ? { vision_model: options.visionModel } : {}),
      }),
      dispatcher: this.longRunningAgent,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) throw await _ingestionError(response, 'Ingestion /captions request failed: ');
    return (await response.json()) as CanonicalDoc;
  }

  // How a file is studied right now (prompts, schemas, votes, code pass); null when it cannot be read: a stored rulebook is then reused only if the user edited it.
  async prestudyVersion(): Promise<string | null> {
    try {
      const response = await ingestionFetch(`${this.baseUrl}/prestudy/version`);
      if (!response.ok) return null;
      const body = (await response.json()) as { version?: unknown };
      return typeof body?.version === 'string' ? body.version : null;
    } catch {
      return null;
    }
  }

  // A proposed rewrite judged against the original in ONE model call (same frame, same rubric, the user's KB profile context), plus
  // ingestion's deterministic checks of the proposal. Ingestion's /rewrite/compare answers camelCase already.
  async compareRewrite(
    original: { title: string | null; description: string },
    proposed: { title: string | null; description: string },
    categoryChecklist: string[] | null,
    userId?: string | null,
    model?: string | null,
    // warningsOnly: only the checks that need no model, answered at once (the prediction can take as long as a model call).
    // relatives: the item's parents and children, both texts are judged with them (owner rule, 2026-12-16).
    // signal: the reviewer left the item, so nobody waits for the prediction; closing this request makes ingestion stop the run.
    options?: { warningsOnly?: boolean; relatives?: ItemRelatives; signal?: AbortSignal },
  ): Promise<RewriteComparison> {
    const response = await ingestionFetch(`${this.baseUrl}/rewrite/compare`, {
      method: 'POST',
      // A model call behind it: the long-running dispatcher, so fetch's default 300 s header cut does not end it first.
      dispatcher: this.longRunningAgent,
      ...(options?.signal ? { signal: options.signal } : {}),
      headers: { 'Content-Type': 'application/json', ...(await this.orgScopeHeader(userId)) },
      body: JSON.stringify({
        original_title: original.title,
        original_description: original.description,
        proposed_title: proposed.title,
        proposed_description: proposed.description,
        category_checklist: categoryChecklist,
        user_id: userId ?? null,
        model: model ?? null,
        ...(options?.warningsOnly ? { warnings_only: true } : {}),
        ...(options?.relatives ? { parents: options.relatives.parents, children: options.relatives.children } : {}),
      }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /rewrite/compare request failed: `);
    }
    return (await response.json()) as RewriteComparison;
  }

  // Post-hoc retry of one optional enhancement pass for a handful of items
  // that failed during the run (see ingestion's POST /enhance-items). Each
  // returned id carries only the fields the pass is allowed to change;
  // `omitted` lists ids the model returned nothing usable for. A non-2xx
  // (including the 502 ingestion uses for a failed LLM call) throws.
  async enhanceItems(
    enhancementPass: EnhancementPass,
    // parent_summary: `text` is the node's current title and the three optional fields carry what its
    // summary is written from (every descendant Requirement's title/description, the direct children's titles).
    items: {
      id: string;
      text: string;
      type: string;
      context: string;
      requirement_titles?: string[];
      requirement_descriptions?: string[];
      child_titles?: string[];
    }[],
    userId?: string | null,
    model?: string | null,
  ): Promise<{
    results: Record<
      string,
      { title?: string; tags?: string[]; description?: string; groundingScore?: number; titleCollision?: boolean; descriptionSuggestion?: string }
    >;
    omitted: string[];
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/enhance-items`, {
      method: 'POST',
      // A model call behind it: the long-running dispatcher, so fetch's default 300 s header cut does not end it first.
      dispatcher: this.longRunningAgent,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enhancement_pass: enhancementPass, items, user_id: userId ?? null, model: model ?? null }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /enhance-items request failed: `);
    }
    const body = (await response.json()) as {
      results: Record<
        string,
        {
          title: string | null;
          tags: string[] | null;
          description: string | null;
          grounding_score: number | null;
          title_collision?: boolean;
          description_suggestion?: string | null;
        }
      >;
      omitted: string[];
    };
    const results: Record<
      string,
      { title?: string; tags?: string[]; description?: string; groundingScore?: number; titleCollision?: boolean; descriptionSuggestion?: string }
    > = {};
    for (const [id, entry] of Object.entries(body.results)) {
      results[id] = {
        ...(entry.title != null ? { title: entry.title } : {}),
        ...(entry.title_collision ? { titleCollision: true } : {}),
        ...(entry.tags != null ? { tags: entry.tags } : {}),
        ...(entry.description != null ? { description: entry.description } : {}),
        ...(entry.grounding_score != null ? { groundingScore: entry.grounding_score } : {}),
        ...(entry.description_suggestion != null ? { descriptionSuggestion: entry.description_suggestion } : {}),
      };
    }
    return { results, omitted: body.omitted };
  }

  // title: blended 50/50 with the description embedding on the ingestion
  // side -- description alone can't separate "same requirement, reworded"
  // from "different requirement, same topic" (confirmed real miss: a true
  // duplicate scored 0.755, its nearest false neighbor 0.747). See
  // check_for_duplicates.py's own docstring for the full rationale.
  // `threshold` is optional and Settings-window-driven (NEW-07) -- when
  // omitted, ingestion falls back to its own unchanged 0.90 default.
  async checkDuplicate(
    text: string,
    title: string,
    areaPath: string,
    threshold?: number,
    // Knowledge Base scope key -- same submitting-user identity level()/
    // ingest() already thread as `user_id`, now also needed here so the
    // dedup tie-break LLM judge call (check_for_duplicates.py's
    // judge_duplicate_pair) can resolve the caller's per-user Open WebUI
    // connection instead of failing unauthenticated. Optional: an older/
    // mocked call site (or a job with no userId) simply doesn't get the
    // LLM tie-break judge, same "no LLM judge available" degrade
    // check_for_duplicates.py already has for judge_client=None.
    userId?: string,
    // Job transparency (B9b): lets ingestion show a confirmed duplicate side by
    // side on this job's running screen. Display only, optional.
    jobId?: string,
    // What the item is compared against: its own kind (Epic / Feature / Requirement) and how wide to look (the area path and the
    // ones under it, or the whole project). Both omitted: as before.
    options?: {
      typeCategory?: string;
      scope?: 'area_path' | 'project';
      // C4 (see ingestion's DedupCheckRequest): the canonical statement, printed Customer ID and section path, and the job's model.
      statement?: string;
      customerId?: string | null;
      parentPath?: string[];
      model?: string;
    },
  ): Promise<{
    isDuplicate: boolean;
    matchedItemId: string | null;
    similarity: number | null;
    judgeVerdict: string | null;
    matchedText: string | null;
    numericComparison: string | null;
    differentCustomerIds: boolean;
    differentSectionPaths: boolean;
    skipWithheldReason: 'different_customer_ids' | 'different_section_paths' | null;
    contentMatchItemId: string | null;
    contentRelation: string | null;
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/dedup/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        title,
        area_path: areaPath,
        ...(threshold !== undefined ? { threshold } : {}),
        ...(userId ? { user_id: userId } : {}),
        ...(jobId ? { job_id: jobId } : {}),
        ...(options?.typeCategory ? { type_category: options.typeCategory } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.statement ? { statement: options.statement } : {}),
        ...(options?.customerId ? { customer_id: options.customerId } : {}),
        ...(options?.parentPath && options.parentPath.length > 0 ? { parent_path: options.parentPath } : {}),
        ...(options?.model ? { model: options.model } : {}),
      }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /dedup/check request failed: `);
    }
    const body = (await response.json()) as {
      is_duplicate: boolean;
      matched_item_id: string | null;
      similarity: number | null;
      judge_verdict?: string | null;
      matched_text?: string | null;
      numeric_comparison?: string | null;
      different_customer_ids?: boolean;
      different_section_paths?: boolean;
      skip_withheld_reason?: string | null;
      content_match_item_id?: string | null;
      content_relation?: string | null;
    };
    // The verdict and the matched item's text are only for the decision log (why was this item skipped?); the check itself needs neither.
    return {
      isDuplicate: body.is_duplicate,
      matchedItemId: body.matched_item_id,
      similarity: body.similarity,
      judgeVerdict: body.judge_verdict ?? null,
      matchedText: body.matched_text ?? null,
      numericComparison: body.numeric_comparison ?? null,
      differentCustomerIds: body.different_customer_ids === true,
      // The judge's verdict alone would have proposed a skip, but the items' known Customer IDs or section paths differ: kept, reported.
      differentSectionPaths: body.different_section_paths === true,
      skipWithheldReason:
        body.skip_withheld_reason === 'different_customer_ids' || body.skip_withheld_reason === 'different_section_paths'
          ? body.skip_withheld_reason
          : null,
      // Canonical statement only: a stored item whose text is this statement's, exactly or as a part (never a similarity score).
      contentMatchItemId: body.content_match_item_id ?? null,
      contentRelation: body.content_relation ?? null,
    };
  }

  async upsertDedupEntry(itemId: string, text: string, title: string, areaPath: string, userId?: string, typeCategory?: string): Promise<void> {
    const response = await ingestionFetch(`${this.baseUrl}/dedup/upsert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: itemId, text, title, area_path: areaPath, ...(userId ? { user_id: userId } : {}), ...(typeCategory ? { type_category: typeCategory } : {}) }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /dedup/upsert request failed: `);
    }
  }

  /**
   * Batches multiple items into a single /dedup/upsert-batch call -- one
   * embed() round-trip for all of them, instead of confirm()'s previous
   * per-node loop triggering one /dedup/upsert (and one embed() call) per
   * item. A no-op for an empty list (never makes the HTTP call at all).
   * `userId` is batch-wide (every item comes from the same job's confirm()
   * run) -- needed so ingestion's /llm/embed call can resolve the
   * submitting user's own Open WebUI connection.
   */
  // SSE reading sessions (ingestion's /structure/reading*). A refusal keeps ingestion's code: "disabled", "expired",
  // "mismatch" (with the field), "claimed" (with the job id) or "read_failed".
  async readStructure(
    doc: CanonicalDoc,
    fileSha256: string,
    model: string,
    userId: string,
    // jobId (plan S3): the job reads the structure itself after Start; no session is kept, and `reading` is what /level takes.
    options: { onProgress?: (progress: StructureProgress) => void; signal?: AbortSignal; jobId?: string } = {},
  ): Promise<{ sessionId: string; expiresAt: number; model: string; contract: Record<string, unknown>; assets?: Record<string, number>; outline?: Record<string, unknown>; reading?: Record<string, unknown> }> {
    // A file of many parts takes several model calls of minutes each. Streamed, ingestion sends a line every few seconds, so the wait
    // is bounded by silence (levelAgent's idle limit), never by fetch's default 5 minutes for the answer (owner finding 2026-12-13).
    // Aborting `signal` closes the stream, which cancels the reading on ingestion's side. An older ingestion answers plain JSON.
    const response = await ingestionFetch(`${this.baseUrl}/structure/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ doc, file_sha256: fileSha256, model, user_id: userId, ...(options.jobId ? { job_id: options.jobId } : {}) }),
      dispatcher: this.levelAgent,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { detail?: { code?: string; message?: string; field?: string; jobId?: string; part?: unknown } }).detail;
      const part = typeof detail?.part === 'number' && Number.isInteger(detail.part) && detail.part > 0 ? detail.part : undefined;
      throw new StructureReadingError(response.status, detail?.code ?? 'error', detail?.message ?? `Ingestion /structure/reading failed: ${response.status}`, detail?.field, detail?.jobId, part);
    }
    const body = (response.headers.get('content-type') ?? '').includes('application/x-ndjson')
      ? await readStructureStream(response, options.onProgress)
      : ((await response.json()) as Record<string, unknown>);
    return {
      sessionId: body.session_id as string,
      expiresAt: body.expires_at as number,
      model: body.model as string,
      contract: body.contract as Record<string, unknown>,
      // What the preview says about the reading's figures and tables (counts only): absent from an older ingestion.
      ...(body.assets && typeof body.assets === 'object' ? { assets: body.assets as Record<string, number> } : {}),
      // The tree the job builds from this reading (the page's "What it will build"): absent from an older ingestion or when it failed.
      ...(body.outline && typeof body.outline === 'object' ? { outline: body.outline as Record<string, unknown> } : {}),
      ...(body.reading && typeof body.reading === 'object' ? { reading: body.reading as Record<string, unknown> } : {}),
    };
  }

  async claimReading(sessionId: string, userId: string, fileSha256: string, model: string, jobId: string): Promise<Record<string, unknown>> {
    return this.structureCall('/structure/reading/claim', { session_id: sessionId, user_id: userId, file_sha256: fileSha256, model, job_id: jobId });
  }

  async releaseReading(sessionId: string, userId: string, jobId: string): Promise<void> {
    await this.structureCall('/structure/reading/release', { session_id: sessionId, user_id: userId, job_id: jobId });
  }

  async completeReading(sessionId: string, userId: string, jobId: string): Promise<void> {
    await this.structureCall('/structure/reading/complete', { session_id: sessionId, user_id: userId, job_id: jobId });
  }

  // Which engine new jobs use, whether reading storage is authorised, and the activation scope (ingestion's settings, one source).
  // An unknown engine value reads as SSE: never a silent legacy run.
  async structureStatus(): Promise<StructureStatus> {
    const response = await ingestionFetch(`${this.baseUrl}/structure/status`);
    if (!response.ok) throw await _ingestionError(response, 'Ingestion /structure/status request failed: ');
    const body = (await response.json()) as { engine?: unknown; storage_authorized?: unknown; scope?: unknown };
    return {
      engine: body.engine === 'legacy' ? 'legacy' : 'sse',
      storageAuthorized: body.storage_authorized === true,
      scope: Array.isArray(body.scope) ? body.scope.filter((entry): entry is string => typeof entry === 'string') : [],
    };
  }

  async cancelReading(sessionId: string, userId: string): Promise<void> {
    await this.structureCall('/structure/reading/cancel', { session_id: sessionId, user_id: userId });
  }

  private async structureCall(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await ingestionFetch(`${this.baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { detail?: { code?: string; message?: string; field?: string; jobId?: string } }).detail;
      throw new StructureReadingError(response.status, detail?.code ?? 'error', detail?.message ?? `Ingestion ${path} failed: ${response.status}`, detail?.field, detail?.jobId);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async upsertDedupEntriesBatch(
    items: { itemId: string; text: string; title: string; areaPath: string; typeCategory?: string; customerId?: string | null; parentPath?: string[] }[],
    userId?: string,
  ): Promise<void> {
    if (items.length === 0) return;
    const response = await ingestionFetch(`${this.baseUrl}/dedup/upsert-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: items.map((item) => ({
          item_id: item.itemId,
          text: item.text,
          title: item.title,
          area_path: item.areaPath,
          ...(item.typeCategory ? { type_category: item.typeCategory } : {}),
          // Kept with the index entry for the duplicate judge (C4), when known.
          ...(item.customerId ? { customer_id: item.customerId } : {}),
          ...(item.parentPath && item.parentPath.length > 0 ? { parent_path: item.parentPath } : {}),
        })),
        ...(userId ? { user_id: userId } : {}),
      }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /dedup/upsert-batch request failed: `);
    }
  }

  /**
   * Counterpart to upsertDedupEntry -- removes a stale dedup_skip match's
   * Chroma entry once verifyExistingAdoIdsStillExist has downgraded it to
   * 'create' (its ADO work item no longer exists), so the same dead id
   * doesn't keep matching future jobs against this area path.
   */
  async deleteDedupEntry(itemId: string, areaPath: string): Promise<void> {
    const response = await ingestionFetch(`${this.baseUrl}/dedup/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: itemId, area_path: areaPath }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /dedup/delete request failed: `);
    }
  }

  /**
   * Irreversibly drops a user's entire KB collection -- the admin/CLI
   * remediation (scripts/purge-user-data.ts) for a deleted-and-recreated
   * ADO account whose new session resolves to the same descriptor-derived
   * userId as the old one. Never called from any normal request path.
   */
  async purgeUserKb(userId: string): Promise<void> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/collection?user_id=${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      // Ingestion refuses to drop a whole collection unless the exact user id is repeated here.
      headers: { 'X-Req2Ado-Confirm-Purge': userId },
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/collection delete request failed: `);
    }
  }

  /**
   * Builds (or returns the stored) KB profile of a user: what their whole knowledge base says about defining, writing and
   * judging work items. Ingestion only rebuilds when a document or the model changed. null: the user has no KB documents.
   */
  async buildKbProfile(
    userId: string,
    model: string,
    // The organisation's knowledge base (kb-scope.ts) to build instead of the user's own; `userId` is then the administrator whose model builds it.
    kbScope?: string,
  ): Promise<{ version: string; builtWith: string; docsInKb: number; docsContributing: number } | null> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, model, ...(kbScope ? { kb_scope: kbScope } : {}) }),
      dispatcher: this.longRunningAgent,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/profile request failed: `);
    }
    return (await response.json()) as { version: string; builtWith: string; docsInKb: number; docsContributing: number };
  }

  /**
   * The stored KB profile for the user (what each document contributed to the grading rubric, and the conflicts between
   * documents), exactly as ingestion holds it. null: none is stored yet (no build has finished, or the user has no documents).
   */
  async getKbProfile(userId: string): Promise<StoredKbProfile | null> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/profile?${new URLSearchParams({ user_id: userId }).toString()}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion GET /kb/profile request failed: `);
    }
    return (await response.json()) as StoredKbProfile;
  }

  async ingestUrl(
    url: string,
    userId: string,
    docType: string | null,
    graphToken?: string | null,
    retrievalMode?: string | null,
    // The organisation's knowledge base (kb-scope.ts) to store into instead of the user's own; `userId` is then the administrator acting.
    kbScope?: string,
  ): Promise<{
    documentName: string;
    driveitemId: string;
    mimeType: string | null;
    sizeBytes: number;
    chunksStored: number;
    // Chunks the vector store really holds for the file after the call (the
    // existing count on a skip-unchanged re-ingest); null from an older
    // ingestion service that does not report it.
    chunksInStore: number | null;
    skippedUnchanged: boolean;
    // The SharePoint library the file is in, when the ingestion service says (absent from an older one).
    driveId?: string;
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/ingest-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        user_id: userId,
        doc_type: docType,
        graph_token: graphToken ?? null,
        ...(kbScope ? { kb_scope: kbScope } : {}),
        retrieval_mode: retrievalMode ?? null,
        ...this.kbOcrLanguagesField(),
      }),
      dispatcher: this.longRunningAgent,
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/ingest-url request failed: `);
    }
    const body = (await response.json()) as {
      document_name: string;
      driveitem_id: string;
      mime_type: string | null;
      size_bytes: number;
      chunks_stored: number;
      chunks_in_store?: number | null;
      skipped_unchanged: boolean;
      drive_id?: string | null;
    };
    return {
      documentName: body.document_name,
      driveitemId: body.driveitem_id,
      mimeType: body.mime_type,
      sizeBytes: body.size_bytes,
      chunksStored: body.chunks_stored,
      chunksInStore: body.chunks_in_store ?? null,
      skippedUnchanged: body.skipped_unchanged,
      ...(body.drive_id ? { driveId: body.drive_id } : {}),
    };
  }

  async ingestFolderUrl(
    url: string,
    userId: string,
    docType: string | null,
    recursive = false,
    graphToken?: string | null,
    // The organisation's knowledge base (kb-scope.ts) to store into instead of the user's own; `userId` is then the administrator acting.
    kbScope?: string,
  ): Promise<{ files: FolderIngestFile[] }> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/ingest-folder-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, user_id: userId, doc_type: docType, recursive, graph_token: graphToken ?? null, ...(kbScope ? { kb_scope: kbScope } : {}), ...this.kbOcrLanguagesField() }),
      dispatcher: this.longRunningAgent,
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/ingest-folder-url request failed: `);
    }
    const body = (await response.json()) as {
      files: {
        file: string;
        status: string;
        chunks_stored: number;
        chunks_in_store?: number | null;
        driveitem_id: string | null;
        mime_type: string | null;
        size_bytes: number | null;
        reason: string | null;
        relative_path: string | null;
        drive_id?: string | null;
      }[];
    };
    return {
      files: body.files.map((f) => ({
        file: f.file,
        status: f.status,
        chunksStored: f.chunks_stored,
        chunksInStore: f.chunks_in_store ?? null,
        driveitemId: f.driveitem_id,
        mimeType: f.mime_type,
        sizeBytes: f.size_bytes,
        reason: f.reason,
        relativePath: f.relative_path,
        ...(f.drive_id ? { driveId: f.drive_id } : {}),
      })),
    };
  }

  // Ingests exactly one file already returned by browseFolder/browseChildren
  // (addressed by its Graph download URL, not a sharing link) -- backs the
  // tree view's per-row ingest action.
  async ingestItem(
    name: string,
    itemId: string,
    downloadUrl: string,
    userId: string,
    docType: string | null,
    graphToken?: string | null,
    retrievalMode?: string | null,
    // The organisation's knowledge base (kb-scope.ts) to store into instead of the user's own; `userId` is then the administrator acting.
    kbScope?: string,
  ): Promise<{
    documentName: string;
    driveitemId: string;
    mimeType: string | null;
    sizeBytes: number;
    chunksStored: number;
    // Chunks the vector store really holds for the file after the call (the
    // existing count on a skip-unchanged re-ingest); null from an older
    // ingestion service that does not report it.
    chunksInStore: number | null;
    skippedUnchanged: boolean;
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/ingest-item`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        item_id: itemId,
        download_url: downloadUrl,
        user_id: userId,
        doc_type: docType,
        graph_token: graphToken ?? null,
        ...(kbScope ? { kb_scope: kbScope } : {}),
        retrieval_mode: retrievalMode ?? null,
        ...this.kbOcrLanguagesField(),
      }),
      dispatcher: this.longRunningAgent,
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/ingest-item request failed: `);
    }
    const body = (await response.json()) as {
      document_name: string;
      driveitem_id: string;
      mime_type: string | null;
      size_bytes: number;
      chunks_stored: number;
      chunks_in_store?: number | null;
      skipped_unchanged: boolean;
    };
    return {
      documentName: body.document_name,
      driveitemId: body.driveitem_id,
      mimeType: body.mime_type,
      sizeBytes: body.size_bytes,
      chunksStored: body.chunks_stored,
      chunksInStore: body.chunks_in_store ?? null,
      skippedUnchanged: body.skipped_unchanged,
    };
  }

  async deleteDocument(userId: string, sourceFile: string, sourceId: string): Promise<void> {
    const params = new URLSearchParams({ user_id: userId, source_file: sourceFile, source_id: sourceId });
    const response = await ingestionFetch(`${this.baseUrl}/kb/documents?${params.toString()}`, { method: 'DELETE' });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion DELETE /kb/documents request failed: `);
    }
  }

  /** What the user's KB really holds, one entry per source (a null source_id is content that carries none). Read-only. */
  async listKbSources(userId: string): Promise<KbSourceEntry[]> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/sources?${new URLSearchParams({ user_id: userId }).toString()}`);
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion GET /kb/sources request failed: `);
    }
    return (await response.json()) as KbSourceEntry[];
  }

  /** Deletes the user's chunks that carry no source_id (which deleteDocument, matching on source_id, cannot reach); returns how many. */
  async deleteUnattributedKbChunks(userId: string): Promise<number> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/sources/unattributed?${new URLSearchParams({ user_id: userId }).toString()}`, { method: 'DELETE' });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion DELETE /kb/sources/unattributed request failed: `);
    }
    return ((await response.json()) as { deleted: number }).deleted;
  }

  async setRetrievalMode(userId: string, sourceId: string, retrievalMode: 'retrieve' | 'always_include'): Promise<void> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/documents/retrieval-mode`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, source_id: sourceId, retrieval_mode: retrievalMode }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion PUT /kb/documents/retrieval-mode request failed: `);
    }
  }

  /**
   * Ingests one file addressed by drive + item id. Unlike ingestItem, no download URL is passed: ingestion looks the item up
   * and downloads it when called, so a file queued long ago is not at the mercy of a link that has since expired. `signal`
   * lets the caller stop waiting for a slow file.
   */
  async ingestDriveItem(
    driveId: string,
    itemId: string,
    userId: string,
    docType: string | null,
    graphToken?: string | null,
    retrievalMode?: 'retrieve' | 'always_include' | null,
    signal?: AbortSignal,
    // The organisation's knowledge base (kb-scope.ts) to store into instead of the user's own; `userId` is then the administrator acting.
    kbScope?: string,
  ): Promise<{
    documentName: string;
    driveitemId: string;
    mimeType: string | null;
    sizeBytes: number;
    chunksStored: number;
    // Chunks the vector store really holds for the file after the call (the existing count on a skip-unchanged); null from
    // an older ingestion service that does not report it.
    chunksInStore: number | null;
    skippedUnchanged: boolean;
  }> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/ingest-drive-item`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        drive_id: driveId,
        item_id: itemId,
        user_id: userId,
        doc_type: docType,
        graph_token: graphToken ?? null,
        ...(kbScope ? { kb_scope: kbScope } : {}),
        retrieval_mode: retrievalMode ?? null,
        ...this.kbOcrLanguagesField(),
      }),
      dispatcher: this.longRunningAgent,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/ingest-drive-item request failed: `);
    }
    const body = (await response.json()) as {
      document_name: string;
      driveitem_id: string;
      mime_type: string | null;
      size_bytes: number;
      chunks_stored: number;
      chunks_in_store?: number | null;
      skipped_unchanged: boolean;
    };
    return {
      documentName: body.document_name,
      driveitemId: body.driveitem_id,
      mimeType: body.mime_type,
      sizeBytes: body.size_bytes,
      chunksStored: body.chunks_stored,
      chunksInStore: body.chunks_in_store ?? null,
      skippedUnchanged: body.skipped_unchanged,
    };
  }

  async browseFolder(url: string, graphToken?: string | null): Promise<FolderChild[]> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/browse-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, graph_token: graphToken ?? null }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/browse-folder request failed: `);
    }
    return mapFolderChildren(
      (await response.json()) as { id: string; name: string; mime_type: string | null; size_bytes: number; is_folder: boolean; drive_id: string | null; download_url: string | null }[],
    );
  }

  async browseChildren(driveId: string, itemId: string, graphToken?: string | null): Promise<FolderChild[]> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/browse-children`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ drive_id: driveId, item_id: itemId, graph_token: graphToken ?? null }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/browse-children request failed: `);
    }
    return mapFolderChildren(
      (await response.json()) as { id: string; name: string; mime_type: string | null; size_bytes: number; is_folder: boolean; drive_id: string | null; download_url: string | null }[],
    );
  }

  // Raw model-response captures behind any soft-failure warning this job's
  // SURVEY run produced (see app.debug_capture) -- surfaced to the caller
  // (jobs.controller.ts's GET /jobs/:id/debug) so a reviewer can see what
  // the model actually said without re-running the job. Empty array is the
  // common case (no soft failures occurred).
  async getDebugCaptures(jobId: string): Promise<{ kind: string; identifier: string; content: string }[]> {
    const response = await ingestionFetch(`${this.baseUrl}/debug/${encodeURIComponent(jobId)}`);
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /debug request failed: `);
    }
    return (await response.json()) as { kind: string; identifier: string; content: string }[];
  }

  async getSharePointStatus(graphToken?: string | null): Promise<SharePointStatus> {
    const response = await ingestionFetch(`${this.baseUrl}/kb/sharepoint/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ graph_token: graphToken ?? null }),
    });
    if (!response.ok) {
      throw await _ingestionError(response, `Ingestion /kb/sharepoint/status request failed: `);
    }
    const body = (await response.json()) as { status: SharePointStatus['status']; expires_in_seconds: number | null };
    return { status: body.status, expiresInSeconds: body.expires_in_seconds };
  }
}

export interface SharePointStatus {
  status: 'not_configured' | 'valid' | 'invalid' | 'unreachable';
  expiresInSeconds: number | null;
}

export interface FolderChild {
  id: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number;
  isFolder: boolean;
  driveId: string | null;
  // The drive this item lives in, for files and folders alike. `driveId` is only for descending into a folder; a batch ingest
  // addresses a FILE by drive + item id. Null from an older ingestion service that does not send it.
  parentDriveId: string | null;
  // Files only -- Graph's pre-signed download URL, needed to ingest this
  // exact item via /kb/ingest-item without its own sharing link.
  downloadUrl: string | null;
}

function mapFolderChildren(
  body: {
    id: string;
    name: string;
    mime_type: string | null;
    size_bytes: number;
    is_folder: boolean;
    drive_id: string | null;
    parent_drive_id?: string | null;
    download_url: string | null;
  }[],
): FolderChild[] {
  return body.map((item) => ({
    id: item.id,
    name: item.name,
    mimeType: item.mime_type,
    sizeBytes: item.size_bytes,
    isFolder: item.is_folder,
    driveId: item.drive_id,
    parentDriveId: item.parent_drive_id ?? null,
    downloadUrl: item.download_url,
  }));
}
