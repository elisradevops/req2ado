import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  GoneException,
  UnprocessableEntityException,
  HttpCode,
  Controller,
  Delete,
  Get,
  Inject,
  HttpException,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Put,
  PayloadTooLargeException,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Optional,
} from '@nestjs/common';
import { readUploadNameAsUtf8 } from '../../common/upload-name';
import { FileInterceptor } from '@nestjs/platform-express';
import { FileRulebookService, RulebookRejected, type RulebookView } from './file-rulebook.service';
import { StudyPreviewService } from './study-preview.service';
import { ReviewDecisionsService, type ReviewDecisionRequest, type ReviewDecisionResult } from './review-decisions.service';
import { parseCustomerCodeRule, withCustomerCode } from './customer-code-rule';
import { Throttle } from '@nestjs/throttler';
import { Body } from '@nestjs/common';
import type { Response } from 'express';
import type { CanonicalDoc } from '@req2ado/shared-ts';
import { decorateStoredDiff, JobsService, JobSummary, type ExistingItem, type JobDetail, type WriteResult } from './jobs.service';
import type { LastWrite } from './write-outcome';
import { IngestionHttpClient, StructureReadingError,
  type StructureProgress, type RewriteComparison, type ScoreExplanation, ENHANCEMENT_PASSES, type EnhancementPass } from './ingestion-http.client';
import { engineFor, type EngineDecision, type StructureStatus } from './structure-engine';

// What an administrator does when SSE cannot keep its reading (ingestion's own message says the same).
const READING_STORAGE_NOT_AUTHORIZED =
  'Keeping a structure reading before Start needs reading storage, which is not authorised on this deployment. Start the job without a reading made in advance (the job reads the structure itself), or an administrator sets STRUCTURE_READING_STORAGE_AUTHORIZED=true.';
import { WorkItemTypeCatalogService, type WorkItemTypeCatalogEntry } from './work-item-type-catalog.service';
import { McpClient } from './mcp.client';
import { resolveExternalParentById, type ExternalParentSummary } from './external-parent';
import { jobFigureFileUploadSchema } from './job-figure-file.dto';
import { etaEstimateQuerySchema } from './eta-estimate.dto';
import { CostEstimator, documentTokensOf, type TokenEstimate } from './token-estimate';
import { jobsListQuerySchema } from './jobs-list.dto';
import { EtaService, type EtaEstimate, type ModelStats } from './eta.service';
import { buildDocumentMap, type DocumentMapSection } from './document-map';
import { parseDocumentOverview, type DocumentOverview } from './document-overview.service';
import { buildPreviewOverview, type LeftOut } from './document-preview';
import { generateSummary, MAX_SUMMARY_INPUT_CHARS, SummaryCache } from './document-summary';
import { fileHashOf, type ResultCacheProbe } from './result-cache';
import { EntrySourceReader, type EntrySourceAnswer } from './source-excerpt';
import type { WritePreview } from './write-plan';
import type { DocumentProfile } from './document-profile';
import { createHash, randomUUID } from 'crypto';
import { OpenWebUiClientFactory } from '../llm/openwebui-client.factory';
import { ModelHealthService } from '../llm/model-health.service';
import { LlmProxyBearerGuard } from '../llm/llm-proxy-bearer.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import type { WarningRecord } from '../writeback/dry-run.service';
import { Public } from '../auth/public.decorator';
import { VALID_REQUIREMENT_TAGS } from '../../config/requirement-type-fields';
import { BusinessImpactChoiceError, chooseBusinessImpactField, type TargetProfile } from './target-profile';
import { suggestAssetTargets } from './asset-suggestions';
import { UNATTACHED_ASSETS_KIND } from './write-gate';

// A DELIBERATE SUBSET of ingestion/app/dispatch.py's own _SUPPORTED_EXTENSIONS
// (which also accepts .gif/.bmp/.webp -- used by the KB ingest path, where a
// wider range of reference material is a reasonable, lower-risk feature
// since KB ingestion never writes back to ADO). Job creation is
// intentionally narrower, restricted to the formats this pipeline is
// actually tested/hardened for end to end: each one builds the TV twin's
// gold tree (ingestion/tests/test_tv_twin_formats.py, test_tv_twin_sheets.py
// and, for .rtf, .pptx and scans, test_tv_twin_wave3.py). See
// allowed-extensions.drift-guard.spec.ts for the mechanical check that this
// subset relationship holds, so it can't silently drift further without a
// test failure. Not a security boundary against malicious file CONTENT
// (that's ingestion's own parsing robustness), only a cheap
// reject-obviously-wrong-format-early gate. Exported for reuse by
// BatchController/BatchService (NEW-05) -- a batch file must be validated
// against the exact same rules as a single-file submit(), not a second
// hand-maintained copy of them. The frontend's JOB_FILE_EXTENSIONS
// (frontend/src/utils/extension.ts) is the same list.
/** DI token of the ResultCacheProbe JobsController asks for GET cached-result (wired in jobs.module.ts). */
export const RESULT_CACHE_PROBE = 'RESULT_CACHE_PROBE';

export const ALLOWED_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.rtf',
  '.docx',
  '.doc',
  '.pdf',
  '.xlsx',
  '.xls',
  '.csv',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.tif',
  '.tiff',
]);

// Customer ID (per-Requirement source reference, e.g. "1.1.2.2") stays a
// free-form identifier -- no format/regex is enforced since the source
// document's own numbering/ID scheme isn't known ahead of time. Only a
// generous length ceiling to catch an obviously-wrong paste.
export const MAX_CUSTOMER_ID_LENGTH = 128;
// One retry request's item cap -- below ingestion's own per-call limit (150), so a
// batch is always a single LLM call.
const MAX_RETRY_ENHANCEMENT_ITEMS = 100;
// A parent's request carries every descendant's text, so far fewer fit in one call (ingestion caps it at 25 too).
const MAX_RETRY_PARENT_SUMMARY_ITEMS = 25;

// Same free-form-identifier reasoning as MAX_CUSTOMER_ID_LENGTH above --
// see WorkItemNode.se_coverage_ref's own docstring (ingestion side) for
// what this field actually is.
export const MAX_SE_COVERAGE_REF_LENGTH = 128;

// "To be discussed" proposed text. Title ceiling matches ADO's own 255-character System.Title limit; the description ceiling is generous
// (a proposed rewrite can carry a table) but bounds what one entry adds to the Job.dryRunDiff JSON.
export const MAX_DISCUSSION_TITLE_LENGTH = 255;
export const MAX_DISCUSSION_DESCRIPTION_LENGTH = 20000;
// A suggested description is a whole rewrite of an item (it can hold a table), so it is allowed more room than a Discussion note.
const MAX_SUGGESTION_DESCRIPTION_LENGTH = 200_000;

// Requirement classification tags, unlike Customer ID, ARE validated against
// a closed vocabulary -- see VALID_REQUIREMENT_TAGS's own doc comment for
// why that list (not one org's live ADO allowedValues) is the right thing
// to validate a PATCH against.

// Multer's own decorator-time limit must be evaluated BEFORE NestJS DI
// resolves anything (decorator arguments run at class-definition time), so
// it can't read the real MAX_UPLOAD_SIZE_MB config value. Set generously
// high here (500MB) so it never becomes the effective ceiling itself — the
// real, configurable enforcement is the `file.size > this.maxUploadSizeBytes`
// check below, which DOES see the DI-resolved value. Without this generous
// gap, raising MAX_UPLOAD_SIZE_MB above this literal would silently have no
// effect, since Multer would already have rejected the upload first.
const MULTER_SAFETY_CEILING_BYTES = 500 * 1024 * 1024;

// Per-figure cap, same reasoning as JobSourceFile's MAX_STORED_SOURCE_BYTES
// (jobs.service.ts) but sized for a single already-compressed line-diagram
// PNG (ingestion resizes to ~1600-2000px long edge + optimize=True before
// ever posting here) rather than a whole source document -- an oversized
// figure just doesn't get attachment capability, it never fails the job
// (see docs on _describe_figure_with_progress's caller).
const MAX_FIGURE_FILE_BYTES = 8 * 1024 * 1024;

export interface ModelDetail extends ModelStats {
  id: string;
  name: string;
  /** Whether the app will describe figures with this model (the flag the pipeline acts on), not a quality claim. */
  describesFigures: boolean;
}

export interface ModelListing {
  models: string[];
  recommended: string | null;
  details: ModelDetail[];
}

// A row selection from the request body: absent means "everything", anything but an array of strings is rejected.
// null is rejected unless allowNull (the read-only preview): on the irreversible confirm, null must never mean "write everything".
const MAX_SELECTED_LOCAL_IDS = 50_000;
function parseSelectedLocalIds(value: unknown, options: { allowNull?: boolean } = {}): string[] | undefined {
  if (value === undefined || (value === null && options.allowNull)) return undefined;
  if (Array.isArray(value) && value.length > MAX_SELECTED_LOCAL_IDS) {
    throw new BadRequestException(`selectedLocalIds must not hold more than ${MAX_SELECTED_LOCAL_IDS} ids`);
  }
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value as string[];
  throw new BadRequestException('selectedLocalIds must be an array of strings');
}

type StructurePreviewAnswer = { readingSessionId: string; expiresAt: number; model: string; contract: Record<string, unknown>; assets?: Record<string, number>; outline?: Record<string, unknown> };

/** The review versions a confirm names (plan S2): both whole, non-negative numbers, or the request is refused. */
export function parseReviewedVersions(body: { diffVersion?: unknown; destinationVersion?: unknown } | undefined): { diffVersion: number; destinationVersion: number } {
  const ok = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!ok(body?.diffVersion) || !ok(body?.destinationVersion)) {
    throw new BadRequestException({ code: 'review_version_required', message: 'Confirm must name the reviewed diffVersion and destinationVersion. Reload the review and approve again.' });
  }
  return { diffVersion: body!.diffVersion as number, destinationVersion: body!.destinationVersion as number };
}

// The most existing items one Compare read may name (POST :id/existing-items/read).
const MAX_EXISTING_ITEMS_READ = 200;

// The decisions POST :id/review-decisions takes (review-decisions.service.ts). The first seven name their items by localIds alone.
const DECISIONS_BY_LOCAL_IDS = ['exclude', 'include', 'reviewed', 'unreviewed', 'approve_skip', 'unapprove_skip', 'undo_create_as_new'] as const;
const REVIEW_DECISIONS: readonly string[] = [...DECISIONS_BY_LOCAL_IDS, 'create_as_new', 'customer_link', 'attach_asset', 'asset_not_needed', 'asset_undo', 'acknowledge', 'split', 'unsplit'];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && id.length > 0);

// A review decision's body checked by hand, as every route here does, and rebuilt from its known fields only (nothing else sent is passed on).
// The counts (expectedCount against what is sent, the 500 limit) are the service's to check.
function parseReviewDecision(body: unknown): ReviewDecisionRequest {
  if (!isRecord(body)) throw new BadRequestException('the request must be a JSON object');
  const { decision, expectedCount } = body;
  if (typeof decision !== 'string' || !REVIEW_DECISIONS.includes(decision)) {
    throw new BadRequestException(`decision must be one of: ${REVIEW_DECISIONS.join(', ')}`);
  }
  if (typeof expectedCount !== 'number' || !Number.isInteger(expectedCount) || expectedCount < 0) {
    throw new BadRequestException('expectedCount must be a whole number');
  }
  const localIds = (): string[] => {
    if (!isIdList(body.localIds)) throw new BadRequestException('localIds must be a non-empty list of item ids');
    return body.localIds;
  };
  const items = (): Record<string, unknown>[] => {
    if (!Array.isArray(body.items) || body.items.length === 0) throw new BadRequestException('items must be a non-empty list');
    return body.items.map((item) => (isRecord(item) ? item : {}));
  };
  switch (decision) {
    case 'create_as_new': {
      const ids = localIds();
      const params = body.params;
      if (!isRecord(params) || typeof params.linkTree !== 'boolean' || typeof params.relateToExisting !== 'boolean') {
        throw new BadRequestException('params.linkTree and params.relateToExisting must be true or false');
      }
      return { decision, expectedCount, localIds: ids, params: { linkTree: params.linkTree, relateToExisting: params.relateToExisting } };
    }
    case 'split': {
      const params = body.params;
      if (!isRecord(params) || !Number.isInteger(params.at) || (params.customerId !== null && typeof params.customerId !== 'string')) {
        throw new BadRequestException('params.at must be a position in the text and params.customerId a Customer ID or null');
      }
      const customerId = (params.customerId as string | null)?.trim() || null;
      if (customerId && customerId.length > 255) throw new BadRequestException('the Customer ID is at most 255 characters');
      return { decision, expectedCount, localIds: localIds(), params: { at: params.at as number, customerId } };
    }
    case 'unsplit':
      return { decision, expectedCount, localIds: localIds() };
    case 'customer_link':
      return {
        decision,
        expectedCount,
        items: items().map(({ localId, code, adoIds }) => {
          if (typeof localId !== 'string' || localId.length === 0) throw new BadRequestException('each item must name its localId');
          if (typeof code !== 'string' || code.trim() === '') throw new BadRequestException('code must be the customer code');
          if (!Array.isArray(adoIds) || adoIds.some((adoId) => !Number.isInteger(adoId) || adoId <= 0)) {
            throw new BadRequestException('adoIds must be a list of work item ids (empty to link none)');
          }
          return { localId, code, adoIds: adoIds as number[] };
        }),
      };
    case 'attach_asset':
      return {
        decision,
        expectedCount,
        items: items().map(({ assetId, targetLocalId }) => {
          if (typeof assetId !== 'string' || assetId.length === 0) throw new BadRequestException('each item must name its assetId');
          if (typeof targetLocalId !== 'string' || targetLocalId.length === 0) {
            throw new BadRequestException('targetLocalId must be an entry id to attach the asset to');
          }
          return { assetId, targetLocalId };
        }),
      };
    case 'asset_not_needed':
    case 'asset_undo':
      if (!isIdList(body.assetIds)) throw new BadRequestException('assetIds must be a non-empty list of figure or table ids');
      return { decision, expectedCount, assetIds: body.assetIds };
    case 'acknowledge': {
      const { kind, raws } = body;
      if (typeof kind !== 'string' || kind.length === 0) throw new BadRequestException('kind must be a non-empty string');
      if (!Array.isArray(raws) || raws.length === 0 || !raws.every((raw) => typeof raw === 'string')) {
        throw new BadRequestException('raws must be a non-empty list of strings');
      }
      return { decision, expectedCount, kind, raws: raws as string[] };
    }
    default:
      return { decision: decision as (typeof DECISIONS_BY_LOCAL_IDS)[number], expectedCount, localIds: localIds() };
  }
}

