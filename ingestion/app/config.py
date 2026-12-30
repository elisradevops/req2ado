# ingestion/app/config.py
from __future__ import annotations

from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Ingestion's own config surface — did not exist before this phase.
    ORCHESTRATOR_URL/LLM_PROXY_BEARER let ingestion call BACK into the
    orchestrator's /llm/chat and /llm/embed proxies (never any LLM endpoint
    directly — same 'backend proxy, redact-first' boundary every real client
    in ingestion/app/survey and ingestion/app/dedup already documents in its
    own docstring). CHROMA_PERSIST_PATH has no default in ChromaVectorStore
    itself (its constructor requires a path) — this is where that path
    actually comes from at runtime."""

    orchestrator_url: str = "http://localhost:3001"
    # Required: sent to the orchestrator, and demanded from it (app/main.py). Empty stops the service at start.
    llm_proxy_bearer: str = ""
    # Off by default. When on, error responses and chat error events also carry
    # a Python traceback so the UI's error-details dialog can show it. Keep off
    # in production: tracebacks expose internal paths and code structure.
    expose_error_details: bool = False
    # DUPLICATED, deliberately, from the orchestrator's own EMBED_MODEL
    # config (orchestrator/src/config/config.schema.ts) — the /llm/embed
    # proxy response carries only raw vectors, no model identifier, and
    # adding one would be a cross-service HTTP contract change. Both
    # services read the SAME env var name out of the same shared
    # environment (docker-compose `env_file: .env`, which .env.template
    # already declares EMBED_MODEL in; k8s `envFrom: configMapRef:
    # req2ado-config`, which 01-configmap.yaml already sets), so at runtime
    # they cannot disagree unless someone wires the var to only one service.
    # Same deliberate-duplication rationale as max_upload_size_mb below;
    # unlike that one, this pair has a mechanical drift guard —
    # ingestion/tests/test_embed_model_drift.py.
    #
    # Consumed by dedup/vector_store.py and kb/kb_vector_store.py to stamp
    # the embed model into every Chroma collection name, so swapping the
    # embed model can never silently compare new query vectors against
    # vectors that some OTHER model produced. Default matches the value
    # k8s/01-configmap.yaml ships.
    embed_model: str = "nomic-embed-text"
    chroma_persist_path: str = "./.req2ado/vectors"
    # Local chromadb.PersistentClient (default, unchanged from before this
    # option existed) does not survive horizontal scaling -- each ingestion
    # replica would hold an independent, incomplete corpus copy. Set to
    # "http" (plus chroma_host/chroma_port) to instead connect to a real,
    # shared Chroma server via chromadb.HttpClient, making ingestion
    # genuinely stateless and horizontally scalable.
    chroma_mode: str = "embedded"
    chroma_host: str = "localhost"
    chroma_port: int = 8000
    # /ingest previously read the whole upload into memory with no size
    # guard of its own -- the orchestrator's own upload-size check happens
    # before it forwards a file here, but this endpoint is independently
    # reachable and had no protection if called directly. Mirrors
    # orchestrator's MAX_UPLOAD_SIZE_MB (env var, same name, same default).
    max_upload_size_mb: int = 25
    # No SharePoint token here: each user's own comes with every request from the orchestrator (owner finding, 2026-11-26). The former
    # SHAREPOINT_TOKEN / GRAPH_TOKEN variables are ignored.
    graph_base_url: str = "https://graph.microsoft.com/v1.0"
    redis_url: str = "redis://localhost:6379"
    # Middle rung of the SURVEY call ladder (orchestrator -> ingestion ->
    # this -> the LLM backend) -- see orchestrator_llm_client.py's own doc
    # comment. Deliberately narrower than the orchestrator's own
    # INGESTION_REQUEST_TIMEOUT_MS (1h) so this layer reports a stuck LLM
    # call first, with real margin to the outer layer's own ceiling. Same
    # numeric default as before this was configurable (no behavior change).
    llm_request_timeout_seconds: float = 1800.0
    # How the keyed passes (synthesis, title/tag, parent summary, scoring,
    # authoring, figure/table mapping, KB relevance -- every call that answers
    # "one entry per id") ask for structured output.
    #   "none"       -- send no strict schema; the prompt states the output
    #                   shape and the tolerant parser + omission recovery do the
    #                   rest. Valid on every provider. DEFAULT.
    #   "legacy_map" -- the original open `additionalProperties` map schema. NOT
    #                   valid strict JSON Schema on Anthropic or OpenAI/Azure
    #                   (it collapses to `{}` on Claude via Azure AI, a 400 on
    #                   OpenAI strict); kept only for backends that rely on it.
    #   "array"      -- a FIXED array-of-entries schema ({"items":[{"id": ..., <fields>}]}):
    #                   constant size at any number of ids, so it stays under every
    #                   provider's grammar/size limits and is cacheable. TARGET for all
    #                   passes; only passes that have been migrated honour it (see
    #                   app.survey.keyed_calls) -- the rest behave as "none".
    keyed_schema_mode: Literal["none", "legacy_map", "array"] = "none"
    # Quality-check answers: a fixed shape (one entry per question), on one line, no repeat penalty (owner, 2026-12-28). About 2.4x faster
    # on qwen3.6:35b, where 32 of 315 pass results differed from the long form. COMPACT_CHECKS=false restores the long form.
    compact_checks: bool = True
    # Comma-separated pass names forced to "array" regardless of keyed_schema_mode, so a
    # deployment can enable ONE pass at a time and roll back with a config change only
    # (KEYED_SCHEMA_PASSES=title_tag). Unknown names are ignored. Pass names: title_tag, synthesis,
    # parent_summary, kb_relevance, author_content, figure_table_mapping, scoring.
    keyed_schema_passes: str = ""
    # Per-model sizing overrides, as JSON: {"<model name>": {"context_budget_tokens": 150000, "branch_cap": 100000,
    # "supports_tools": true, "max_output_tokens": 16384}} (any subset of the keys). Matched on the model name as sent
    # or with a provider prefix and date suffix removed, case-insensitively. Beats every other source, so a model
    # that is mis-sized or newly released can be fixed without a deploy.
    model_profiles: str = ""
    # Whether a model's own reported tool-calling support (the proxy's model info) turns on the knowledge-base
    # agentic path for models that are not already known to handle it. Off until the tool-call probe has passed
    # on the deployment's proxy; flip it on with config, no deploy.
    tools_from_model_info: bool = False
    # Whether the knowledge-base agentic path (tool calling) is turned on for models recognised by family (Claude,
    # GPT-4.x/5.x/6, gpt-oss) that are not already known to handle it. The proxy in front of the models may publish no
    # capability metadata at all (Open WebUI), so the documented families are the source. Off until a job on one such
    # model has run the agentic path cleanly; flip it on with config, no deploy.
    tools_for_known_families: bool = False
    # Confirmed real bug: this was hardcoded to 300s while the orchestrator's
    # own LLM_REQUEST_TIMEOUT_MS defaults to 600s (600_000ms) -- a vision
    # call that would have succeeded between 300-600s got aborted here
    # first, permanently dropping that figure's caption (sequential
    # captioning + zero retry by design means this compounds at scale). 590s
    # is deliberately just under the orchestrator's 600s default so THIS
    # layer times out first with an honest "vision call gave up" signal,
    # rather than the orchestrator's own timeout firing and surfacing a
    # generic connection reset instead. If either this value or the
    # orchestrator's LLM_REQUEST_TIMEOUT_MS changes, reconsider the other --
    # they're meant to stay in that relative order.
    vision_request_timeout_seconds: float = 590.0
    # One figure's whole time budget, retries included. A figure that times out is NOT sent again (a slow model is slow
    # again, and the abandoned first call keeps the backend busy, so the second queues behind it): before this, one figure
    # could cost 2 x vision_request_timeout_seconds (~20 minutes) and a 36-figure document stalled on figure 1. Each call's
    # timeout is the budget still left, and a 5xx/429 is retried only if the wait fits. Kept under the ~300 s cut production
    # puts on an upstream call. 0 switches the budget off (the previous behaviour: 590 s calls, one retry after a timeout).
    vision_figure_budget_seconds: float = 240.0
    # How many figures may be captioned concurrently by /ingest's post-parse
    # captioning pass. Vision captioning used to run fully inline during the
    # document walk -- one network round-trip per figure, strictly in
    # document order -- so a 39-figure document performed 39 sequential
    # vision calls, each with up to vision_request_timeout_seconds above to
    # spend. Its own dial, separate from survey_branch_concurrency/
    # survey_chunk_concurrency: this is a different model behind a different
    # client (_vision_client -- the job's own model), whose backend capacity is
    # an independent operational fact, and it runs in /ingest rather than
    # /level so it never overlaps with either of those.
    #
    # Default of 1 preserves the exact previous behavior (no
    # ThreadPoolExecutor is constructed at all at 1) and carries the SAME
    # operator caveat survey_branch_concurrency's own comment below spells
    # out in full: this is req2ado's own client-side fan-out, not a request
    # for more backend capacity. Raising it only helps if the configured
    # vision backend can genuinely serve more than one generation at a time;
    # on a shared backend, raise it only in coordination with whoever
    # operates that backend's own concurrency limit.
    vision_caption_concurrency: int = 1
    # No logging config existed anywhere in this service before -- whatever
    # uvicorn's own defaults produced. Named so it's configurable without a
    # code change per deployment (e.g. DEBUG locally, INFO/WARNING in prod).
    log_level: str = "INFO"
    # GRADING_TRACE: one INFO line per graded condition with parts and one per item on the "app.grading_trace" logger (ids, verdicts, the
    # deciding rule, per-part flags; no item text or quotes). Off by default; on while prompt v5 is tested live (owner, 2026-12-17).
    grading_trace: bool = False
    # SURVEY's per-branch analysis loop (build_survey_tree) was fully
    # sequential -- one branch's analyze_section/title-tag/synthesis calls
    # complete before the next branch starts, even though branches are
    # independent (no branch reads another's output). Default of 1
    # preserves that exact behavior (zero risk, zero deployment
    # coordination needed) -- this is a real dial, not a free lunch: it
    # only helps if the configured LLM backend can actually SERVE more than
    # one generation concurrently. A local single-GPU Ollama instance
    # started with default settings (llama-server's own default is
    # `-np 1`, one parallel slot) gains NOTHING from raising this past 1 --
    # requests just queue backend-side instead of in this loop, and the
    # added complexity is pure waste. In a real multi-tenant deployment
    # (e.g. a shared Open WebUI/Ollama cluster already serving 100+ human
    # users' own chats), raise this ONLY in coordination with whoever
    # operates that backend's own concurrency limit (OLLAMA_NUM_PARALLEL or
    # equivalent) -- this is req2ado's own client-side fan-out, not a
    # request for more backend capacity than already exists; setting it
    # higher than the backend can truly serve concurrently adds queueing
    # delay and connection overhead for every one of those other users
    # without buying this job anything back.
    survey_branch_concurrency: int = 1
    # The chunk-level counterpart to survey_branch_concurrency above, for
    # the five chunked whole-document/whole-subtree LLM enhancement passes
    # (title/tag, requirement-text synthesis, Epic/Feature parent summary,
    # requirement quality scoring, Epic/Feature quality scoring). Each of
    # those splits its work into independent chunks and, before this dial
    # existed, always issued them one at a time -- the dominant wall-clock
    # term on a large document.
    #
    # Separate dial, not a reuse of survey_branch_concurrency, because the
    # two never compound: not one of those five passes runs inside a branch
    # worker (title/tag, synthesis and parent-summary all run inside
    # _detect_deterministic_subtrees' sequential subtree loop, before the
    # branch loop exists; both scoring passes run at whole-document scope
    # after every branch executor has shut down). So an operator can raise
    # this one without also raising branch concurrency, and total in-flight
    # requests is max(this, branch), never the product.
    #
    # Default of 1 preserves the exact previous behavior (no
    # ThreadPoolExecutor is constructed at all at 1) and carries the SAME
    # operator warning survey_branch_concurrency's own comment above spells
    # out in full: this is req2ado's own client-side fan-out, not a request
    # for more backend capacity. A local single-GPU Ollama with default
    # settings (one parallel slot) gains nothing from raising this; on a
    # shared backend, raise it only in coordination with whoever operates
    # that backend's own concurrency limit.
    survey_chunk_concurrency: int = 1
    # How many fixed 20,000-character windows SURVEY's whole-document study (app.leveling.document_study) reads at most; a longer document
    # is studied only up to this cap and the job warns that it was partly read. 1000 pages of prose is about 125 windows.
    survey_study_max_windows: int = Field(default=300, ge=1)
    # The off-switch: false skips the study altogether and acceptance criteria are proposed from the hierarchy alone, without a warning.
    survey_study_enabled: bool = True
    # The model-assisted pre-study (study/model_rules.py): how many times the model is asked about one table or document (a field is kept only when most
    # answers agree; 1 keeps a single answer), and how many tables of one file it is asked about.
    prestudy_votes: int = Field(default=3, ge=1, le=5)
    prestudy_max_tables: int = Field(default=10, ge=1)
    # How many of those asks run at once (the votes of one table or document; never more than the votes). 1 asks them one after another with no
    # thread pool. The same operator caveat as survey_chunk_concurrency: a backend that serves one request at a time only queues them.
    prestudy_vote_concurrency: int = Field(default=3, ge=1, le=5)
    # Self-healing of that study: after this many CONSECUTIVE windows that could not be fully read the study stops reading (the job warns it
    # was partly read); past the soft budget (seconds) it logs a warning and keeps reading, past the hard budget it stops and keeps what it read.
    survey_study_breaker_failures: int = Field(default=5, ge=1)
    survey_study_soft_budget_seconds: float = Field(default=1800, ge=1)
    survey_study_hard_budget_seconds: float = Field(default=2700, ge=1)
    # How long a fully studied window's findings stay in Redis (per user and document) for a re-run or a resume to reuse.
    survey_study_cache_ttl_seconds: int = Field(default=86_400, ge=1)
    # Socket and connect timeout (seconds) of the study's own Redis client: a hung Redis must fail open instead of blocking the study.
    survey_study_redis_timeout_seconds: float = Field(default=3.0, gt=0)
    # Global limit on concurrent model calls of the study (app.leveling.llm_lease_limiter): slots across all jobs, slots one user may hold of
    # them, how long a slot is held before it expires on its own (about twice the ~300 s upstream cut), and how long a call waits for a slot.
    survey_study_global_slots: int = Field(default=8, ge=1)
    survey_study_user_slots: int = Field(default=4, ge=1)
    survey_study_lease_seconds: int = Field(default=600, ge=1)
    survey_study_lease_max_wait_seconds: int = Field(default=120, ge=1)
    # How many windows of that study are read at once (app.leveling.study_runner; the job's own scoring shares the proxy's rate limit, so the
    # study lowers it by one on each 429 it sees), and how many windows ahead of the one being merged may be submitted.
    survey_study_concurrency: int = Field(default=4, ge=1, le=8)
    survey_study_lookahead: int = Field(default=8, ge=1)
    # The Study (app.leveling.study): its time budget is the characters to read x the model's median seconds per 1,000 characters (the
    # last study_timing_samples window calls measured, per model) / survey_study_concurrency, plus one window of slack, at most
    # survey_study_hard_budget_seconds. Until enough calls are measured, study_default_seconds_per_window (a full 20,000-character window) is used.
    study_default_seconds_per_window: float = Field(default=60.0, gt=0)
    # Every window is budgeted at least this long, whatever its size: a model call takes its time even for a few hundred characters (a
    # one-page file once got a budget under a second after fast full windows were measured, and every job's study stopped on its deadline
    # with its call cut off). The budget is a ceiling, so a generous minimum costs nothing when calls are fast.
    study_min_seconds_per_window: float = Field(default=30.0, ge=0)
    # The study's budget is for reading: it starts when the model server's queue sends its first call (app.leveling.study_runner). The wait
    # for that first call is bounded on its own by this, so a queue that never moves still ends the study (stopped_by=queue).
    study_queue_wait_max_seconds: float = Field(default=900.0, gt=0)
    study_timing_samples: int = Field(default=20, ge=1)
    # How long one part of the structure reading is meant to take on its model (parts are sized by the measured speed). Well inside the
    # orchestrator's per-call bound for a structure part (280 s, itself inside the ~300 s cut production's proxy puts on a call), since one
    # model's time per part varies about twofold.
    structure_part_target_seconds: float = Field(default=90.0, gt=0)
    # The acceptance-criteria proposals (app.leveling.acceptance_criteria): how many chunks of requirements are asked at once (2 when no shared
    # limiter is available), the whole step's time budget (chunks not started by then are reported, not asked) and how long one model attempt
    # waits for a limiter slot. Each attempt holds one slot of the limiter above.
    survey_criteria_concurrency: int = Field(default=3, ge=1, le=4)
    survey_criteria_stage_budget_seconds: float = Field(default=3600, ge=1)
    survey_criteria_lease_max_wait_seconds: int = Field(default=120, ge=1)
    # The business-impact drafts (app.leveling.business_impact): run only when the job names the Azure DevOps field they go to; this switch
    # turns the step off everywhere (SURVEY_BUSINESS_IMPACT_ENABLED=false). Concurrency and lease wait are the criteria step's; it has its own
    # time budget.
    survey_business_impact_enabled: bool = True
    survey_business_impact_stage_budget_seconds: float = Field(default=1800, ge=1)
    # Requirement scoring from the user's KB profile (one fixed category list built from every KB document) instead of the
    # single best-matching document's checklist. "False" restores the earlier behaviour (KB_PROFILE_SCORING=false).
    kb_profile_scoring: bool = True
    # The organisation knowledge base beside each user's own (app.kb.scopes). Off: only the user's own is read, as before.
    org_kb_enabled: bool = False
    # The structure engine (owner decision 2026-12-01: the Semantic Structure Engine, SSE, replaces the legacy builders: a model reads the
    # document's sections and requirements once, and code builds the tree from that reading). "sse" (the default) builds every
    # new job from a reading of the document (made inside the job; a reading kept from the wizard's preview needs
    # structure_reading_storage_authorized). Never built by the legacy engine instead. "legacy" is the explicit emergency rollback only.
    structure_engine: Literal["legacy", "sse"] = "sse"
    # Initial activation: the Azure DevOps area paths (prefixes, "Project\\Area", case-insensitive) where SSE applies. A job for
    # any other area path is built by the legacy engine, and the wizard says so before it is submitted. Empty (the default): everywhere.
    # Enforced by the orchestrator at submit (it reads this through GET /structure/status).
    structure_engine_scope: list[str] = Field(default_factory=list)
    # A reading is kept between the preview and the job's submit (app.structure.reading_session): document text, per user, for at most
    # structure_reading_ttl_seconds. Off until the organisation authorises that storage; with it off, no reading is stored: previews and
    # their claim are refused, and jobs read the structure themselves (a job's own reading is never kept).
    structure_reading_storage_authorized: bool = False
    structure_reading_ttl_seconds: int = Field(default=3600, ge=60, le=86_400)
    # The profile's definitions, rules, terms and quality bar lead every prompt that writes an item's title or description
    # (KB_PROFILE_GENERATION=false removes them).
    kb_profile_generation: bool = True
    # Chat shows the model each table of a description as read-only CSV behind a [[TABLE n]] marker and puts the stored table back into any
    # proposal itself (the model never writes a table). Off: the model gets the raw description, as before.
    chat_table_placeholders_enabled: bool = True
    # What a model is sent for a work item's description: plain text with every table as CSV (app.leveling.description_text). Off: the stored
    # HTML as it is. Part of /cache-scope, so results built one way are never served for the other.
    description_text_for_model_enabled: bool = True
    # The model that reads the KB documents into the profile. Empty: the model of the job that first needs it, and from then
    # on the model that built the stored profile, so two models alternating on one KB never rebuild it back and forth.
    kb_profile_model: str = ""
    # How many of the profile build's model calls (every window of every KB document, EXTRACTION_RUNS times) run at once. They were
    # one after another: 732 s in a job when the proxy held half its calls for a minute. The answers are merged in call order, so the
    # profile does not depend on this number (KB_PROFILE_CONCURRENCY=1 is the old sequential build).
    kb_profile_concurrency: int = 3
    # Disconnected root sections are grouped under synthetic topical Epics by clustering their titles by embedding
    # similarity with a fixed rule (same input, same groups, whichever chat model runs the job; the model only names
    # the groups). This is the cosine similarity above which two clusters are merged.
    root_regroup_cosine_threshold: float = 0.75
    # Job transparency (docs/job-transparency-implementation-plan.md). Every
    # capability is its own kill switch and ships OFF: with both false this
    # service behaves byte-identically to before the feature existed.
    #
    # live_progress: counts the document at parse, publishes the document map
    # and exact stage units, and lets the orchestrator compute a counted
    # percentage. Read-only observation; never changes a job's result.
    live_progress: bool = False
    # file_context_in_scoring: With AI review on a spreadsheet, quality scoring is also told what the system is and what its abbreviations
    # mean (app.leveling.file_context). Off until measured to make the findings better.
    file_context_in_scoring: bool = False
    # llm_stream_drafting: stream the large drafting calls so the screen can
    # show items as the model writes them. The streamed text only feeds a
    # display observer -- the returned value still comes from the existing
    # full-text parse, so results are unchanged either way.
    llm_stream_drafting: bool = False
    # llm_stream_progress: with live progress on, every other model call of a job (scoring, trace links, criteria, ...) is streamed
    # too, so the screen can show how far a long call has got (elapsed time and about how many tokens were written). The answer is
    # parsed exactly as the plain call's; a study call stays plain. Off: those calls are plain and report elapsed time only.
    llm_stream_progress: bool = True
    # llm_prompt_cache: send the stable start of each call's user message (knowledge-base text, rubric, fixed vocabularies) as its own
    # text part marked as a prompt-cache breakpoint. The orchestrator forwards the mark only to a Claude model with caching on, and
    # otherwise sends the joined text unchanged. Off: the request is exactly as before.
    llm_prompt_cache: bool = False
    # Longest excerpt of the owner's own document text sent on the live
    # channel, in characters. Bounded so a misconfiguration cannot turn the
    # event bus into a document copy.
    live_excerpt_max_chars: int = Field(default=240, ge=40, le=1000)
    # Upper bound on live frames per job per second (frames are coalesced at
    # the source, so this caps Redis and browser load, not the model).
    live_publish_hz: float = Field(default=4.0, gt=0, le=10)
    # Kill switch for scoring.py's §7 canary/drift probe (the fixed,
    # known-bad sentinel requirement injected into every quality-scoring
    # batch -- see _CANARY_NODE_ID's own module comment). Default on,
    # preserving current behavior, but the live finding that a chunk's score
    # is dominated by neighboring context (byte-identical descriptions in
    # different chunks scored 85 vs 20 at temperature=0, see scoring.py)
    # means the canary's mere presence in the prompt could plausibly anchor
    # or shift real scores -- this lets an operator turn it off without a
    # code deploy if that turns out to matter in production.
    survey_scoring_canary_enabled: bool = True
    # Kill switch for app/loaders/docx_pagination.py's docx->PDF page
    # alignment (see /ingest's own comment for wiring) -- default on, but
    # lets this be disabled without a code deploy if the LibreOffice
    # conversion causes latency or accuracy problems in practice. A failure
    # inside the alignment itself already degrades to `doc` unchanged (see
    # annotate_docx_pages's own try/except) -- this flag skips even
    # ATTEMPTING it, for when the conversion step itself is the problem
    # (e.g. contending on shared LibreOffice profile resources under load).
    docx_page_alignment_enabled: bool = True

    # `logging.basicConfig(level=...)` in app/main.py runs at MODULE IMPORT
    # time -- before the FastAPI app object is even constructed -- and
    # logging matches level NAMES against its uppercase-only `_nameToLevel`
    # table with no case folding in any Python version this package supports.
    # So LOG_LEVEL=info (a completely natural thing for an operator to
    # hand-write) raised `ValueError: Unknown level: 'info'` and crashlooped
    # the pod at boot, before one line of logging config had been applied.
    # Confirmed live by reproducing it directly.
    #
    # Deliberately NOT retyped as `Literal[...]`: that would only convert
    # "lowercase silently works" into "lowercase still crashes, different
    # error message" -- the opposite of the goal. A genuinely unknown level
    # (LOG_LEVEL=nonsense) is still allowed to raise here -- that's a real
    # typo, and failing fast at boot beats silently downgrading to INFO and
    # leaving an operator to wonder why their DEBUG flag did nothing. This is
    # a different intent than env_ignore_empty below (blank means "operator
    # deliberately unset this"), not an inconsistency with it.
    @field_validator("structure_engine", mode="before")
    @classmethod
    def _structure_engine_earlier_name(cls, value: object) -> object:
        """"candidate_c" was the Semantic Structure Engine's working name (owner, 2026-12-13: use its real name). A deployment whose values
        still say so keeps the same engine."""
        return "sse" if isinstance(value, str) and value.strip().lower() == "candidate_c" else value

    @field_validator("log_level", mode="before")
    @classmethod
    def _normalize_log_level(cls, value: object) -> object:
        # isinstance guard rather than a bare .strip().upper(): without it a
        # non-str input raises a raw AttributeError from inside the
        # validator instead of pydantic's own ValidationError.
        if isinstance(value, str):
            return value.strip().upper()
        return value

    # env_ignore_empty: a var PRESENT BUT BLANK in a real .env file
    # (`SURVEY_CHUNK_CONCURRENCY=`, a shape .env.template's own commented-out
    # examples invite) is treated as UNSET and falls back to the field
    # default, instead of being parsed as the empty string and crashing the
    # whole process at import time with a pydantic ValidationError. Every
    # non-str field here is exposed to that -- the concurrency dials
    # (survey_branch_concurrency / survey_chunk_concurrency /
    # vision_caption_concurrency) and the bool kill switches most obviously,
    # since they are the ones an operator is most likely to comment out by
    # emptying rather than deleting.
    model_config = SettingsConfigDict(env_prefix="", env_ignore_empty=True)


settings = Settings()
