import { z } from 'zod';

const withLeadingSlash = (route: string): string => (route.startsWith('/') ? route : `/${route}`);

/**
 * Validated shape of process.env for the orchestrator. Fields mirror
 * `config.yaml` / `.env.template` at the repo root — see docs/architecture.md
 * section 2b. Anything missing here throws at boot, not at first use.
 */
export const configSchema = z.object({
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  MCP_URL: z.string().min(1),
  MCP_BEARER: z.string().min(1),
  // Wall-clock cap (ms) on a single MCP round trip (connect + tool call +
  // close) in McpClient.withClient. Prevents a crashed/hung mcp-ado-server
  // from wedging a pipeline job in 'running' indefinitely (the promise never
  // settling made the surrounding try/catch never fire). Matches the MCP
  // SDK's own 60s request default.
  MCP_REQUEST_TIMEOUT_MS: z.coerce.number().default(60000),
  ADO_CA_CERT: z.string().optional(),
  // The Azure DevOps collections people may sign in against (modules/auth/allowed-org-urls.ts). Empty allows nobody.
  ADO_ALLOWED_ORG_URLS: z.string().default(''),
  LLM_BASE_URL: z.string().min(1),
  // Optional: overrides LLM_BASE_URL as the OpenAI SDK's baseURL for chat/completions
  // calls only. Use to switch to Open WebUI's /api/chat path without breaking native-
  // API calls (files, embeddings) which derive their root from LLM_BASE_URL.
  LLM_CHAT_BASE_URL: z.string().optional(),
  // When false (default), seed and reasoning_effort are never sent -- Azure-backed
  // models via LiteLLM reject both with a 400. Set true only for Ollama/compatible
  // backends that accept them.
  LLM_SEND_SEED: z.enum(['true', 'false']).default('false'),
  LLM_SEND_REASONING_EFFORT: z.enum(['true', 'false']).default('false'),
  // Prompt caching for Claude models: the system message and each stable prefix a caller marked are sent as cache breakpoints
  // (cache_control). Off by default, because it only helps if the gateway passes the field through; a request can still ask for it
  // itself (promptCache), so a probe can check that without turning it on for everyone.
  LLM_PROMPT_CACHE: z.enum(['true', 'false']).default('false'),
  // Comma-separated glob patterns (`*`, `?`, case-insensitive) of model names that are hidden from every model
  // picker and refused at job submit/preview/resubmit/retry: models that fail the request contract, persona/agent
  // presets that inject their own prompt, and retired aliases. Empty by default.
  LLM_MODEL_HIDE_PATTERNS: z.string().optional(),
  // Gateway presets approved for req2ado, by exact model id (comma-separated, case-insensitive; no patterns). Presets are dropped from
  // the picker because one can carry its own system prompt; an id listed here is listed like a base model. LLM_MODEL_HIDE_PATTERNS, the
  // model-health verdicts and each user's own access still apply. Empty by default.
  LLM_MODEL_PRESET_ALLOW: z.string().optional(),
  // Automatic model health (model-health.ts): probe each listed model in the background and hide the ones that fail.
  // On by default; 'false' restores the plain catalog (the rollback switch).
  // The file-conventions pre-study (pipeline/file-rulebook.service.ts) attaches the uploaded file to its model calls only for a document, whose profile
  // lists its headings alone. A table's profile already covers every row, and the attached sheet multiplies each call's prompt; 'true' attaches it anyway.
  PRESTUDY_ATTACH_FILE_FOR_TABLES: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // A SURVEY job whose file, user, model, knowledge base and release equal an earlier one's gets that job's stored result
  // instead of a fresh, differently-sampled one (see pipeline/result-cache.ts). 'false' turns it off. RESULT_CACHE_VERSION
  // invalidates every stored result when changed without a release.
  RESULT_CACHE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // The model that reads a user's KB documents into their KB profile (empty: the user's own default chat model). Set the same
  // value as ingestion's KB_PROFILE_MODEL so the background build and a job's lazy build agree.
  KB_PROFILE_MODEL: z.string().optional(),
  RESULT_CACHE_VERSION: z.string().default('1'),
  // The Study phase (ingestion's /study): every SURVEY job, and every BASELINE job whose user has a model connection, reads its document
  // once before Analyze and captions its figures with the Study's orientation; a SURVEY job also gives the Study to /level instead of the
  // primer and /level's own background study. 'false' is the operator's switch back to the old path if the Study misbehaves in production.
  STUDY_PHASE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // The pre-flight cost forecast (pipeline/token-estimate.ts). LLM_MODEL_PRICES is a JSON object of model id ("*" for any other) to
  // {"inputPerMTok": n, "outputPerMTok": n}, US dollars per million tokens; without a price for the model the wizard shows tokens only.
  // COST_CONFIRM_TOKENS: a run forecast above this many tokens (input + output, likely case) asks the user to confirm before Start; 0 never asks.
  // On by default at 250,000 (a few hundred table rows already reach it), so a large SURVEY run is a deliberate choice unless a deployment opts out.
  LLM_MODEL_PRICES: z.string().optional(),
  COST_CONFIRM_TOKENS: z.coerce.number().int().min(0).default(250_000),
  // W1 content-aware identity: a follow-up file is matched by identity_hash_v2 first (so a renamed or shifted file still matches) and a
  // reused item whose content changed is flagged. 'false' restores the v1 position lookup exactly, with no code change; confirm() keeps
  // writing the v2 rows either way, so turning it back on loses nothing.
  IDENTITY_V2_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  MODEL_HEALTH_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Temperature for vision() calls. Unset (default) → no temperature sent,
  // letting the backend model apply its own default or constraint (e.g.
  // claude-opus-4-8 requires temperature=1 for extended thinking -- the
  // parseTemperatureConstraint retry handles that automatically when this is
  // left unset). Set to 0 for deterministic extraction on models that accept
  // it; set to 1 to skip the retry overhead when the target vision model is
  // known to require it.
  LLM_VISION_TEMPERATURE: z.coerce.number().optional(),
  // maxTokens for the optional AI summary of a document (NewJobWizard step 3,
  // "Confirm understanding"; shown only when it is ready in time). Default raised from the
  // original 300 after live confirmation (finishReason=length in production
  // logs) that a reasoning-capable model can exhaust a small budget on
  // hidden chain-of-thought before emitting any real content -- this
  // deployment has no way to disable that reasoning for this call
  // (LLM_SEND_REASONING_EFFORT is globally false), so a larger budget is the
  // only available lever. 4000 is a reasoned estimate, not empirically
  // confirmed sufficient for every model -- exposed as an env var so it can
  // be retuned without a code change if it recurs.
  DOCUMENT_OVERVIEW_MAX_TOKENS: z.coerce.number().default(4000),
  // NOT the per-user credential any more -- every user has their own
  // vaulted token/chat model/vision model (see llm-config.resolver.ts,
  // openwebui-client.factory.ts). This is now purely a fallback-of-last-
  // resort default model name, read only when a per-user default can't be
  // resolved (pipeline.worker.ts's resolveDefaultChatModel) or for
  // EtaService's pricing-estimate baseline (jobs.module.ts) -- neither of
  // those is the real per-user LLM call itself, which always uses the
  // submitting user's own configured model.
  LLM_CHAT_MODEL: z.string().min(1),
  LLM_TRUSTED_LOCAL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  LLM_PROXY_BEARER: z.string().min(1),
  // Job transparency (docs/job-transparency-implementation-plan.md): turns on
  // the counted percentage, the document-map endpoint and the live/progress
  // SSE events. Ships OFF -- with it unset the orchestrator behaves exactly
  // as before. Ingestion has its own LIVE_PROGRESS flag (same name).
  LIVE_PROGRESS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Explicit timeout (ms) for the OpenAI SDK client used by chat()/streamChat()/
  // vision() -- previously relied on the SDK's own undocumented 600000ms
  // default AND its default maxRetries:2, which together silently re-ran a
  // whole >10min inference up to 3 times on timeout before giving up (the
  // actual root cause of job a830aa30's ~66min failure, not a missing retry
  // -- see OpenWebUiClient's own maxRetries:0 comment). Same numeric default
  // as before (no behavior change to the timeout itself), now explicit and
  // configurable so it can be tuned without a code change. Sits below
  // ingestion's own _LLM_REQUEST_TIMEOUT_SECONDS (30 min) and this
  // orchestrator's IngestionHttpClient LONG_RUNNING_AGENT (1h), so the
  // innermost hop always fails first with real margin to spare.
  // Also the header and body timeout of the file calls' own dispatcher (OpenWebUiClient.llmAgent): without it Node's fetch cut them at 300 s.
  LLM_REQUEST_TIMEOUT_MS: z.coerce.number().default(600_000),
  // The most model calls one model server is sent at once. The limit itself is measured (llm/server-limiter.ts, adaptive-limit.ts): it
  // starts at one, grows while calls keep the model's solo speed and others wait, and comes down when a call is held up or the server
  // answers 429/503 or a call is cut; calls wait in Redis, shared by the API and the pipeline worker, most urgent first (a structure part,
  // then a study window, then the rest), so their time limits start only when they are sent. 0 (default): no ceiling of its own (16).
  // Set it only to keep the limit lower than what the server can do.
  LLM_SERVER_CONCURRENCY: z.coerce.number().int().min(0).default(0),
  // The whole-document primer (the first long step of a SURVEY job) may take this long in total (upload, processing, reading)
  // before the job carries on without it. 0 = no limit (the behaviour before this existed). Kept well under
  // LLM_REQUEST_TIMEOUT_MS and below the ~300 s cut production puts on an upstream call.
  PRIMER_BUDGET_SECONDS: z.coerce.number().min(0).default(180),
  // How often the step publishes a progress line with the elapsed time while a part of it runs.
  PRIMER_HEARTBEAT_SECONDS: z.coerce.number().min(1).default(10),
  // After a primer timeout the same document and model skip the step for this long, so a re-run does not wait the whole budget
  // again. 0 = never remembered.
  PRIMER_SKIP_MEMORY_SECONDS: z.coerce.number().min(0).default(3600),
  EMBED_TRANSPORT: z.enum(['ollama', 'openai']).default('ollama'),
  EMBED_BASE_URL: z.string().optional(),
  EMBED_MODEL: z.string().min(1),
  // Redact e-mail addresses and links from the text before it is embedded. On by default; set to false when the embedding connection is the
  // only thing that sees the text (a local Open WebUI): the placeholder every redacted item shares makes unrelated items look alike.
  EMBED_REDACT: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Optional, older: user ids (exact) that are always administrators. Administrators are picked in the app (modules/admins/admin.service.ts);
  // nobody needs to be listed here (owner 2026-12-18: no people in deployment files).
  REQ2ADO_ADMIN_USER_IDS: z.string().optional(),
  // The organisation knowledge base beside each user's own (modules/kb/kb-scope.ts). Off (the default): only each user's own, as before.
  // Must match ingestion's ORG_KB_ENABLED.
  ORG_KB_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Optional, older: emails (any case) that are always administrators, the same role as above (AdminService).
  REQ2ADO_KB_ADMIN_EMAILS: z.string().optional(),
  EMBED_PATH: z.string().default('/api/embed'),
  // Embedding request-size limits (modules/llm/embed-batching.ts). Unset: the limits come from the model-family table, then
  // from what the upstream's rejections taught the client. Set only to pin a deployment whose limits differ from its family.
  EMBED_MAX_INPUTS_PER_REQUEST: z.coerce.number().int().positive().optional(),
  EMBED_MAX_TOKENS_PER_REQUEST: z.coerce.number().int().positive().optional(),
  // Path of the OpenAI-style embeddings route behind Open WebUI when EMBED_TRANSPORT=openai. Open WebUI 0.8.x serves this
  // legacy passthrough; from 0.9.0 it needs ENABLE_OPENAI_API_PASSTHROUGH. The client falls back to the documented routes
  // when this one is not served.
  EMBED_OPENAI_PATH: z.string().default('/openai/embeddings').transform((v) => withLeadingSlash(v.trim())),
  // Routes tried, in order, after EMBED_OPENAI_PATH when Open WebUI refuses it (passthrough disabled, not found, or an HTML
  // catch-all). Comma separated; an empty string disables the fallback.
  EMBED_OPENAI_FALLBACK_ROUTES: z
    .string()
    .default('/api/v1/embeddings,/api/embeddings')
    .transform((v) => [...new Set(v.split(',').map((r) => r.trim()).filter((r) => r.length > 0).map(withLeadingSlash))]),
  // Same "raw Ollama vs Open WebUI proxy" path distinction EMBED_PATH
  // already exists for -- Open WebUI does not expose a bare /api/show at
  // all (405 Method Not Allowed, confirmed live), only /ollama/api/show
  // (its own Ollama-native-API proxy prefix). Default assumes a direct
  // Ollama backend (this codebase's original target); set to
  // /ollama/api/show when LLM_BASE_URL points at Open WebUI instead.
  SHOW_PATH: z.string().default('/api/show'),
  // Open WebUI's native file-upload + processing-status endpoints, used by
  // OpenWebUiClient.uploadFile/pollFileProcessed/deleteFile for the
  // whole-document AI context primer (Phase 6). FILES_STATUS_PATH is a base
  // path -- callers append `/${id}/process/status` or `/${id}` themselves,
  // same "base + suffix" shape SHOW_PATH's own comment already documents for
  // the raw-Ollama-vs-Open-WebUI-proxy distinction.
  FILES_UPLOAD_PATH: z.string().default('/api/v1/files/'),
  FILES_STATUS_PATH: z.string().default('/api/v1/files'),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().default(25),
  // Comma-separated candidate field ref names tried, in order, for the
  // Customer ID custom field (see JobsService.resolveCustomerIdField).
  // Previously hardcoded to a fixed 3-name list with no way to add an
  // org-specific field name without a code change. Unset keeps the exact
  // previous default list.
  CUSTOMER_ID_FIELD_CANDIDATES: z.string().optional(),
  // Same override mechanism as CUSTOMER_ID_FIELD_CANDIDATES above, for the
  // picklist-constrained requirement-classification field (see
  // JobsService.resolveRequirementTypeField). Unset keeps the exact
  // previous default list (Microsoft.VSTS.CMMI.RequirementType, then
  // Custom.Requirement_Type).
  REQUIREMENT_TYPE_FIELD_CANDIDATES: z.string().optional(),
  // Optional override list for Requirement Discipline field ref names
  // (defaults to Microsoft.VSTS.Common.Discipline, etc.).
  DISCIPLINE_FIELD_CANDIDATES: z.string().optional(),
  // Tesseract OCR language pack(s) for scanned-PDF OCR fallback (NEW-04),
  // forwarded to ingestion's /ingest?languages=... (e.g. 'heb+eng' for a
  // deployment whose documents mix Hebrew and English). Previously this
  // path was fully built and tested ingestion-side but never reachable
  // from a real job -- the orchestrator never set this query param at all.
  // Unset means "don't send it," so ingestion's own 'eng' default governs,
  // unchanged from before this config existed.
  OCR_LANGUAGES: z.string().optional(),
  // Bounded concurrency for confirm()'s work-item create/link calls --
  // previously fully sequential (one ADO round-trip at a time), meaning a
  // tree of hundreds of nodes took ~2N serial round-trips with no way to
  // speed it up. Default matches mcp-ado-server's own ADO_CONCURRENCY.
  CONFIRM_WRITE_CONCURRENCY: z.coerce.number().default(8),
  // StaleJobWatchdogService's poll interval and staleness threshold -- a
  // pending/running job with no JobEvent activity for longer than the
  // threshold gets auto-cancelled (see that service's own doc comment for
  // why). Threshold default (60 min) sits comfortably above the single-call
  // LLM timeout (_LLM_REQUEST_TIMEOUT_SECONDS, ingestion-side, 30 min) so it
  // never fires on a legitimately slow-but-alive call.
  STALE_JOB_CHECK_INTERVAL_MS: z.coerce.number().default(5 * 60_000),
  STALE_JOB_THRESHOLD_MS: z.coerce.number().default(60 * 60_000),
  // JobRetentionService's poll interval and age threshold -- a job in a
  // TERMINAL, no-longer-actionable state (succeeded/failed/rejected/
  // cancelled) older than the threshold (by createdAt -- the only
  // timestamp every job row reliably has; completedAt is succeeded-only)
  // gets permanently deleted along with its cascade children. Never
  // touches pending/running (always active) or diff_ready (still awaiting
  // a real confirm/reject decision) regardless of age. Deliberately
  // excludes IdempotencyMapping/the dedup vector store -- those exist to
  // prevent duplicate ADO writes indefinitely; age-pruning them would let
  // the same content get recreated as a duplicate later.
  JOB_RETENTION_CHECK_INTERVAL_MS: z.coerce.number().default(6 * 60 * 60_000),
  JOB_RETENTION_MAX_AGE_MS: z.coerce.number().default(2 * 24 * 60 * 60_000),
  // diff_ready jobs older than this lose only their figure images
  // (JobFigureFile bytes); the job row is kept. 30 days matches the
  // result-cache lifetime in result-cache.ts.
  JOB_FIGURE_RETENTION_MAX_AGE_MS: z.coerce.number().default(2_592_000_000),
  // How long the duplicate decision log (why an item was skipped: both texts, the score, the verdict) is kept, in ms. Text only, no files. 30 days.
  DEDUP_DECISION_LOG_RETENTION_MS: z.coerce.number().int().positive().default(30 * 24 * 60 * 60_000),
  // How many BullMQ pipeline jobs pipeline-worker.main.ts processes
  // concurrently -- previously unset (bullmq's own implicit default is 1),
  // a real horizontal-scaling throughput blocker even before considering
  // running multiple worker replicas. Default of 4 balances SURVEY jobs'
  // real CPU/memory cost (OCR, LLM proxy round-trips) against not leaving
  // real concurrency on the table for the common case of several BASELINE
  // jobs queued at once.
  PIPELINE_WORKER_CONCURRENCY: z.coerce.number().default(4),
  // BE-016: Writes run in the write worker, on their own queue, this many at once (never behind a long reading).
  WRITE_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  INGESTION_BASE_URL: z.string().min(1).default('http://localhost:8000'),
  // Outermost timeout (ms) in the SURVEY call ladder (orchestrator ->
  // ingestion -> ingestion's own /llm/chat proxy -> the LLM backend) --
  // see IngestionHttpClient's own doc comment. Deliberately the widest of
  // the three, so an inner layer's timeout always fires first. Same
  // numeric default as before this was configurable (no behavior change).
  INGESTION_REQUEST_TIMEOUT_MS: z.coerce.number().default(3_600_000),
  // A SURVEY run's /level is streamed (heartbeat lines while it works), so its limits are about SILENCE and a total guard, not one
  // request timer: no byte for INGESTION_IDLE_TIMEOUT_MS means ingestion is gone; LEVEL_MAX_DURATION_MS stops a run that never
  // ends (closing the connection cancels it in ingestion). Jobs that are making progress are no longer cut at INGESTION_REQUEST_TIMEOUT_MS.
  INGESTION_IDLE_TIMEOUT_MS: z.coerce.number().default(5 * 60_000),
  LEVEL_MAX_DURATION_MS: z.coerce.number().default(3 * 60 * 60_000),
  // Unset in production topology (frontend served same-origin behind nginx,
  // per docs/architecture.md — never actually built, see docker-compose.yml's
  // commented-out frontend service). Set for local dev, where Vite serves the
  // frontend on its own origin/port (5173) against this API (3001).
  CORS_ORIGIN: z.string().optional(),
  // Encrypts every row in ExternalCredential (ADO PAT, SharePoint token,
  // LLM key) -- see credential-vault.service.ts. Required: there is no
  // meaningful default for a secret-encryption key, and running with a
  // hardcoded/well-known key would defeat the vault's whole purpose.
  CREDENTIAL_ENC_KEY: z.string().min(1),
  // Optional: the previous value of CREDENTIAL_ENC_KEY, kept for one
  // rotation cycle. CredentialVaultService.get() falls back to this key on
  // a current-key decrypt failure and lazily re-encrypts under the current
  // key -- rotating CREDENTIAL_ENC_KEY never requires a big-bang migration
  // or invalidates every stored credential at once.
  CREDENTIAL_ENC_KEY_PREVIOUS: z.string().optional(),
  // NEW-05 batch/folder ingestion (BatchService.pumpOnce) -- global cap on
  // batch-originated SURVEY jobs concurrently in 'pending'|'running' across
  // ALL batches (the scarce resource, one real LLM generation slot in this
  // deployment's backend, is global, not per-batch). BASELINE files in a
  // batch are never throttled -- they have no LLM cost. Deliberately small:
  // enqueueing every SURVEY file in a large batch at once would make each
  // one individually crawl toward INGESTION_REQUEST_TIMEOUT_MS with zero
  // isolation between them (see docs/survey-performance.md).
  BATCH_SURVEY_CONCURRENCY: z.coerce.number().default(2),
  // BatchPumpService's poll interval -- how often queued JobBatchFile rows
  // get another look for a free slot.
  BATCH_PUMP_INTERVAL_MS: z.coerce.number().default(10_000),
  // Hard ceiling on files accepted in a single POST /batches submission.
  MAX_BATCH_FILES: z.coerce.number().default(25),
  // A JobBatchFile stuck in 'submitting' (the optimistic pre-submit claim)
  // longer than this is reclaimed back to 'queued' by the next pump tick --
  // covers a crash between the claim and the real JobsService.submit()
  // call. Comfortably above one submit() call's real cost (file read +
  // one Postgres write), well below BATCH_PUMP_INTERVAL_MS's own
  // many-tick horizon.
  BATCH_SUBMIT_STUCK_MS: z.coerce.number().default(5 * 60_000),
  // Knowledge-base batch ingest (KbIngestRunner): how often it looks for a file that is ready, how long one file may take
  // before the attempt is given up on (large decks with many figures can run long), and how many attempts a file gets
  // before a transient failure becomes final.
  KB_INGEST_TICK_MS: z.coerce.number().default(2_000),
  KB_INGEST_ITEM_TIMEOUT_MS: z.coerce.number().default(30 * 60_000),
  KB_INGEST_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
  // How long a finished knowledge-base batch is kept (its per-file outcomes feed the ingestion report), then forgotten. The
  // documents it added are not affected.
  KB_INGEST_RETENTION_MS: z.coerce.number().default(30 * 24 * 60 * 60_000),
});

export type AppConfig = z.infer<typeof configSchema>;