@Controller('jobs')
export class JobsController {
  private readonly logger = new Logger(JobsController.name);

  constructor(
    private readonly jobsService: JobsService,
    private readonly ingestionClient: IngestionHttpClient,
    private readonly clientFactory: OpenWebUiClientFactory,
    private readonly adoCredentialResolver: AdoCredentialResolver,
    private readonly workItemTypeCatalogService: WorkItemTypeCatalogService,
    private readonly etaService: EtaService,
    @Inject('MAX_UPLOAD_SIZE_BYTES') private readonly maxUploadSizeBytes: number,
    @Optional() private readonly modelHealth?: ModelHealthService,
    // The output budget of the AI summary call (config DOCUMENT_OVERVIEW_MAX_TOKENS); a reasoning model can spend a small one thinking.
    @Optional() @Inject('SUMMARY_MAX_TOKENS') private readonly summaryMaxTokens: number = 4000,
    // Whether a SURVEY job of an uploaded file would be served from the result cache (GET cached-result); absent, the answer is always no.
    @Optional() @Inject(RESULT_CACHE_PROBE) private readonly resultCacheProbe?: ResultCacheProbe,
    // The OCR language packs the pipeline parsed with (config OCR_LANGUAGES): a scanned PDF must be read back the same way, or
    // its text, and so its offsets, would differ. Absent: ingestion's own default, as for the pipeline.
    @Optional() @Inject('OCR_LANGUAGES') private readonly ocrLanguages?: string,
    // The pre-flight token and cost forecast (GET estimate); absent, the estimate carries none.
    @Optional() @Inject('COST_ESTIMATOR') private readonly costEstimator?: CostEstimator,
    // What the pre-study learned about a file's conventions, stored per user and file (POST preview/rules); absent, jobs are never given a rulebook.
    @Optional() private readonly fileRulebooks?: FileRulebookService,
    // The wizard's Study step (POST preview/study); absent, the wizard has none.
    @Optional() private readonly studyPreview?: StudyPreviewService,
    // Optional so tests constructing JobsController directly continue working; used for parent validation/lookup on submit and read-back.
    @Optional() private readonly mcpClient?: McpClient,
    // The Review wizard's decisions over many items (POST :id/review-decisions); optional so tests constructing JobsController directly keep working.
    @Optional() private readonly reviewDecisions?: ReviewDecisionsService,
  ) {}

  // The AI summaries already written in this process (P6): a re-upload of the same file gets its summary at once.
  private readonly summaryCache = new SummaryCache();

  // The evidence strip's source wording: the kept original re-read through ingestion, answers remembered briefly (source-excerpt.ts).
  private readonly entrySourceReader = new EntrySourceReader(
    (jobId) => this.jobsService.getSourceFileBytes(jobId),
    (bytes, filename, request, signal) =>
      this.ingestionClient.sourceExcerpt(bytes, filename, { ...request, ...(this.ocrLanguages ? { languages: this.ocrLanguages } : {}) }, signal),
  );

  @Get()
  async list(@CurrentUser() user: SessionUser, @Query() rawQuery: unknown): Promise<JobSummary[]> {
    const parseResult = jobsListQuerySchema.safeParse(rawQuery);
    if (!parseResult.success) {
      throw new BadRequestException('Invalid query: skip must be a non-negative integer; take must be an integer between 1 and 200');
    }
    return this.jobsService.list(user.userId, parseResult.data);
  }

  // Shared by every per-job route below: fetches the job and throws 404
  // (not 403) unless it belongs to the caller -- a job id must not be
  // enumerable by trying it and reading the status code (404 for "doesn't
  // exist" and "exists but isn't yours" look identical to the caller).
  private async ownedJob(id: string, user: SessionUser): Promise<NonNullable<Awaited<ReturnType<JobsService['getById']>>>> {
    const job = await this.jobsService.getById(id);
    if (!job || job.userId !== user.userId) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return job;
  }

  // Frontend-reachable model list for SURVEY mode's per-job model picker.
  // Deliberately separate from /llm/models (LlmController), which is
  // guarded by LlmProxyBearerGuard for service-to-service use only and
  // isn't reachable from a browser session.
  // Filtered through listSelectableModels() (base models only, see B2's own
  // doc comment on that method) but kept on the pre-existing {models:
  // string[]} wire shape -- this picker only ever needed model ids, and
  // changing the shape would require an unrelated frontend rewrite outside
  // this fix's scope.
  // A model hidden by LLM_MODEL_HIDE_PATTERNS (unusable entries, persona agents, retired aliases) is also refused
  // here, so an API caller or an old job that names one fails fast and clearly instead of breaking mid-run.
  // The user's own connection chat model, or undefined when it cannot be resolved now (no connection, or it vanished): the job then
  // resolves it when it starts, as before. Never another user's or a deployment-wide model.
  private async connectionModelOf(userId: string): Promise<string | undefined> {
    try {
      return (await this.clientFactory.getClientFor(userId)).chatModel || undefined;
    } catch {
      return undefined;
    }
  }

  private async assertModelAllowed(model: string | null | undefined): Promise<void> {
    if (!model) return;
    if (this.clientFactory.isModelHidden(model) || (await this.modelHealth?.isFailed(model))) {
      throw new BadRequestException(
        `Model "${model}" is not available for requirement extraction. Choose another model.`,
      );
    }
  }

  // A structure reading is made, and later taken by a job, only with a model this user is offered right now: the same list the picker
  // shows (the user's own connection, hidden patterns and model health). Checked at the preview and again at the claim, so access revoked
  // in between refuses the submit. Fail closed: when the list cannot be read, no reading is made or taken.
  private async assertReadingModelOffered(userId: string, model: string): Promise<void> {
    await this.assertModelAllowed(model);
    let offered: string[];
    try {
      const models = await (await this.clientFactory.getClientFor(userId)).listSelectableModels();
      offered = ((await this.modelHealth?.filterVisible(userId, models)) ?? models).map((m) => m.id);
    } catch {
      throw new ServiceUnavailableException({ code: 'model_access_unchecked', message: 'Your model access could not be checked. Try again.' });
    }
    if (!offered.includes(model)) {
      throw new ForbiddenException({ code: 'model_not_offered', message: `Model "${model}" is not available to you. Choose another model and read the file again.` });
    }
  }

  // Additive to the original {models: string[]}: `recommended` is the admin-configured default when this user is
  // offered it (no quality claim, it is the model "Default" already means), and `details` carries what the app can
  // state per model -- whether figures will be described (the same flag the pipeline acts on) and this
  // deployment's own observed speed and finish rate. Any failure in the extras leaves the plain list intact.
  // Plan S7 (D5): the one configured upload limit (MAX_UPLOAD_SIZE_MB), for the page to state and check before sending a file. The same
  // value refuses a larger upload here and bounds the kept source file. Declared before @Get(':id').
  @Get('config')
  getUploadConfig(): { maxUploadBytes: number } {
    return { maxUploadBytes: this.maxUploadSizeBytes };
  }

  @Get('models')
  async listModels(@CurrentUser() user: SessionUser): Promise<ModelListing> {
    const client = await this.clientFactory.getClientFor(user.userId);
    const models = await client.listSelectableModels();
    const visible = (await this.modelHealth?.filterVisible(user.userId, models)) ?? models;
    const ids = visible.map((m) => m.id);
    let stats = new Map<string, ModelStats>();
    try {
      stats = await this.etaService.modelStats(ids);
    } catch (err) {
      this.logger.warn(`model statistics unavailable: ${err instanceof Error ? err.name : 'error'}`);
    }
    let defaultModel: string | undefined;
    try {
      defaultModel = this.etaService.getDefaultModel();
    } catch {
      defaultModel = undefined;
    }
    return {
      models: ids,
      recommended: defaultModel && ids.includes(defaultModel) ? defaultModel : null,
      details: visible.map((m) => ({
        id: m.id,
        name: m.name,
        describesFigures: m.vision,
        ...(stats.get(m.id) ?? { runs: 0, speedVsTypical: null, finishedShare: null }),
      })),
    };
  }

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MULTER_SAFETY_CEILING_BYTES },
      fileFilter: readUploadNameAsUtf8,
    }),
  )
  async submit(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('areaPath') areaPath: string | undefined,
    @Body('adoProject') adoProject: string | undefined,
    @Body('mode') mode: string | undefined,
    @Body('state') state: string | undefined,
    @Body('iterationPath') iterationPath: string | undefined,
    @Body('model') model: string | undefined,
    @Body('documentOverview') documentOverviewRaw: string | undefined,
    // How wide the duplicate check looks: the area path and the ones under it (the default), or the whole project.
    @Body('dedupScope') dedupScope?: string,
    // The rulebook the wizard stored for this very file (POST preview/rules): the job is built from exactly it. Refused when it is not this user's or this file's.
    @Body('rulebookId') rulebookId?: string,
    // SSE: the reading session the wizard's structure preview made. The job takes exactly that reading, or none.
    @Body('readingSessionId') readingSessionId?: string,
    // Optional confirmed external ADO parent work item id (e.g. an existing subsystem Epic).
    @Body('parentWorkItemId') parentWorkItemIdRaw?: string,
    // Durable Start (plan S1): made by the setup screen when the file was chosen. The same key again returns the same job.
    @Body('intakeKey') intakeKey?: string,
    // SURVEY: the field the business impact goes to (target-profile.ts), when the project's Requirement type offers more than one.
    @Body('businessImpactField') businessImpactField?: string,
    // The customer-code rule the wizard chose (preview/customer-code gave it): the column the code is read from and its shape, or switched off.
    @Body('customerCode') customerCodeRaw?: string,
    // Facts the file does not state (customer, platform, phase), in the person's words. Used by With AI review only.
    @Body('fileNotes') fileNotesRaw?: string,
  ): Promise<{ jobId: string }> {
    if (intakeKey !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(intakeKey)) {
      throw new BadRequestException('intakeKey must be 8 to 64 letters, digits or hyphens');
    }
    // A Start sent again (a lost response, a double click) is answered with the job it already made, before anything else runs.
    if (intakeKey) {
      const existing = await this.jobsService.findByIntakeKey(user.userId, intakeKey);
      if (existing) return { jobId: existing };
    }
    await this.assertModelAllowed(model);
    if (!file) {
      throw new BadRequestException('file is required');
    }
    if (file.size > this.maxUploadSizeBytes) {
      throw new PayloadTooLargeException(
        `file exceeds the ${Math.round(this.maxUploadSizeBytes / 1024 / 1024)}MB upload limit`,
      );
    }
    const ext = file.originalname.slice(file.originalname.lastIndexOf('.')).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestException(`unsupported file type: ${ext}`);
    }
    if (!areaPath) {
      throw new BadRequestException('areaPath is required');
    }
    // adoProject is optional at the wire level (a non-ADO-session mock
    // context can submit with neither set), but when BOTH are present they
    // must agree -- an area path's first segment is always its project
    // (confirmed convention in this deployment), so a mismatch means the
    // client sent something inconsistent rather than a value we should
    // silently prefer one side of.
    if (adoProject && adoProject !== areaPath.split('\\')[0]) {
      throw new BadRequestException(
        `adoProject ('${adoProject}') does not match areaPath's project segment ('${areaPath.split('\\')[0]}')`,
      );
    }
    if (mode !== undefined && mode !== 'baseline' && mode !== 'survey') {
      throw new BadRequestException(`mode must be 'baseline' or 'survey', got: ${mode}`);
    }
    if (dedupScope !== undefined && dedupScope !== 'area_path' && dedupScope !== 'project') {
      throw new BadRequestException(`dedupScope must be 'area_path' or 'project', got: ${dedupScope}`);
    }
    const fileNotes = typeof fileNotesRaw === 'string' ? fileNotesRaw.trim() : '';
    if (fileNotes.length > 1000) throw new BadRequestException('fileNotes must be at most 1000 characters');
    let parentWorkItemId: number | null = null;
    if (parentWorkItemIdRaw !== undefined && parentWorkItemIdRaw.trim() !== '') {
      if (!/^\d+$/.test(parentWorkItemIdRaw.trim())) {
        throw new BadRequestException('parentWorkItemId must be a positive integer');
      }
      const parsedParentId = Number(parentWorkItemIdRaw.trim());
      if (!Number.isSafeInteger(parsedParentId) || parsedParentId <= 0) {
        throw new BadRequestException('parentWorkItemId must be a positive integer');
      }
      parentWorkItemId = parsedParentId;
      if (this.mcpClient) {
        const targetProject = adoProject ?? areaPath.split('\\')[0];
        const credential = await this.adoCredentialResolver.resolve(user.userId);
        const parentCheck = await resolveExternalParentById(
          this.mcpClient,
          parentWorkItemId,
          targetProject,
          areaPath,
          credential,
          'Epic',
        );
        if (!parentCheck.item || !parentCheck.item.eligible) {
          throw new BadRequestException(
            parentCheck.error ??
              parentCheck.item?.ineligibleReason ??
              `Parent work item #${parentWorkItemId} could not be verified.`,
          );
        }
      }
    }
    // The structure engine for this job (structure-engine.ts). SSE never falls back to the legacy engine. Only a reading kept before
    // Start (a reading session) needs authorised reading storage (owner, 2026-12-14: that authorisation covers stored readings only);
    // a job without one reads the structure itself and keeps nothing. A reading is never taken into a legacy job.
    const engine = await this.structureEngineFor(areaPath);
    if (engine.engine === 'sse' && readingSessionId && !engine.storageAuthorized) {
      throw new ConflictException({ code: 'reading_storage_not_authorized', message: READING_STORAGE_NOT_AUTHORIZED });
    }
    // Plan S3: without a reading made in New job, the job reads the structure itself after Start (no reading session is needed).
    if (engine.engine === 'legacy' && readingSessionId) {
      throw new ConflictException(
        engine.reason === 'outside_scope'
          ? { code: 'outside_activation_scope', message: 'This area path is outside the Semantic Structure Engine (SSE) activation scope: the job is built by the legacy engine, without the reading.' }
          : { code: 'structure_engine_disabled', message: 'The legacy engine is selected (emergency rollback): the reading cannot be used.' },
      );
    }
    const targetProfile = await this.targetProfileFor(mode, adoProject ?? areaPath.split('\\')[0], user.userId, businessImpactField);
    const sourceHash = createHash('sha256').update(file.buffer).digest('hex');
    // Parsed defensively: a malformed overview is no overview, and never fails job creation.
    const documentOverview = parseDocumentOverview(documentOverviewRaw);
    let storedRulebook: { rulebook: Record<string, unknown>; hash: string | null } | undefined;
    // The file pre-study's rulebook drives the legacy builders only: an SSE job never takes it.
    if (rulebookId && engine.engine === 'legacy') {
      const row = await this.fileRulebooks?.getFor(user.userId, rulebookId, sourceHash);
      if (!row) throw new BadRequestException('rulebookId does not name a rulebook stored for this file');
      storedRulebook = { rulebook: row.rulebook as Record<string, unknown>, hash: row.hash };
    }
    // The customer-code choice rides on the job's rulebook for every engine: put on the stored one (legacy), else alone, and the job studies the file.
    let customerCode: ReturnType<typeof parseCustomerCodeRule>;
    try {
      customerCode = parseCustomerCodeRule(customerCodeRaw);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'The customer code rule is not valid');
    }
    if (customerCode) storedRulebook = withCustomerCode(storedRulebook?.rulebook ?? null, storedRulebook?.hash ?? null, customerCode);
    // The job's model is decided here, once, in both modes: the reviewer's choice, or else the user's own connection model as it is now.
    // A later change of the Settings model then never changes a job already submitted (the reading and the job run on the same model).
    const effectiveModel = model || (await this.connectionModelOf(user.userId));
    // SSE: claim the previewed reading for this job's id before the job exists, create the job with it, then delete the temporary
    // copy. A failed creation releases the claim (the reviewer can submit again); a repeated submit of the same reading is refused.
    const jobId = readingSessionId ? randomUUID() : undefined;
    let structureReading: Record<string, unknown> | undefined;
    if (readingSessionId) {
      if (!effectiveModel) throw new BadRequestException('A structure reading needs a model; choose one and read the file again.');
      await this.assertReadingModelOffered(user.userId, effectiveModel);
      structureReading = await this.claimReading(readingSessionId, user.userId, sourceHash, effectiveModel, jobId!);
    }
    let submitted: { jobId: string };
    try {
      submitted = await this.jobsService.submit({
        ...(jobId ? { jobId, structureReading } : {}),
      areaPath,
      adoProject: adoProject ?? null,
      parentWorkItemId,
      // The submitting user's stable ADO identity (see Job.userId's own doc
      // comment) -- the Knowledge Base scope key, kept separate from
      // areaPath (ADO write-back destination only). Now the session's own
      // identity (AuthGuard), never client-supplied -- a caller could
      // previously submit a job under any userId string it liked.
      userId: user.userId,
      mode: (mode as 'baseline' | 'survey' | undefined) ?? 'baseline',
      fileBuffer: file.buffer,
      filename: file.originalname,
      sourceHash,
      state,
      iterationPath: iterationPath ?? null,
      model: effectiveModel,
      documentOverview,
      ...(dedupScope ? { dedupScope } : {}),
      ...(fileNotes && mode === 'survey' ? { fileNotes } : {}),
      ...(storedRulebook ? { fileRulebook: storedRulebook.rulebook, fileRulebookHash: storedRulebook.hash } : {}),
      ...(intakeKey ? { intakeKey } : {}),
      readsStructure: engine.engine === 'sse',
      ...(targetProfile ? { targetProfile } : {}),
      });
    } catch (err) {
      if (readingSessionId) await this.ingestionClient.releaseReading(readingSessionId, user.userId, jobId!).catch(() => undefined);
      throw err;
    }
    if (readingSessionId) {
      // The job owns the reading now. A failure here leaves only the temporary copy, which expires; its claim keeps any other job off it.
      await this.ingestionClient.completeReading(readingSessionId, user.userId, jobId!).catch((err: Error) =>
        this.logger.warn(`structure reading not deleted after transfer; it expires on its own: ${err.name}`),
      );
    }
    return submitted;
  }

  // What the target project offers, with the reviewer's business-impact field, taken before any work on the document (owner decision
  // 2026-12-15). SURVEY only (BASELINE drafts nothing). A choice that does not fit the project is refused. When the project cannot be read
  // (no ADO session, ADO down) the job still starts, without a profile: it then drafts no business impact, and Write resolves its other
  // fields as before.
  private async targetProfileFor(
    mode: string | undefined,
    project: string,
    userId: string,
    businessImpactField: string | undefined,
  ): Promise<TargetProfile | null> {
    if (mode !== 'survey' || !project || !this.mcpClient) return null;
    let profile: TargetProfile;
    try {
      const credential = await this.adoCredentialResolver.resolve(userId);
      profile = await this.workItemTypeCatalogService.resolveTargetProfile(project, credential);
    } catch (err) {
      this.logger.warn(`target profile not read for project; the job drafts no business impact: ${(err as Error).name}`);
      return null;
    }
    try {
      const chosen = chooseBusinessImpactField(profile, businessImpactField);
      return { ...profile, businessImpact: { ...profile.businessImpact, chosen } };
    } catch (err) {
      if (err instanceof BusinessImpactChoiceError) throw new BadRequestException({ code: 'business_impact_field', message: err.message });
      throw err;
    }
  }

  // Fail closed: when ingestion cannot say which engine applies, no job is created (it could not be built either way).
  private async structureEngineFor(areaPath: string): Promise<EngineDecision> {
    let status: StructureStatus;
    try {
      status = await this.ingestionClient.structureStatus();
    } catch {
      throw new ServiceUnavailableException({ code: 'structure_status_unavailable', message: 'The structure engine could not be checked. Try again.' });
    }
    return engineFor(status, areaPath);
  }

  // The wizard's engine line for the chosen area path: what the server will do at submit (structure-engine.ts), before it is submitted.
  @Get('structure/status')
  async structureEngineStatus(@Query('areaPath') areaPath: string | undefined): Promise<EngineDecision> {
    return this.structureEngineFor(areaPath ?? '');
  }

  private async claimReading(sessionId: string, userId: string, fileSha256: string, model: string, jobId: string): Promise<Record<string, unknown>> {
    try {
      return await this.ingestionClient.claimReading(sessionId, userId, fileSha256, model, jobId);
    } catch (err) {
      if (err instanceof StructureReadingError) {
        if (err.code === 'expired') throw new GoneException({ code: 'reading_expired', message: 'The structure reading has expired. Read the file again.' });
        if (err.code === 'mismatch') {
          throw new ConflictException({ code: 'reading_mismatch', field: err.field, message: 'The structure was read for another file or model. Read the file again.' });
        }
        if (err.code === 'claimed') throw new ConflictException({ code: 'reading_claimed', jobId: err.jobId, message: 'This reading was already submitted.' });
        if (err.code === 'disabled') throw new ConflictException({ code: 'structure_engine_disabled', message: 'The structure engine is not enabled.' });
        if (err.code === 'storage_not_authorized') throw new ConflictException({ code: 'reading_storage_not_authorized', message: READING_STORAGE_NOT_AUTHORIZED });
      }
      throw err;
    }
  }

  // SSE: the structure preview. The model is resolved and authorised first (the same rule as submit), the file is parsed, and
  // ingestion reads its structure once and keeps the reading for this user for a short time.
  @Post('preview/structure')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async previewStructure(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('model') model: string | undefined,
  ): Promise<StructurePreviewAnswer> {
    const prepared = await this.prepareStructureReading(file, user, model);
    return this.readStructureForPreview(prepared, user.userId);
  }

  // The same reading, streamed for the wizard: `{"type":"progress","done":n,"total":m}` lines as each part of the file is read, then one
  // `{"type":"result", ...}` line with previewStructure's answer, or one `{"type":"error","status":n,"code":...,"message":...}` line.
  // A long file takes several model calls of minutes each; the page says how far it is instead of a spinner. The browser leaving
  // stops the reading (and its model call) on ingestion's side. Problems found before reading (no file, no model) are plain HTTP errors.
  @Post('preview/structure/stream')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async previewStructureStream(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('model') model: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort(); // the browser left: stop the reading (and its model calls) too
    });
    const prepared = await this.prepareStructureReading(file, user, model, abort.signal);
    res.status(200).set('Content-Type', 'application/x-ndjson');
    res.flushHeaders();
    const write = (line: Record<string, unknown>): void => {
      if (!res.writableEnded) res.write(`${JSON.stringify(line)}\n`);
    };
    try {
      const answer = await this.readStructureForPreview(prepared, user.userId, {
        onProgress: (progress) => write({ type: 'progress', ...progress }),
        signal: abort.signal,
      });
      write({ type: 'result', ...answer });
    } catch (error) {
      if (abort.signal.aborted) return; // the browser is gone: nothing to tell it
      if (error instanceof HttpException) {
        const body = error.getResponse();
        write({ type: 'error', status: error.getStatus(), ...(typeof body === 'object' ? body : { message: body }) });
      } else {
        this.logger.error(`structure reading failed: ${error instanceof Error ? error.message : String(error)}`);
        write({ type: 'error', status: 502, message: `The reading stopped: ${error instanceof Error ? error.message : 'no answer from the reading service'}.` });
      }
    }
    res.end();
  }

  private async prepareStructureReading(
    file: Express.Multer.File | undefined,
    user: SessionUser,
    model: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ doc: CanonicalDoc; fileSha256: string; model: string }> {
    const upload = this.checkedUpload(file);
    const effectiveModel = model || (await this.connectionModelOf(user.userId));
    if (!effectiveModel) throw new BadRequestException('Choose a model to read the structure with.');
    await this.assertReadingModelOffered(user.userId, effectiveModel);
    const doc = await this.ingestionClient.ingest(upload.buffer, upload.originalname, true, 'baseline', undefined, undefined, undefined, user.userId, undefined, undefined, signal);
    return { doc, fileSha256: createHash('sha256').update(upload.buffer).digest('hex'), model: effectiveModel };
  }

  private async readStructureForPreview(
    prepared: { doc: CanonicalDoc; fileSha256: string; model: string },
    userId: string,
    options: { onProgress?: (progress: StructureProgress) => void; signal?: AbortSignal } = {},
  ): Promise<StructurePreviewAnswer> {
    try {
      const reading = await this.ingestionClient.readStructure(prepared.doc, prepared.fileSha256, prepared.model, userId, options);
      return {
        readingSessionId: reading.sessionId,
        expiresAt: reading.expiresAt,
        model: reading.model,
        contract: reading.contract,
        ...(reading.assets ? { assets: reading.assets } : {}),
        ...(reading.outline ? { outline: reading.outline } : {}),
      };
    } catch (err) {
      if (err instanceof StructureReadingError && err.code === 'disabled') {
        throw new ConflictException({ code: 'structure_engine_disabled', message: 'The structure engine is not enabled.' });
      }
      if (err instanceof StructureReadingError && err.code === 'storage_not_authorized') {
        throw new ConflictException({ code: 'reading_storage_not_authorized', message: READING_STORAGE_NOT_AUTHORIZED });
      }
      if (err instanceof StructureReadingError && err.code === 'part_too_slow') {
        throw new UnprocessableEntityException({
          code: 'structure_part_too_slow',
          message: 'One part of the file takes this model longer than a model call may run, even read in small pieces. Nothing was kept. Choose a faster model, then Read again.',
        });
      }
      if (err instanceof StructureReadingError && err.code === 'overlap_unresolved') {
        const where = err.part ? `part ${err.part} of the file` : 'part of the file';
        throw new UnprocessableEntityException({
          code: 'structure_overlap_unresolved',
          message: `The model placed the same text twice in ${where}, even when asked again. Nothing was kept. Read again, or choose another model.`,
        });
      }
      if (err instanceof StructureReadingError && err.code === 'read_failed') {
        throw new UnprocessableEntityException({
          code: 'structure_read_failed',
          message: "The model's answer for part of the file could not be used, even when asked again. Nothing was kept. Read again, or choose another model.",
        });
      }
      throw err;
    }
  }

  // The reviewer left the wizard: the temporary reading is deleted now instead of expiring.
  @Post('preview/structure/cancel')
  async cancelStructure(@CurrentUser() user: SessionUser, @Body('readingSessionId') readingSessionId: string | undefined): Promise<{ cancelled: true }> {
    if (typeof readingSessionId !== 'string' || !readingSessionId) throw new BadRequestException('readingSessionId is required');
    await this.ingestionClient.cancelReading(readingSessionId, user.userId);
    return { cancelled: true };
  }

  @Post('preview')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MULTER_SAFETY_CEILING_BYTES },
      fileFilter: readUploadNameAsUtf8,
    }),
  )
  async preview(
    @UploadedFile() file: Express.Multer.File | undefined,
    // Optional -- DESIGN.md §11.2.3.d: NewJobWizard.tsx defaults `mode` to
    // 'baseline' before the user has chosen anything, so preview must be
    // told which mode's estimate to return rather than assuming one.
    // Unset mode/model fall back to the same defaults estimate()/EtaService
    // itself already applies (survey mode default handled by the caller;
    // an unset model resolves to the configured default inside EtaService).
    @Body('mode') mode: string | undefined,
    @Body('model') model: string | undefined,
  ): Promise<{
    blockCount: number;
    sectionCount: number;
    figureCount: number;
    depth: number;
    fileType: string;
    estimate: EtaEstimate;
    // DESIGN.md §11.1 -- the wizard step-1 document map ("what did it
    // read") and the "Worth knowing before you run it" card both need real,
    // derivable-from-the-parse data beyond the 4 aggregate stat tiles.
    tableCount: number;
    rowCount: number;
    columnCount: number;
    openTbdCount: number;
    documentMap: DocumentMapSection[];
    // The step-3 overview and the document profile, from the parsed document alone.
    overview: DocumentOverview & { profile: DocumentProfile };
    // What the baseline build left out as front matter (cover, notices, revision history, contents, ...), or null when nothing was, or the baseline
    // tree could not be had in time.
    leftOut: LeftOut | null;
    // The result-cache file hash (content only, not the name): the wizard asks GET cached-result with it once mode and model are chosen.
    fileHash: string;
    // The document's size in tokens (script-aware), for the pre-flight cost forecast the wizard asks GET estimate for.
    documentTokens: number;
  }> {
    await this.assertModelAllowed(model);
    if (!file) {
      throw new BadRequestException('file is required');
    }
    if (file.size > this.maxUploadSizeBytes) {
      throw new PayloadTooLargeException(
        `file exceeds the ${Math.round(this.maxUploadSizeBytes / 1024 / 1024)}MB upload limit`,
      );
    }
    const ext = file.originalname.slice(file.originalname.lastIndexOf('.')).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestException(`unsupported file type: ${ext}`);
    }
    if (mode !== undefined && mode !== 'baseline' && mode !== 'survey') {
      throw new BadRequestException(`mode must be 'baseline' or 'survey', got: ${mode}`);
    }
    // CanonicalDoc (ingestion/app/canonical/model.py) has no top-level
    // `sections` field — only `document`, `blocks`, `tables`, `figures`.
    // Each Block carries a `kind` (BlockKind str-enum) and, for headings,
    // a `heading_level` (1-based). Section count is derived as the number
    // of blocks whose kind is "heading"; figureCount/depth are cheap to
    // surface too -- both already present on this same /ingest response,
    // no separate call needed. depth is the document's own numbering
    // depth (max heading_level), NOT the eventual work-item tree depth --
    // that only exists after /level's (expensive, LLM-driven for SURVEY)
    // hierarchy inference, which preview deliberately never calls.
    const doc = await this.ingestionClient.ingest(file.buffer, file.originalname, true);
    // What the wizard shows is read off the document's content: the front matter the baseline build leaves out (cover, revision history, contents,
    // ...) is listed once as `leftOut`, never counted or numbered as content (its tables are not "detected tables", its headings not sections).
    const { overview, leftOut, content } = await buildPreviewOverview(doc, (...args) => this.ingestionClient.level(...args), this.logger);
    const headingLevels = content.blocks
      .filter((b) => b.kind === 'heading' && typeof b.heading_level === 'number')
      .map((b) => b.heading_level as number);
    const fileType = ext.slice(1).toLowerCase();
    const blockCount = content.blocks.length;
    const figureCount = content.figures.length;
    const tableCount = content.tables.length;
    const rowCount = content.tables.reduce((n, t) => n + Math.max(0, t.cells.length - 1), 0);
    const columnCount = content.tables.reduce(
      (max, t) => t.cells.reduce((rm, row) => Math.max(rm, row.length), max),
      0,
    );
    const cellCount = content.tables.reduce((n, t) => n + t.cells.reduce((rn, row) => rn + row.length, 0), 0);
    // The estimate is of the work the job does, which leaves the front matter out too.
    const estimate = await this.etaService.estimate({
      mode: (mode as 'baseline' | 'survey' | undefined) ?? 'baseline',
      blockCount,
      figureCount,
      model,
      tableCount,
      cellCount,
    });
    const documentMap = buildDocumentMap(content.blocks);
    const sectionCount = content.blocks.filter((b) => b.kind === 'heading').length;
    const depth = headingLevels.reduce((most, level) => Math.max(most, level), 0); // reduce, not spread: a huge document has too many headings to spread
    return {
      blockCount,
      sectionCount,
      figureCount,
      depth,
      fileType,
      estimate,
      tableCount,
      rowCount,
      columnCount,
      // A bare "TBD"/open placeholder left in the source text -- a real,
      // pre-existing content gap worth flagging before the reviewer commits
      // to a mode, not something SURVEY/BASELINE processing introduces.
      openTbdCount: content.blocks.filter((b) => b.kind === 'open_tbd').length,
      documentMap,
      // What the wizard's "does this look right?" step shows: made from the parsed text and structure alone, at once, with no model.
      overview,
      leftOut: leftOut ?? null,
      fileHash: fileHashOf(file.buffer),
      documentTokens: documentTokensOf(content),
    };
  }

  // The optional AI summary of the document shown beside the overview (SURVEY wizard, step 3): written by one bounded model call from the small
  // deterministic input the preview returned, checked against it, and answered as null on any failure. The wizard never waits on it.
  // A model call on the user's own connection with text the caller chose, so it is limited well below the global 200 per minute: the wizard
  // asks once per document (and once more if the model is changed).
  // How the file states its structure, read by the model (the file is attached to its calls) and checked against every row or heading. A rulebook
  // stored earlier for this user and file is returned without asking again (`relearn=true` asks again). Nothing is stored for a study that learned nothing.
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('preview/rules')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async previewRules(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('model') model: string | undefined,
    @Body('relearn') relearn: string | undefined,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<RulebookView> {
    const upload = this.checkedUpload(file);
    await this.assertModelAllowed(model);
    if (!this.fileRulebooks) throw new BadRequestException('the pre-study is not available');
    const abort = new AbortController();
    res?.on('close', () => {
      if (!res.writableEnded) abort.abort(); // the browser left: stop the study (and its model calls) too
    });
    return this.fileRulebooks.learn({
      userId: user.userId,
      file: upload.buffer,
      filename: upload.originalname,
      ...(model ? { model } : {}),
      relearn: relearn === 'true',
      signal: abort.signal,
    });
  }

  // The customer-code pass of the study (no model): which column names the customer's requirement and what its codes look like, for any file and
  // either engine. Read by code, so it is quick and needs no model connection.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('preview/customer-code')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async previewCustomerCode(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<{ rule: Record<string, unknown> | null; details: Record<string, unknown> }> {
    const upload = this.checkedUpload(file);
    if (!this.fileRulebooks) throw new BadRequestException('the customer code study is not available');
    const abort = new AbortController();
    res?.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    return this.fileRulebooks.customerCode({ file: upload.buffer, filename: upload.originalname, signal: abort.signal });
  }

  // The wizard's "Reading and analyzing the document" step: the Study the job will read, streamed as it reads (heartbeat lines with
  // windowsDone/windowsTotal, then one result line with the Study). The job reuses it from ingestion's cache. A job that would not read one
  // (STUDY_PHASE off, or a BASELINE job of a user with no model connection) answers one `{"type":"skipped"}` line. The browser leaving
  // stops the reading.
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('preview/study')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async previewStudy(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('mode') mode: string | undefined,
    @Body('model') model: string | undefined,
    @Body('rulebookId') rulebookId: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const upload = this.checkedUpload(file);
    if (mode !== 'baseline' && mode !== 'survey') throw new BadRequestException(`mode must be 'baseline' or 'survey', got: ${mode}`);
    await this.assertModelAllowed(model);
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort(); // the browser left: stop the reading (and its model calls) too
    });
    const stream = this.studyPreview
      ? await this.studyPreview.open(
          {
            userId: user.userId,
            file: upload.buffer,
            filename: upload.originalname,
            mode,
            ...(model ? { model } : {}),
            ...(rulebookId ? { rulebookId } : {}),
            signal: abort.signal,
          },
          createHash('sha256').update(upload.buffer).digest('hex'),
        )
      : null;
    res.status(200).set('Content-Type', 'application/x-ndjson');
    if (!stream) {
      res.end('{"type":"skipped"}\n');
      return;
    }
    try {
      for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
    } catch (error) {
      if (abort.signal.aborted) return; // the browser is gone: nothing to tell it
      res.write(`${JSON.stringify({ type: 'error', status: 502, detail: error instanceof Error ? error.message : 'the study stopped' })}\n`);
    }
    res.end();
  }

  // A user's edit of the rulebook: checked against the file with the same checks as a model's answer. A rulebook that does not fit answers 400 with the
  // reason; one that fits is stored as the user's and wins over a learned one for this file.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('preview/rules/edit')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MULTER_SAFETY_CEILING_BYTES }, fileFilter: readUploadNameAsUtf8 }))
  async editRules(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: SessionUser,
    @Body('model') model: string | undefined,
    @Body('rulebook') rulebookRaw: string | undefined,
  ): Promise<RulebookView> {
    const upload = this.checkedUpload(file);
    if (!this.fileRulebooks) throw new BadRequestException('the pre-study is not available');
    let rulebook: unknown;
    try {
      rulebook = JSON.parse(rulebookRaw ?? '');
    } catch {
      throw new BadRequestException('rulebook must be JSON');
    }
    if (typeof rulebook !== 'object' || rulebook === null || Array.isArray(rulebook)) throw new BadRequestException('rulebook must be a JSON object');
    try {
      return await this.fileRulebooks.edit({
        userId: user.userId,
        file: upload.buffer,
        filename: upload.originalname,
        ...(model ? { model } : {}),
        rulebook: rulebook as Record<string, unknown>,
      });
    } catch (err) {
      if (err instanceof RulebookRejected) throw new BadRequestException(err.message);
      throw err;
    }
  }

  // The same checks every upload route makes: present, within the size limit, a supported type.
  private checkedUpload(file: Express.Multer.File | undefined): Express.Multer.File {
    if (!file) throw new BadRequestException('file is required');
    if (file.size > this.maxUploadSizeBytes) {
      throw new PayloadTooLargeException(`file exceeds the ${Math.round(this.maxUploadSizeBytes / 1024 / 1024)}MB upload limit`);
    }
    const ext = file.originalname.slice(file.originalname.lastIndexOf('.')).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) throw new BadRequestException(`unsupported file type: ${ext}`);
    return file;
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('preview/summary')
  async previewSummary(
    @CurrentUser() user: SessionUser,
    // fresh: "Write it again" -- asks the model even when a summary is kept, and keeps the new one.
    @Body() body: { summaryInput?: unknown; model?: unknown; fresh?: unknown },
    @Res({ passthrough: true }) res?: Response,
  ): Promise<{ summary: string | null }> {
    const input = body?.summaryInput;
    if (typeof input !== 'string' || !input.trim() || input.length > MAX_SUMMARY_INPUT_CHARS) {
      throw new BadRequestException(`summaryInput must be text of at most ${MAX_SUMMARY_INPUT_CHARS} characters`);
    }
    const model = typeof body.model === 'string' && body.model ? body.model : undefined;
    await this.assertModelAllowed(model);
    const abort = new AbortController();
    res?.on('close', () => {
      if (!res.writableEnded) abort.abort(); // the browser left: stop the model call too
    });
    const client = await this.clientFactory.getClientFor(user.userId);
    // "Default" is keyed by the model it resolves to on this user's connection, so a changed default is not served the old summary.
    const cacheKey = SummaryCache.keyFor(input, model ?? client.chatModel ?? '', user.userId);
    if (body.fresh !== true) {
      const kept = this.summaryCache.get(cacheKey);
      if (kept !== undefined) return { summary: kept };
    }
    const summary = await generateSummary(client, input, { maxTokens: this.summaryMaxTokens, ...(model ? { model } : {}), signal: abort.signal, log: this.logger });
    if (summary) this.summaryCache.set(cacheKey, summary); // a failure is not kept: the next request tries again
    return { summary };
  }

  // P5: whether a SURVEY job of an uploaded file would be served from the result cache, so the wizard's estimate can say so. Asked once mode
  // and model are chosen (preview runs on upload, before either is), with the fileHash preview returned. Reads the cache only, never runs
  // anything, and only ever looks at the caller's own entries (the key includes the user). Any failure is "no".
  @Get('cached-result')
  async cachedResult(
    @CurrentUser() user: SessionUser,
    @Query() query: { fileHash?: unknown; mode?: unknown; model?: unknown },
  ): Promise<{ cachedResult: boolean }> {
    const fileHash = query?.fileHash;
    if (typeof fileHash !== 'string' || !/^[0-9a-f]{64}$/.test(fileHash)) {
      throw new BadRequestException('fileHash must be the sha256 hex that preview returned');
    }
    if (query.mode !== 'baseline' && query.mode !== 'survey') {
      throw new BadRequestException(`mode must be 'baseline' or 'survey'`);
    }
    const model = typeof query.model === 'string' && query.model ? query.model : undefined;
    await this.assertModelAllowed(model);
    if (query.mode !== 'survey' || !this.resultCacheProbe) return { cachedResult: false };
    try {
      // The model the job would run on: the chosen one, or "Default" resolved on the user's connection as the worker does.
      const resolved = model ?? (await this.clientFactory.getClientFor(user.userId)).chatModel;
      if (!resolved) return { cachedResult: false };
      return { cachedResult: await this.resultCacheProbe.has({ fileHash, userId: user.userId, mode: 'survey', model: resolved }) };
    } catch {
      return { cachedResult: false };
    }
  }

  // Re-pricing without re-uploading: the reviewer changing mode/model on
  // step 2 needs a fresh estimate, and re-uploading a (potentially 40MB)
  // file just to change which number is shown would be absurd. Declared
  // BEFORE @Get(':id') below -- Nest matches routes in declaration order,
  // and after :id this would 404 as a job-lookup miss on the literal
  // string "estimate" instead of routing here at all (@Get('models')
  // above is the existing precedent for a literal route sitting above :id).
  @Get('estimate')
  async getEstimate(@Query() rawQuery: unknown): Promise<EtaEstimate & { tokens?: TokenEstimate }> {
    const parseResult = etaEstimateQuerySchema.safeParse(rawQuery);
    if (!parseResult.success) {
      throw new BadRequestException('Invalid query: blockCount, figureCount (non-negative integers), and mode are required');
    }
    const { documentTokens, ...query } = parseResult.data;
    const estimate = await this.etaService.estimate(query);
    // Only SURVEY calls a model, so only SURVEY has a token forecast.
    if (query.mode !== 'survey' || documentTokens === undefined || !this.costEstimator) return estimate;
    return { ...estimate, tokens: this.costEstimator.estimate({ documentTokens, figureCount: query.figureCount, ...(query.model ? { model: query.model } : {}) }) };
  }

  @Get(':id')
  async getById(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<
    Omit<JobDetail, 'userId'> & {
      workItemTypeCatalog: Record<string, WorkItemTypeCatalogEntry>;
      // Category ('Epic'/'Feature'/'Requirement') -> this project's real ADO
      // type name, for DISPLAY LABELS only (AddChildForm's type picker) --
      // see WorkItemTypeCatalogService.resolveCategoryLabels's own doc
      // comment. Defaults to the identity map when there's no diff yet.
      workItemTypeCategoryLabels: Record<'Epic' | 'Feature' | 'Requirement', string>;
      // The SAME field (and its real allowedValues) JobsService.confirm()
      // will actually write a Requirement's classification to -- lets the
      // review UI show which of a Requirement's tags is representable BEFORE
      // commit. null when there's no diff yet, no credential, or resolution
      // fails (best-effort, see WorkItemTypeCatalogService.
      // resolveRequirementClassificationField's own doc comment).
      requirementClassificationField: { referenceName: string; allowedValues: string[] } | null;
      requirementDisciplineField: { referenceName: string; allowedValues: string[] } | null;
      externalParent: ExternalParentSummary | null;
      externalParentError: string | null;
      // Each figure or table no item carries -> the item its "Goes to" picker starts on (asset-suggestions.ts), null when none. Empty when
      // the job has no 'assets_unattached' record.
      assetSuggestions: Record<string, string | null>;
    }
  > {
    // userId is internal (ownership only) -- strip it before returning so
    // the response shape stays exactly what it was before ownership
    // scoping existed.
    const { userId: _userId, ...job } = await this.ownedJob(id, user);
    let workItemTypeCatalog: Record<string, WorkItemTypeCatalogEntry> = {};
    let workItemTypeCategoryLabels: Record<'Epic' | 'Feature' | 'Requirement', string> = {
      Epic: 'Epic',
      Feature: 'Feature',
      Requirement: 'Requirement',
    };
    let requirementClassificationField: { referenceName: string; allowedValues: string[] } | null = null;
    let requirementDisciplineField: { referenceName: string; allowedValues: string[] } | null = null;
    let externalParent: ExternalParentSummary | null = null;
    let externalParentError: string | null = null;
    const needsDiffEnrichment = job.dryRunDiff != null && Boolean(job.areaPath);
    const needsParentLookup = job.parentWorkItemId != null && Boolean(this.mcpClient) && Boolean(job.areaPath);
    if (needsDiffEnrichment || needsParentLookup) {
      try {
        const credential = await this.adoCredentialResolver.resolve(user.userId);
        if (credential || needsParentLookup) {
          const project = job.adoProject ?? job.areaPath.split('\\')[0];
          const [catalog, labels, classField, discField, parentRes] = await Promise.all([
            needsDiffEnrichment && credential
              ? this.workItemTypeCatalogService.resolve(project, credential).catch(() => workItemTypeCatalog)
              : Promise.resolve(workItemTypeCatalog),
            needsDiffEnrichment && credential
              ? this.workItemTypeCatalogService.resolveCategoryLabels(project, credential)
              : Promise.resolve(workItemTypeCategoryLabels),
            needsDiffEnrichment && credential
              ? this.workItemTypeCatalogService.resolveRequirementClassificationField(project, credential)
              : Promise.resolve(null),
            needsDiffEnrichment && credential && this.workItemTypeCatalogService.resolveRequirementDisciplineField
              ? this.workItemTypeCatalogService.resolveRequirementDisciplineField(project, credential)
              : Promise.resolve(null),
            needsParentLookup && this.mcpClient
              ? resolveExternalParentById(this.mcpClient, job.parentWorkItemId as number, project, job.areaPath, credential).catch(
                  (err: unknown) => ({ item: null, error: err instanceof Error ? err.message : 'Could not verify parent work item.' }),
                )
              : Promise.resolve({ item: null, error: null }),
          ]);
          workItemTypeCatalog = catalog;
          workItemTypeCategoryLabels = labels;
          requirementClassificationField = classField;
          requirementDisciplineField = discField;
          externalParent = parentRes.item;
          externalParentError = parentRes.error;
        }
      } catch {
        // Best-effort enrichment -- never fail the whole job fetch over it.
      }
    }
    return {
      ...job,
      workItemTypeCatalog,
      workItemTypeCategoryLabels,
      requirementClassificationField,
      requirementDisciplineField,
      externalParent,
      externalParentError,
      assetSuggestions: this.assetSuggestions(job),
    };
  }

  private assetSuggestions(job: { warnings: (WarningRecord | string)[]; dryRunDiff: unknown }): Record<string, string | null> {
    const diff = Array.isArray(job.dryRunDiff) ? (job.dryRunDiff as Parameters<typeof suggestAssetTargets>[1]) : [];
    const suggestions: Record<string, string | null> = {};
    for (const warning of job.warnings ?? []) {
      if (typeof warning !== 'string' && warning.kind === UNATTACHED_ASSETS_KIND) Object.assign(suggestions, suggestAssetTargets(warning, diff));
    }
    return suggestions;
  }

  // Re-runs a failed optional enhancement pass for some of the items its
  // warning lists. The client sends one batch at a time and loops, so no
  // request runs minutes of LLM work. `parent_summary` is retryable too: the
  // service builds each node's descendants' text from the job's own tree, so
  // its batches are smaller (every item carries that text).
  @Post(':id/warnings/retry-enhancement')
  async retryEnhancement(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('kind') kind: unknown,
    @Body('pass') pass: unknown,
    @Body('localIds') localIds: unknown,
  ): Promise<unknown> {
    if (kind !== 'enhancement_call_failed' && kind !== 'enhancement_response_incomplete') {
      throw new BadRequestException("kind must be 'enhancement_call_failed' or 'enhancement_response_incomplete'");
    }
    if (typeof pass !== 'string' || !ENHANCEMENT_PASSES.includes(pass as EnhancementPass)) {
      throw new BadRequestException(`pass must be one of ${ENHANCEMENT_PASSES.map((p) => `'${p}'`).join(', ')}`);
    }
    // A summary carries every requirement under its node, so far fewer fit in one call (ingestion's own cap).
    const maxItems = pass === 'parent_summary' || pass === 'summary_suggestions' ? MAX_RETRY_PARENT_SUMMARY_ITEMS : MAX_RETRY_ENHANCEMENT_ITEMS;
    if (
      !Array.isArray(localIds) ||
      localIds.length === 0 ||
      localIds.length > maxItems ||
      !localIds.every((v) => typeof v === 'string' && v.length > 0)
    ) {
      throw new BadRequestException(`localIds must be a non-empty array of at most ${maxItems} strings`);
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    await this.assertModelAllowed(await this.jobsService.modelOf(id));
    const result = await this.jobsService.retryEnhancement(id, { kind, pass: pass as EnhancementPass, localIds: [...new Set(localIds as string[])] });
    return { ...result, dryRunDiff: decorateStoredDiff(result.dryRunDiff, writtenLocalIds) };
  }

  // Declared BEFORE ':id/diff/:localId' on purpose -- 'reviewed' is a static
  // segment that the parametric route below would otherwise swallow as a
  // localId.
  @Patch(':id/diff/reviewed')
  async setDiffEntriesReviewed(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('localIds') localIds: unknown,
    @Body('reviewed') reviewed: unknown,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof reviewed !== 'boolean') {
      throw new BadRequestException('reviewed must be a boolean');
    }
    if (!Array.isArray(localIds) || localIds.length === 0 || !localIds.every((v) => typeof v === 'string' && v.length > 0)) {
      throw new BadRequestException('localIds must be a non-empty array of strings');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setDiffEntriesReviewed(id, localIds as string[], reviewed);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Patch(':id/warnings/acknowledged')
  async setWarningsAcknowledged(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('kind') kind: unknown,
    @Body('raws') raws: unknown,
    @Body('acknowledged') acknowledged: unknown,
  ): Promise<{ warnings: unknown }> {
    if (typeof acknowledged !== 'boolean') {
      throw new BadRequestException('acknowledged must be a boolean');
    }
    if (typeof kind !== 'string' || kind.length === 0) {
      throw new BadRequestException('kind must be a non-empty string');
    }
    if (raws !== undefined && (!Array.isArray(raws) || raws.length === 0 || !raws.every((v) => typeof v === 'string'))) {
      throw new BadRequestException('raws, when given, must be a non-empty array of strings');
    }
    await this.ownedJob(id, user);
    const warnings = await this.jobsService.setWarningsAcknowledged(id, {
      kind,
      raws: raws as string[] | undefined,
      acknowledged,
    });
    return { warnings };
  }

  // The Review wizard's decision over many items at once ("· all N" / "· N selected"): one request, applied to every item or to none, in one
  // write. Answers with only the entries it changed (and the warnings, when it changed them), not the whole tree. Declared before the
  // ':id/diff/:localId' routes, like the other many-item routes.
  @Post(':id/review-decisions')
  async applyReviewDecision(@Param('id') id: string, @CurrentUser() user: SessionUser, @Body() body: unknown): Promise<ReviewDecisionResult> {
    const request = parseReviewDecision(body);
    if (!this.reviewDecisions) throw new ServiceUnavailableException('review decisions are not available');
    await this.ownedJob(id, user);
    // Only a split reads Azure DevOps.
    if (request.decision !== 'split') return this.reviewDecisions.applyReviewDecision(id, request);
    return this.reviewDecisions.applyReviewDecision(id, request, await this.adoCredentialResolver.resolve(user.userId));
  }

  // The fields of existing ADO items for the review's Compare (Review wizard decision 12), read with the caller's credential like every ADO
  // read here (none stored: the server's default backend, the mock in dev). Read only.
  @Post(':id/existing-items/read')
  async readExistingItems(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('adoIds') adoIds: unknown,
  ): Promise<{ items: ExistingItem[]; missing: number[] }> {
    if (!Array.isArray(adoIds) || adoIds.length === 0 || adoIds.some((adoId) => !Number.isInteger(adoId) || adoId <= 0)) {
      throw new BadRequestException('adoIds must be a non-empty list of work item ids');
    }
    if (adoIds.length > MAX_EXISTING_ITEMS_READ) throw new BadRequestException(`at most ${MAX_EXISTING_ITEMS_READ} work items can be read at once`);
    await this.ownedJob(id, user);
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.jobsService.readExistingItems(id, adoIds as number[], credential);
  }

  // Declared BEFORE ':id/diff/:localId' so 'requirement-metadata' is never shadowed.
  @Patch(':id/diff/requirement-metadata')
  async setRequirementMetadata(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('requirementType') requirementType: string | null | undefined,
    @Body('discipline') discipline: string | null | undefined,
    @Body('localIds') localIds: unknown,
  ): Promise<{ dryRunDiff: unknown }> {
    if (localIds !== undefined && (!Array.isArray(localIds) || !localIds.every((v) => typeof v === 'string' && v.length > 0))) {
      throw new BadRequestException('localIds, when given, must be an array of strings');
    }
    const trimOptional = (val: string | null | undefined, field: string): string | null | undefined => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val !== 'string') throw new BadRequestException(`${field} must be a string or null`);
      const trimmed = val.trim();
      if (trimmed.length > MAX_CUSTOMER_ID_LENGTH) {
        throw new BadRequestException(`${field} exceeds the ${MAX_CUSTOMER_ID_LENGTH}-character limit`);
      }
      return trimmed.length > 0 ? trimmed : null;
    };
    const trimmedRequirementType = trimOptional(requirementType, 'requirementType');
    const trimmedDiscipline = trimOptional(discipline, 'discipline');
    if (trimmedRequirementType === undefined && trimmedDiscipline === undefined) {
      throw new BadRequestException('requirementType or discipline is required');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setRequirementMetadata(id, {
      requirementType: trimmedRequirementType,
      discipline: trimmedDiscipline,
      localIds: localIds as string[] | undefined,
    });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Patch(':id/diff/:localId')
  async editDiffEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('title') title: string | undefined,
    @Body('description') description: string | undefined,
    @Body('customerId') customerId: string | null | undefined,
    @Body('tags') tags: string[] | undefined,
    @Body('seCoverageRef') seCoverageRef: string | null | undefined,
    // Applying an assistant's suggestion: keep what it replaces for Undo, and mark that suggestion accepted.
    @Body('snapshot') snapshot?: boolean,
    @Body('suggestionId') suggestionId?: string,
    @Body('requirementType') requirementType?: string | null,
    @Body('discipline') discipline?: string | null,
  ): Promise<{ dryRunDiff: unknown }> {
    if (snapshot !== undefined && typeof snapshot !== 'boolean') throw new BadRequestException('snapshot must be a boolean');
    if (suggestionId !== undefined && typeof suggestionId !== 'string') throw new BadRequestException('suggestionId must be a string');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    // Same trim-then-null-if-blank convention the wizard's own (now-removed)
    // job-level Customer ID field used -- undefined (field omitted) leaves
    // the entry's customerId untouched; a real service-layer type gate
    // (Requirement-only) is enforced in JobsService.editDiffEntry itself.
    let trimmedCustomerId: string | null | undefined;
    if (customerId === null) {
      trimmedCustomerId = null; // the review UI sends null for a field left blank: that clears it
    } else if (customerId !== undefined) {
      if (typeof customerId !== 'string') throw new BadRequestException('customerId must be a string');
      const trimmed = customerId.trim();
      if (trimmed.length > MAX_CUSTOMER_ID_LENGTH) {
        throw new BadRequestException(`customerId exceeds the ${MAX_CUSTOMER_ID_LENGTH}-character limit`);
      }
      trimmedCustomerId = trimmed.length > 0 ? trimmed : null;
    }
    // undefined (field omitted) leaves the entry's tags untouched, same
    // convention as customerId above; the Requirement-only type gate is
    // enforced in JobsService.editDiffEntry itself, same as customerId's.
    if (tags !== undefined) {
      if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string')) {
        throw new BadRequestException('tags must be an array of strings');
      }
      const unknownTags = tags.filter((tag) => !VALID_REQUIREMENT_TAGS.includes(tag));
      if (unknownTags.length > 0) {
        throw new BadRequestException(`Unknown classification tag(s): ${unknownTags.join(', ')}`);
      }
    }
    // Same trim-then-null-if-blank convention as customerId above.
    let trimmedSeCoverageRef: string | null | undefined;
    if (seCoverageRef === null) {
      trimmedSeCoverageRef = null;
    } else if (seCoverageRef !== undefined) {
      if (typeof seCoverageRef !== 'string') throw new BadRequestException('seCoverageRef must be a string');
      const trimmed = seCoverageRef.trim();
      if (trimmed.length > MAX_SE_COVERAGE_REF_LENGTH) {
        throw new BadRequestException(`seCoverageRef exceeds the ${MAX_SE_COVERAGE_REF_LENGTH}-character limit`);
      }
      trimmedSeCoverageRef = trimmed.length > 0 ? trimmed : null;
    }
    const trimOptionalMeta = (val: string | null | undefined, field: string): string | null | undefined => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val !== 'string') throw new BadRequestException(`${field} must be a string`);
      const trimmed = val.trim();
      if (trimmed.length > MAX_CUSTOMER_ID_LENGTH) {
        throw new BadRequestException(`${field} exceeds the ${MAX_CUSTOMER_ID_LENGTH}-character limit`);
      }
      return trimmed.length > 0 ? trimmed : null;
    };
    const trimmedRequirementType = trimOptionalMeta(requirementType, 'requirementType');
    const trimmedDiscipline = trimOptionalMeta(discipline, 'discipline');
    const dryRunDiff = await this.jobsService.editDiffEntry(id, localId, {
      title,
      description,
      customerId: trimmedCustomerId,
      tags,
      seCoverageRef: trimmedSeCoverageRef,
      ...(trimmedRequirementType !== undefined ? { requirementType: trimmedRequirementType } : {}),
      ...(trimmedDiscipline !== undefined ? { discipline: trimmedDiscipline } : {}),
      ...(snapshot === true ? { snapshot: true } : {}),
      ...(suggestionId ? { suggestionId } : {}),
    });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  /** Keeps the assistant's newest suggestion with the item (DESIGN.md §11.4.6), so it survives closing the chat and stepping to another item. */
  @Put(':id/diff/:localId/suggestion')
  async setSuggestion(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('proposedTitle') proposedTitle: string | null | undefined,
    @Body('proposedDescription') proposedDescription: string | null | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (proposedTitle != null && typeof proposedTitle !== 'string') throw new BadRequestException('proposedTitle must be a string');
    if (proposedDescription != null && typeof proposedDescription !== 'string') throw new BadRequestException('proposedDescription must be a string');
    if (proposedTitle && proposedTitle.length > MAX_DISCUSSION_TITLE_LENGTH) {
      throw new BadRequestException(`proposedTitle exceeds the ${MAX_DISCUSSION_TITLE_LENGTH}-character limit`);
    }
    if (proposedDescription && proposedDescription.length > MAX_SUGGESTION_DESCRIPTION_LENGTH) {
      throw new BadRequestException(`proposedDescription exceeds the ${MAX_SUGGESTION_DESCRIPTION_LENGTH}-character limit`);
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setSuggestion(id, localId, { proposedTitle, proposedDescription });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  /** Records that the reviewer rejected the suggestion or parked it in the Discussion. (An accept is recorded by the edit that applies it.) */
  @Patch(':id/diff/:localId/suggestion')
  async decideSuggestion(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('decision') decision: string | undefined,
    @Body('suggestionId') suggestionId: string | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (decision !== 'rejected' && decision !== 'discussed') throw new BadRequestException("decision must be 'rejected' or 'discussed'");
    if (suggestionId !== undefined && typeof suggestionId !== 'string') throw new BadRequestException('suggestionId must be a string');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.decideSuggestion(id, localId, decision, suggestionId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  /** Undo of an applied suggestion: the text and the scores it replaced come back. Refused (409) once the item was edited since. */
  @Post(':id/diff/:localId/revert')
  async revertDiffEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ dryRunDiff: unknown }> {
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.revertDiffEntry(id, localId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Patch(':id/diff/:localId/exclude')
  async setDiffEntryExcluded(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('excluded') excluded: boolean | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof excluded !== 'boolean') {
      throw new BadRequestException('excluded must be a boolean');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setDiffEntryExcluded(id, localId, excluded);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // Creates a skipped near-duplicate as a new item anyway. Both choices are optional: the new item is linked into this job's tree unless
  // `linkTree` is false, and gets a Related link to the item it matched only when `relateToExisting` is true.
  @Post(':id/diff/:localId/duplicate-override')
  async overrideDuplicate(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('linkTree') linkTree: boolean | undefined,
    @Body('relateToExisting') relateToExisting: boolean | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (linkTree !== undefined && typeof linkTree !== 'boolean') throw new BadRequestException('linkTree must be a boolean');
    if (relateToExisting !== undefined && typeof relateToExisting !== 'boolean') throw new BadRequestException('relateToExisting must be a boolean');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.overrideDuplicate(id, localId, { linkTree: linkTree ?? true, relateToExisting: relateToExisting ?? false });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // Opts in to filling an existing item's empty Customer ID with `value` (null takes it back). Written at the write, only if still empty.
  @Put(':id/diff/:localId/customer-id-fill')
  async setCustomerIdFill(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('value') value: string | null | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (value !== null && typeof value !== 'string') throw new BadRequestException('value must be the Customer ID to write, or null');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setCustomerIdFill(id, localId, value);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // Chooses which existing items a row's customer code links to (several carry it), or none (an empty list). An unchosen code blocks the write.
  @Post(':id/diff/:localId/customer-link')
  async chooseCustomerLink(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('code') code: string | undefined,
    @Body('adoIds') adoIds: number[] | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof code !== 'string' || code.trim() === '') throw new BadRequestException('code must be the customer code');
    if (!Array.isArray(adoIds) || adoIds.some((adoId) => !Number.isInteger(adoId) || adoId <= 0)) {
      throw new BadRequestException('adoIds must be a list of work item ids (empty to link none)');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.chooseCustomerLink(id, localId, code, adoIds);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // Approves (or takes back the approval of) one proposed near-duplicate skip. An unapproved skip blocks the write.
  @Patch(':id/diff/:localId/skip-approval')
  async setDuplicateSkipApproval(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('approved') approved: boolean | undefined,
  ): Promise<{ dryRunDiff: unknown; changed: number }> {
    if (typeof approved !== 'boolean') throw new BadRequestException('approved must be a boolean');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const { dryRunDiff, changed } = await this.jobsService.setDuplicateSkipApproval(id, [localId], approved);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds), changed };
  }

  // Bulk approval of exactly the listed skips (the ones the reviewer was shown and counted), all or none. `expectedCount` must equal the
  // number of distinct ids sent, so a page that counted one set cannot approve another.
  @Post(':id/skip-approvals')
  async approveDuplicateSkips(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body('localIds') localIds: unknown,
    @Body('expectedCount') expectedCount: unknown,
  ): Promise<{ dryRunDiff: unknown; changed: number }> {
    if (!Array.isArray(localIds) || localIds.length === 0 || !localIds.every((value) => typeof value === 'string' && value.length > 0)) {
      throw new BadRequestException('localIds must be a non-empty list of item ids');
    }
    if (typeof expectedCount !== 'number' || expectedCount !== new Set(localIds).size) {
      throw new BadRequestException('expectedCount must equal the number of distinct items sent');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const { dryRunDiff, changed } = await this.jobsService.setDuplicateSkipApproval(id, localIds as string[], true);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds), changed };
  }

  @Delete(':id/diff/:localId/duplicate-override')
  async undoDuplicateOverride(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ dryRunDiff: unknown }> {
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.undoDuplicateOverride(id, localId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Patch(':id/diff/:localId/proposal')
  async setProposalAccepted(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('accepted') accepted: boolean | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof accepted !== 'boolean') {
      throw new BadRequestException('accepted must be a boolean');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setProposalAccepted(id, localId, accepted);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // The business impact of an entry: the reviewer's edit of the drafted text, and whether it is written (to the field Start chose).
  @Patch(':id/diff/:localId/impact')
  async setImpact(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('text') text: unknown,
    @Body('accepted') accepted: unknown,
  ): Promise<{ dryRunDiff: unknown }> {
    if (text !== undefined && typeof text !== 'string') throw new BadRequestException('text must be a string');
    if (accepted !== undefined && typeof accepted !== 'boolean') throw new BadRequestException('accepted must be a boolean');
    if (text === undefined && accepted === undefined) throw new BadRequestException('give text, accepted, or both');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.setImpact(id, localId, {
      ...(text !== undefined ? { text: text as string } : {}),
      ...(accepted !== undefined ? { accepted: accepted as boolean } : {}),
    });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // "To be discussed": parks a proposed rewrite for the ADO Discussion without touching the entry's own text.
  @Post(':id/diff/:localId/discussion')
  async addDiscussionEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('proposedTitle') proposedTitle: string | undefined,
    @Body('proposedDescription') proposedDescription: string | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (proposedTitle !== undefined && typeof proposedTitle !== 'string') {
      throw new BadRequestException('proposedTitle must be a string');
    }
    if (proposedDescription !== undefined && typeof proposedDescription !== 'string') {
      throw new BadRequestException('proposedDescription must be a string');
    }
    const title = proposedTitle?.trim() ? proposedTitle : undefined;
    const description = proposedDescription?.trim() ? proposedDescription : undefined;
    if (title === undefined && description === undefined) {
      throw new BadRequestException('proposedTitle or proposedDescription is required');
    }
    if (title !== undefined && title.length > MAX_DISCUSSION_TITLE_LENGTH) {
      throw new BadRequestException(`proposedTitle exceeds the ${MAX_DISCUSSION_TITLE_LENGTH}-character limit`);
    }
    if (description !== undefined && description.length > MAX_DISCUSSION_DESCRIPTION_LENGTH) {
      throw new BadRequestException(`proposedDescription exceeds the ${MAX_DISCUSSION_DESCRIPTION_LENGTH}-character limit`);
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.addDiscussionEntry(id, localId, { proposedTitle: title, proposedDescription: description });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Delete(':id/diff/:localId/discussion/:entryId')
  async removeDiscussionEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @Param('entryId') entryId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ dryRunDiff: unknown }> {
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.removeDiscussionEntry(id, localId, entryId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Patch(':id/diff/:localId/move')
  async moveDiffEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('parentLocalId') parentLocalId: string | null | undefined,
    @Body('anchorLocalId') anchorLocalId: string | null | undefined,
    @Body('placement') placement: 'before' | 'after' | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (parentLocalId === undefined) {
      throw new BadRequestException('parentLocalId is required (null for the top level)');
    }
    if (placement !== undefined && placement !== 'before' && placement !== 'after') {
      throw new BadRequestException("placement must be 'before' or 'after'");
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.moveDiffEntry(id, localId, { parentLocalId, anchorLocalId, placement });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // The reviewer changes an item's type within the ladder; Undo is the same call with the type it had (`retypedFrom` on the entry).
  @Patch(':id/diff/:localId/type')
  async changeDiffEntryType(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body('type') type: unknown,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof type !== 'string') throw new BadRequestException('type is required');
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.changeDiffEntryType(id, localId, type);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // Reviewer correction of figure placement BEFORE the write: move a figure to another entry, or detach it (targetLocalId null). The route has
  // five segments, so it cannot shadow or be shadowed by the shorter 'diff/:localId/...' PATCH routes above.
  @Patch(':id/diff/:localId/figures/:figureId')
  async moveFigure(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @Param('figureId') figureId: string,
    @CurrentUser() user: SessionUser,
    @Body('targetLocalId') targetLocalId: string | null | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (targetLocalId !== null && (typeof targetLocalId !== 'string' || targetLocalId.length === 0)) {
      throw new BadRequestException('targetLocalId must be an entry id, or null to not attach the figure');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.moveFigure(id, localId, figureId, targetLocalId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // A table the reading attached to one item, moved to another (Undo is the same move back). Owner-checked here; the rules are the service's.
  @Patch(':id/diff/:localId/tables/:tableId')
  async moveTable(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @Param('tableId') tableId: string,
    @CurrentUser() user: SessionUser,
    @Body('targetLocalId') targetLocalId: unknown,
  ): Promise<{ dryRunDiff: unknown }> {
    if (typeof targetLocalId !== 'string' || targetLocalId.length === 0) {
      throw new BadRequestException('targetLocalId must be the entry id to move the table to');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.moveTable(id, localId, tableId, targetLocalId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  // The reviewer's decision about a figure or table no item carries (an 'assets_unattached' record): attach it to an item, mark it not
  // needed, or undo. Owner-checked here; every rule about the target (exists, not left out, not already in Azure DevOps) is the service's.
  @Patch(':id/assets/:assetId')
  async resolveAsset(
    @Param('id') id: string,
    @Param('assetId') assetId: string,
    @CurrentUser() user: SessionUser,
    @Body('decision') decision: unknown,
    @Body('targetLocalId') targetLocalId: unknown,
  ): Promise<{ warnings: unknown; dryRunDiff: unknown }> {
    if (decision !== 'attach' && decision !== 'not_needed' && decision !== 'undo') {
      throw new BadRequestException("decision must be 'attach', 'not_needed' or 'undo'");
    }
    if (decision === 'attach' && (typeof targetLocalId !== 'string' || targetLocalId.length === 0)) {
      throw new BadRequestException('targetLocalId must be an entry id to attach the asset to');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const result = await this.jobsService.resolveAsset(id, assetId, decision, decision === 'attach' ? (targetLocalId as string) : null);
    return { warnings: result.warnings, dryRunDiff: decorateStoredDiff(result.dryRunDiff, writtenLocalIds) };
  }

  @Post(':id/diff')
  async addDiffEntry(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    // CR: reparent -- null is now a legitimate value (root placement for
    // the top category, or a Feature when no Epic exists), so it must be
    // distinguished from an omitted field the same way moveDiffEntry does.
    @Body('parentLocalId') parentLocalId: string | null | undefined,
    @Body('type') type: string | undefined,
    @Body('title') title: string | undefined,
    @Body('description') description: string | undefined,
  ): Promise<{ dryRunDiff: unknown }> {
    if (parentLocalId === undefined || !type || !title || !description) {
      throw new BadRequestException('parentLocalId (or null for the top level), type, title, and description are all required');
    }
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.addDiffEntry(id, { parentLocalId, type, title, description });
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  @Post(':id/diff/:localId/rescore')
  async rescoreDiffEntry(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ dryRunDiff: unknown }> {
    const { writtenLocalIds } = await this.ownedJob(id, user);
    const dryRunDiff = await this.jobsService.rescoreDiffEntry(id, localId);
    return { dryRunDiff: decorateStoredDiff(dryRunDiff, writtenLocalIds) };
  }

  /**
   * Judges a proposed rewrite (typically a chat proposal) against the entry before it is applied: both texts scored together under
   * the entry's own categories, plus the deterministic warnings. Read-only: nothing in the job changes.
   */
  @Post(':id/diff/:localId/rewrite-check')
  async checkRewrite(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { proposedTitle?: string | null; proposedDescription?: string; warningsOnly?: boolean },
    @Res({ passthrough: true }) res: Response,
  ): Promise<RewriteComparison> {
    await this.ownedJob(id, user);
    // The scored check is a model call. When the browser leaves before the answer (the reviewer moved to another item) nobody is waiting: the
    // call to ingestion is stopped, which stops the run there, instead of running on for up to a minute.
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    try {
      return await this.jobsService.checkRewrite(
        id,
        localId,
        {
          proposedTitle: body?.proposedTitle ?? null,
          proposedDescription: typeof body?.proposedDescription === 'string' ? body.proposedDescription : '',
          ...(body?.warningsOnly === true ? { warningsOnly: true } : {}),
        },
        abort.signal,
      );
    } catch (error) {
      // Stopped because the browser left: there is nobody to answer, and that is not an error to report.
      if (abort.signal.aborted) return undefined as unknown as RewriteComparison;
      throw error;
    }
  }

  /** Why an item got the scores it did, on demand (one short call). Read-only. Optional `categories` chooses which to explain. */
  @Post(':id/diff/:localId/score-explain')
  async explainScore(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { categories?: string[] },
  ): Promise<ScoreExplanation> {
    await this.ownedJob(id, user);
    const categories = Array.isArray(body?.categories) ? body.categories.filter((c): c is string => typeof c === 'string' && c.trim() !== '') : undefined;
    return this.jobsService.explainScore(id, localId, { categories });
  }

  // BE-016: the outcome of the job's last Write, which runs in the write worker after POST /confirm has answered.
  @Get(':id/last-write')
  async getLastWrite(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<LastWrite | null> {
    await this.ownedJob(id, user);
    return this.jobsService.getLastWrite(id);
  }

  @Post(':id/confirm')
  async confirm(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { selectedLocalIds?: unknown; diffVersion?: unknown; destinationVersion?: unknown } | undefined,
  ): Promise<WriteResult> {
    await this.ownedJob(id, user);
    const selectedLocalIds = parseSelectedLocalIds(body?.selectedLocalIds);
    // Plan S2: the write is bound to the review the person saw. Both versions are required: a confirm that does not say what it approved
    // is refused rather than writing whatever the plan is now.
    const reviewed = parseReviewedVersions(body);
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    // BE-016: answers once the Write is claimed and queued ({ status: 'writing', queued: true }); the page follows it on the event stream.
    return this.jobsService.confirm(id, credential, selectedLocalIds, reviewed, user.userId);
  }

  @Post(':id/dedup/reindex')
  async reindexDedup(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ indexed: number }> {
    await this.ownedJob(id, user);
    return this.jobsService.reindexDedup(id);
  }

  @Post(':id/reject')
  async reject(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ status: string }> {
    await this.ownedJob(id, user);
    return this.jobsService.reject(id);
  }

  @Post(':id/cancel')
  async cancel(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ status: string }> {
    await this.ownedJob(id, user);
    return this.jobsService.cancel(id);
  }

  @Delete(':id')
  async delete(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ deleted: true }> {
    await this.ownedJob(id, user);
    return this.jobsService.delete(id);
  }

  // Plan S6: change the parent (until the write) or the area path (before review), without reading the file again unless the engine
  // changes. The parent is checked in the destination exactly as at Start.
  @Patch(':id/destination')
  async changeDestination(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { parentWorkItemId?: unknown; areaPath?: unknown; destinationVersion?: unknown } | undefined,
  ): Promise<{ destinationVersion: number; attempt: number; restarted: boolean }> {
    const job = await this.ownedJob(id, user);
    const expected = body?.destinationVersion;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
      throw new BadRequestException({ code: 'destination_version_required', message: 'Name the destinationVersion you changed from.' });
    }
    let parentWorkItemId: number | null | undefined;
    if (body?.parentWorkItemId === null) parentWorkItemId = null;
    else if (body?.parentWorkItemId !== undefined) {
      if (typeof body.parentWorkItemId !== 'number' || !Number.isSafeInteger(body.parentWorkItemId) || body.parentWorkItemId <= 0) {
        throw new BadRequestException('parentWorkItemId must be a positive integer or null');
      }
      parentWorkItemId = body.parentWorkItemId;
    }
    let areaPath: string | undefined;
    if (body?.areaPath !== undefined) {
      if (typeof body.areaPath !== 'string' || !body.areaPath.trim()) throw new BadRequestException('areaPath must be a non-empty string');
      areaPath = body.areaPath.trim();
    }
    const nextArea = areaPath ?? job.areaPath;
    const nextParent = parentWorkItemId !== undefined ? parentWorkItemId : job.parentWorkItemId;
    // The parent is checked whenever it or the area path changes: eligibility depends on the area path (plan section 5).
    if (nextParent && this.mcpClient && (parentWorkItemId !== undefined || nextArea !== job.areaPath)) {
      const credential = await this.adoCredentialResolver.resolve(user.userId);
      const parentCheck = await resolveExternalParentById(this.mcpClient, nextParent, job.adoProject ?? nextArea.split('\\')[0], nextArea, credential, 'Epic');
      if (!parentCheck.item || !parentCheck.item.eligible) {
        throw new BadRequestException({
          code: 'parent_not_eligible',
          message: parentCheck.error ?? parentCheck.item?.ineligibleReason ?? `#${nextParent} cannot be the parent in this area path.`,
        });
      }
    }
    const restart =
      nextArea !== job.areaPath && (await this.structureEngineFor(job.areaPath)).engine !== (await this.structureEngineFor(nextArea)).engine;
    return this.jobsService.changeDestination(id, { parentWorkItemId, areaPath, expectedVersion: expected, restart });
  }

  // Plan S3/S4: runs a failed or stopped job again, as a new attempt of the SAME job, from its kept file (optionally on another model).
  @Post(':id/retry')
  async retry(@Param('id') id: string, @CurrentUser() user: SessionUser, @Body('model') model?: string): Promise<{ jobId: string; attempt: number }> {
    await this.ownedJob(id, user);
    if (model !== undefined && (typeof model !== 'string' || model.length > 200)) throw new BadRequestException('model must be a model name');
    await this.assertModelAllowed(model || (await this.jobsService.modelOf(id)) || undefined);
    return this.jobsService.retry(id, model || undefined);
  }

  @Post(':id/resubmit')
  async resubmit(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ jobId: string }> {
    const job = await this.ownedJob(id, user);
    await this.assertModelAllowed(await this.jobsService.modelOf(id));
    // A resubmit builds from the stored file without a reading made in New job. Under SSE the job reads the structure itself after it starts, as
    // every job does when Start was pressed without a reading (owner finding 2026-12-17: refusing here made a resubmit mean redoing the whole job).
    // Never an SSE job through the legacy engine, though: that is refused with what to do.
    const engine = await this.structureEngineFor(job.areaPath);
    if (engine.engine === 'sse') return this.jobsService.resubmit(id, { readsStructure: true });
    const builtBySse = ((job.dryRunDiff as { statement?: unknown }[] | null) ?? []).some((entry) => typeof entry.statement === 'string');
    if (builtBySse) {
      throw new ConflictException({
        code: 'canonical_job_not_rebuildable',
        message: 'This job was built by the Semantic Structure Engine (SSE); the legacy engine never rebuilds it. Start New job with this file once SSE is back.',
      });
    }
    return this.jobsService.resubmit(id);
  }

  // Internal service-to-service route: ingestion posts each embedded
  // figure's already-compressed bytes here as soon as it captions it (see
  // _describe_figure_with_progress), before /level has even run -- relevance
  // (figure_ids) isn't known yet at ingest time, so every figure is stored
  // and pruned down later (pipeline.worker.ts, once the real WorkItemTree
  // is known). @Public() + LlmProxyBearerGuard: same bearer-guarded,
  // no-browser-session convention as LlmController's routes, not the
  // session-cookie CurrentUser() flow every other route on this controller
  // uses -- ownedJob() doesn't apply here, there is no session user.
  @Post(':id/figures/:figureId')
  @Public()
  @UseGuards(LlmProxyBearerGuard)
  async uploadFigureFile(
    @Param('id') id: string,
    @Param('figureId') figureId: string,
    @Body() rawBody: unknown,
  ): Promise<{ stored: true }> {
    const job = await this.jobsService.getById(id);
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    const parseResult = jobFigureFileUploadSchema.safeParse(rawBody);
    if (!parseResult.success) {
      throw new BadRequestException('Invalid request body: bytes (base64) and mimeType are required');
    }
    const bytes = Buffer.from(parseResult.data.bytes, 'base64');
    if (bytes.length > MAX_FIGURE_FILE_BYTES) {
      throw new PayloadTooLargeException(`figure exceeds the ${Math.round(MAX_FIGURE_FILE_BYTES / 1024 / 1024)}MB per-figure limit`);
    }
    await this.jobsService.storeFigureFile(id, figureId, bytes, parseResult.data.mimeType);
    return { stored: true };
  }

  // Internal read-back of a stored figure, for ingestion's /captions: a job whose captions are written after its Study (STUDY_PHASE on)
  // describes each figure from the copy /ingest stored here, so the file is never parsed twice. Same bearer-guarded, no-session
  // convention as the upload route above; streams the raw bytes like the browser route below. 404 when the job or the figure is unknown.
  @Get(':id/figures/:figureId/bytes')
  @Public()
  @UseGuards(LlmProxyBearerGuard)
  async readFigureFileInternal(
    @Param('id') id: string,
    @Param('figureId') figureId: string,
    @Res() res: Response,
  ): Promise<void> {
    const job = await this.jobsService.getById(id);
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    const figureFile = await this.jobsService.getFigureFile(id, figureId);
    if (!figureFile) {
      throw new NotFoundException(`Figure ${figureId} not found for job ${id}`);
    }
    res.set('Content-Type', figureFile.mimeType);
    res.send(figureFile.bytes);
  }

  // Browser-facing counterpart to the internal upload route above -- lets
  // the review UI actually render a figure's image (FigureDescriptions,
  // NodeDetailPanel), not just the vision-model's text caption. Session-
  // cookie/ownedJob guarded like every other per-job GET route on this
  // controller (NOT the LlmProxyBearerGuard the upload route above uses --
  // that convention is for service-to-service calls with no session user
  // at all, which doesn't apply here). Streams the raw bytes directly via
  // the response object rather than returning them from the handler --
  // NestJS's default handling would JSON-serialize a Buffer, not send it as
  // a real image body. 404s (not a JSON `null`) when the figure was never
  // stored or has already been attached to ADO and deleted (see
  // JobsService.attachFigureToAdo/confirm()'s own attach phase) -- both are
  // normal, expected states for an <img> tag to handle, not server errors.
  @Get(':id/figures/:figureId')
  async getFigureFile(
    @Param('id') id: string,
    @Param('figureId') figureId: string,
    @CurrentUser() user: SessionUser,
    @Res() res: Response,
  ): Promise<void> {
    await this.ownedJob(id, user);
    const figureFile = await this.jobsService.getFigureFile(id, figureId);
    if (!figureFile) {
      throw new NotFoundException(`Figure ${figureId} not found for job ${id}`);
    }
    res.set('Content-Type', figureFile.mimeType);
    res.send(figureFile.bytes);
  }

  // Manual retry/backfill for confirm()'s best-effort automatic attach --
  // see JobsService.attachFigureToAdo's own doc comment for the two gaps
  // this closes (an already-'succeeded' job can never re-enter confirm(),
  // and a single silently-swallowed failure there had no retry path).
  // Session-cookie/ownedJob guarded and resolves a real ADO credential the
  // same way confirm()/validateCreatedTree do -- this performs a real ADO
  // write, not a read.
  @Post(':id/diff/:localId/figures/:figureId/attach')
  async attachFigureToAdo(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @Param('figureId') figureId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ attached: true; adoId: number }> {
    await this.ownedJob(id, user);
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.jobsService.attachFigureToAdo(id, localId, figureId, credential);
  }

  // Manual retry counterpart to confirm()'s best-effort trace-link write
  // phase -- see JobsService.retryTraceLinkWrite's own doc comment for the
  // two gaps this closes, mirroring attachFigureToAdo above. Session-cookie/
  // ownedJob guarded and resolves a real ADO credential the same way
  // confirm()/attachFigureToAdo do -- this performs a real ADO write, not a
  // read.
  @Post(':id/trace-links/:failureId/retry')
  async retryTraceLinkWrite(
    @Param('id') id: string,
    @Param('failureId') failureId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ written: true; sourceAdoId: number; targetAdoId: number }> {
    await this.ownedJob(id, user);
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    return this.jobsService.retryTraceLinkWrite(id, failureId, credential);
  }

  // The original wording of one item, read from the job's kept upload (DESIGN.md §11.6, the evidence strip). Owner-only like
  // every per-job route. A missing original or span is a normal answer ({kind: 'unavailable', reason}), never a 5xx; 404 only
  // for a job that is not the caller's or an item the job does not have.
  @Get(':id/diff/:localId/source')
  async getEntrySource(
    @Param('id') id: string,
    @Param('localId') localId: string,
    @CurrentUser() user: SessionUser,
  ): Promise<EntrySourceAnswer> {
    const job = await this.ownedJob(id, user);
    const answer = await this.entrySourceReader.read(job, localId);
    if (!answer) {
      throw new NotFoundException(`Item ${localId} not found in job ${id}`);
    }
    return answer;
  }

  // How the file was read for this job ("About this file", each Epic/Feature's decision, "Spelling fixed"); null when the job used no rulebook.
  @Get(':id/file-reading')
  async getFileReading(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ reading: Record<string, unknown> | null; codes: string[] }> {
    await this.ownedJob(id, user);
    return this.jobsService.getFileReading(id);
  }

  @Get(':id/audit')
  async getAudit(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ id: string; message: string; createdAt: Date }[]> {
    await this.ownedJob(id, user);
    return this.jobsService.getAuditTrail(id);
  }

  @Get(':id/token-usage')
  async getTokenUsage(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<Awaited<ReturnType<JobsService['getTokenUsage']>>> {
    await this.ownedJob(id, user);
    return this.jobsService.getTokenUsage(id);
  }

  @Get(':id/debug')
  async getDebugCaptures(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ kind: string; identifier: string; content: string }[]> {
    await this.ownedJob(id, user);
    return this.jobsService.getDebugCaptures(id);
  }

  @Get(':id/dedup-skips')
  async getDedupSkips(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ id: string; localId: string; similarity: number; existingAdoId: number; createdAt: Date }[]> {
    await this.ownedJob(id, user);
    return this.jobsService.getDedupSkips(id);
  }

  @Get(':id/write-preview')
  async getWritePreview(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<WritePreview> {
    await this.ownedJob(id, user);
    return this.previewOr404(id);
  }

  private async previewOr404(id: string, selectedLocalIds?: string[]): Promise<WritePreview> {
    const preview = await this.jobsService.getWritePreview(id, selectedLocalIds);
    if (!preview) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return preview;
  }

  // Same preview, for the subset of rows the reviewer selected (what confirm() would write with that selectedLocalIds).
  @Post(':id/write-preview')
  @HttpCode(200)
  async postWritePreview(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { selectedLocalIds?: unknown } | undefined,
  ): Promise<WritePreview> {
    await this.ownedJob(id, user);
    const selectedLocalIds = parseSelectedLocalIds(body?.selectedLocalIds, { allowNull: true });
    return this.previewOr404(id, selectedLocalIds);
  }

  @Get(':id/summary')
  async getSummary(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ created: number; reused: number; dedupSkipped: number; flagged: number; warnings: (WarningRecord | string)[] }> {
    await this.ownedJob(id, user);
    const summary = await this.jobsService.getSummary(id);
    if (!summary) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return summary;
  }

  @Get(':id/validate')
  async validateCreatedTree(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{
    valid: boolean;
    checkedCount: number;
    mismatches: { localId: string; adoWorkItemId: number; field: string; expected: string; actual: string }[];
  }> {
    await this.ownedJob(id, user);
    const credential = await this.adoCredentialResolver.resolve(user.userId);
    const result = await this.jobsService.validateCreatedTree(id, credential);
    if (!result) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return result;
  }
}
