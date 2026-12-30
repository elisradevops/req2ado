# ingestion/app/main.py
import asyncio
import hashlib
import io
import json
import logging
import re
import secrets
import tempfile
import threading
import time
from collections.abc import Callable, Sequence
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, NamedTuple, cast

import httpx
import redis
from fastapi import FastAPI, Header, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app import job_cancel
from app.build_fingerprint import code_fingerprint
from app.canonical.model import CanonicalDoc
from app.chat.chat_client import ChatLlmClient
from app.chat.chat_service import run_chat_turn
from app.chat.context_pack import render_context_pack
from app.chat.redis_publisher import RedisChatPublisher
from app.chat.rewrite_check import check_rewrite
from app.config import settings
from app.debug_capture import DebugCapture
from app.dedup.check_for_duplicates import DuplicateCheckResult, check_for_duplicates
from app.dedup.embedding_blend import embed_titles_and_texts
from app.dedup.orchestrator_embed_client import OrchestratorEmbedClient
from app.dedup.vector_store import ChromaVectorStore
from app.dispatch import dispatch_by_extension, tesseract_languages
from app.http_errors import describe_exception, exception_details
from app.kb.browse_service import FolderChildSummary, browse_shared_folder, browse_subfolder
from app.kb.default_rubric import default_profile
from app.kb.explain import basis_for, choose_categories, describe_categories
from app.kb.graph_client import GraphApiError, GraphClient, decode_jwt_expiry_seconds
from app.kb.ingest_service import (
    FolderIngestResult,
    IngestResult,
    ingest_document_from_url,
    ingest_drive_item,
    ingest_folder_child,
    ingest_folder_from_url,
)
from app.kb.kb_vector_store import KbVectorStore
from app.kb.profile import (
    ChromaProfileStore,
    KbProfile,
    category_check_sets,
    ensure_profile,
    profile_is_outdated,
    render_authoring_standard,
    scoring_inputs,
    standard_requires,
)
from app.kb.profile import _key as _profile_key
from app.kb.retrieval import retrieve_context
from app.kb.rubric import (
    RubricOverrides,
    apply_overrides,
    checks_view,
    conditions_view,
    rubric_view,
    validate_overrides,
)
from app.kb.scopes import (
    ActingAs,
    KbConflict,
    TwoScopeKbReader,
    is_org_scope,
    merge_profiles,
    organisation_wordings,
)
from app.language_policy import policy_for_document
from app.level_stream import NDJSON, ndjson_stream
from app.leveling.checks.model import effective_checks
from app.leveling.description_text import description_for_model
from app.leveling.document_grammar import document_code_shape, requirement_coverage
from app.leveling.document_map import publish_document_map
from app.leveling.file_context import scoring_background
from app.leveling.id_hierarchy import rows_from_table
from app.leveling.id_tree_builder import (
    _TITLE_TAG_CHUNK_SIZE,
    _hash_description,
    parent_summary_updates,
    synthesis_updates,
    title_tag_updates,
)
from app.leveling.live_context import live_emitter_scope, ocr_progress_callback
from app.leveling.llm_lease_limiter import LeaseLimiter
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.model_caps import _resolve_caps
from app.leveling.narration_publisher import LevelingProgress, NarrationPublisher, last_known_phase
from app.leveling.parent_choice import choose_parents
from app.leveling.requirement_titles import was_shortened, write_requirement_titles
from app.leveling.rule_builder import verify_tree_against_rules
from app.leveling.scoring import score_single_requirement_text, score_texts_together
from app.leveling.study import (
    Study,
    StudyResultCache,
    StudyTimings,
    build_study,
    orientation_text,
    study_of,
    study_result_version,
)
from app.leveling.study_store import StudyStore
from app.leveling.suggestions import checked_rewrite, checked_summary, write_suggestions
from app.leveling.tree_builder import build_baseline_tree, figure_id_by_block_id
from app.leveling.tree_proof import proof_warnings
from app.loaders.docx_pagination import annotate_docx_pages
from app.loaders.figure_utils import model_written
from app.logging_context import JobIdLogFilter, job_id_scope
from app.quality.criteria_retrieval import CriteriaRetriever
from app.redaction.redactor import redact_canonical_doc
from app.request_identity import (
    KB_ORG_SCOPE_HEADER,
    PRIMER_HEADER,
    USER_ID_HEADER,
    resolve_org_scope,
    resolve_primer_context,
    resolve_user_id,
)
from app.source_excerpt import SourceExcerpt, excerpt_for_span, parse_cached
from app.structure.reading_session import ReadingSessionError, ReadingSessionStore
from app.study.customer_code import (
    customer_code_details,
    propose_customer_code,
    with_proposed_customer_code,
)
from app.study.file_rules import study_tables, table_details
from app.study.model_rules import check_rulebook, document_details, prestudy, prestudy_version
from app.study.reading import file_reading
from app.study.rulebook import (
    FileRulebook,
    customer_code_to_json,
    rulebook_from_json,
    rulebook_to_json,
)
from app.survey.llm_cache import LlmResponseCache
from app.survey.orchestrator_llm_client import OrchestratorLlmClient
from app.vision.emf_converter import convert_vector_image_to_png, sniff_vector_image_extension
from app.vision.figure_storage_client import (
    OrchestratorFigureFileClient,
    compress_figure_for_storage,
)
from app.vision.orchestrator_vision_client import (
    KB_PROMPT_VERSION,
    PROMPT_VERSION,
    OrchestratorVisionClient,
    _strip_degenerate_continuation,
)
from app.workitem.model import IntegrityWarning, WarningKind, WorkItemTree, WorkItemType

logging.basicConfig(
    level=settings.log_level,
    format="%(asctime)s %(levelname)s [job_id=%(job_id)s] %(name)s: %(message)s",
)
# Filter attached to the root logger's HANDLER, not the root logger itself --
# a Logger's own .addFilter() only runs for records IT originates; records
# from child loggers (app.leveling.llm_leveling, etc.) reach the root
# logger's handlers directly via propagation, bypassing the root Logger's
# own filter() call. Handler-level filters run for every record the handler
# processes regardless of which logger it came from. JobIdLogFilter reads
# the current job_id from app.logging_context's contextvar (set via
# job_id_scope() around _build_survey_tree_with_scoring below), falling
# back to "-" for anything logged outside a job's scope.
for _handler in logging.getLogger().handlers:
    _handler.addFilter(JobIdLogFilter())

logger = logging.getLogger(__name__)


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    if not settings.llm_proxy_bearer.strip():
        raise RuntimeError("LLM_PROXY_BEARER is not set: ingestion only answers callers that present it")
    yield
    # Container logs are lost on a pod restart and the k8s events expire
    # quickly, so this single line is the only breadcrumb that the process
    # received a graceful stop (SIGTERM, e.g. a liveness-probe kill) rather
    # than being OOM-killed (which never reaches here).
    logger.warning("ingestion service shutting down (graceful stop signal received)")


app = FastAPI(title="req2ado-ingestion", lifespan=_lifespan)

from app.otel import (  # noqa: E402 -- must instrument after `app` exists, before it serves
    setup_otel,
)

setup_otel(app)


# Stamps each request's start time so the exception handler below can report
# how long a job had actually been running when it failed (elapsed_seconds
# on the job_failed narration event) -- request.state is the standard
# per-request scratch space for exactly this kind of cross-cutting timing,
# not persisted or used anywhere else.
_OPEN_PATHS = frozenset({"/health", "/ready"})  # the kubelet's probes send no header


# Only the orchestrator calls this service, and it already shares LLM_PROXY_BEARER with it for the calls in the other direction.
@app.middleware("http")
async def _require_service_bearer(request: Request, call_next):
    if request.url.path not in _OPEN_PATHS:
        expected = settings.llm_proxy_bearer.strip()
        sent = request.headers.get("authorization", "")
        if not expected or not secrets.compare_digest(sent.encode(), f"Bearer {expected}".encode()):
            return JSONResponse(status_code=401, content={"detail": "missing or invalid service token"})
    return await call_next(request)


@app.middleware("http")
async def _stamp_request_start_time(request: Request, call_next):
    request.state.start_time = time.monotonic()
    return await call_next(request)


# Confirmed real UX gap (user-reported): with no handler registered here,
# Starlette's own default (debug=False, uvicorn's default) swallows any
# unhandled exception into a bare '{"detail": "Internal Server Error"}' --
# every real root cause (a malformed-JSON LLM response, a downstream ADO/KB
# error, anything else /level or any other route can raise) was silently
# discarded before the orchestrator's ingestion-http.client.ts even saw it,
# so a failed job's audit trail only ever showed "Ingestion /level request
# failed: 500" -- accurate but useless for a reviewer trying to understand
# what actually went wrong. These two handlers make the real exception
# message reach the response body (and, via ingestion-http.client.ts's own
# fix, the job's audit entry) for every route, present and future, without
# having to wrap each one individually.
#
# ValueError specifically means "an upstream dependency (the LLM) produced
# something this service couldn't use" everywhere it's raised in this
# codebase (see orchestrator_llm_client.py's _parse_json_object) -- a
# genuine upstream-failure signal, so 502 Bad Gateway is the semantically
# correct status; anything else is a real internal bug, reported as 500.
# Real gap this closes (confirmed live: a real job's httpx.ReadTimeout
# during quality scoring): the response body above already carries the
# real exception message, but that only ever reaches a flattened one-line
# AuditEntry ("Pipeline failed: Ingestion /level request failed: timed
# out") -- no phase, no elapsed time, no real exception TYPE. Publishing a
# job_failed narration event here (same publish()/Redis/JobEvent-
# persistence path every other phase already uses) durably captures that
# structured context for free, keyed off whatever job_id this request
# carries (both /level and /ingest take it as a query param -- any other
# route simply has no job_id to report against, a no-op).
def _publish_job_failed(request: Request, exc: Exception) -> None:
    job_id = request.query_params.get("job_id")
    if not job_id:
        return
    start_time = getattr(request.state, "start_time", None)
    elapsed_seconds = time.monotonic() - start_time if start_time is not None else None
    try:
        NarrationPublisher(_narration_redis, job_id).publish(
            LevelingProgress(
                phase="job_failed",
                branch_index=None,
                branch_count=0,
                blocks_done=0,
                blocks_total=0,
                kb_grounded=False,
                kb_citations=[],
                error_type=type(exc).__name__,
                error_message=describe_exception(exc),
                elapsed_seconds=elapsed_seconds,
                last_phase=last_known_phase(job_id),
            )
        )
    except Exception:  # noqa: BLE001 - this enrichment must never mask the real error response
        logger.exception("Failed to publish job_failed narration for job %s", job_id)


@app.exception_handler(ValueError)
async def _value_error_handler(request: Request, exc: ValueError) -> JSONResponse:
    # request.url (not request.url.path) -- /level's job_id arrives as a
    # query param, which .path silently drops from this log line.
    logger.exception("Unhandled ValueError in %s", request.url)
    _publish_job_failed(request, exc)
    return JSONResponse(
        status_code=502,
        content={
            "detail": describe_exception(exc),
            **exception_details(exc, settings.expose_error_details),
        },
    )


@app.exception_handler(Exception)
async def _unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    logger.exception("Unhandled exception in %s", request.url)
    _publish_job_failed(request, exc)
    return JSONResponse(
        status_code=500,
        content={
            "detail": describe_exception(exc),
            **exception_details(exc, settings.expose_error_details),
        },
    )


# settings.chroma_mode="embedded" (default, unset = same behavior as
# before this option existed) means a local PersistentClient -- does NOT
# survive horizontal scaling, each ingestion instance gets an independent,
# incomplete corpus copy. Set chroma_mode="http" (+ chroma_host/chroma_port)
# to connect to a real, shared Chroma server instead, making ingestion
# genuinely stateless and safe to run as multiple replicas. Same reasoning
# applies to _kb_vector_store below (KB corpus, not dedup corpus).
_embed_client = OrchestratorEmbedClient(settings.orchestrator_url, settings.llm_proxy_bearer)
_vector_store = ChromaVectorStore(
    settings.chroma_persist_path,
    mode=settings.chroma_mode,
    host=settings.chroma_host,
    port=settings.chroma_port,
)
_kb_vector_store = KbVectorStore(
    settings.chroma_persist_path,
    mode=settings.chroma_mode,
    host=settings.chroma_host,
    port=settings.chroma_port,
)
# The per-user KB profile (what the whole knowledge base says about defining, writing and judging work items), stored
# beside the user's KB chunks.
_kb_profile_store = ChromaProfileStore(_kb_vector_store)


def _overrides_of(user_id: str) -> RubricOverrides:
    try:
        return _kb_profile_store.get_overrides(user_id)
    except Exception:  # noqa: BLE001 -- a pin that cannot be read must not fail a job: the rubric is then the model's own
        logger.warning(
            "The user's rubric overrides could not be read; using the rubric without them",
            exc_info=True,
        )
        return RubricOverrides()


def _effective_rubric(user_id: str, base: KbProfile) -> KbProfile:
    """The base rubric with the user's pins and removals applied; the built-in default if nothing is left."""
    effective = apply_overrides(base, _overrides_of(user_id))
    return effective if effective.categories else default_profile()


def _kb_reader(org_scope: str | None):
    """What scoring, chat and the rewrite check read the knowledge base through: both the user's and the organisation's when the
    organisation's is on and named (app.kb.scopes.TwoScopeKbReader), else the user's own store, exactly as before."""
    if settings.org_kb_enabled and is_org_scope(org_scope):
        return TwoScopeKbReader(_kb_vector_store, org_scope)
    return _kb_vector_store


def _document_conflicts(user_id: str, org_scope: str | None) -> list[KbConflict]:
    """The user's own documents the organisation's knowledge base holds too (only the organisation's copy is read): reported like every
    other conflict. Never fails the caller: the list only informs."""
    reader = _kb_reader(org_scope)
    if not isinstance(reader, TwoScopeKbReader):
        return []
    try:
        return reader.document_conflicts(user_id)
    except Exception:  # noqa: BLE001 -- a notice must never fail a job or the knowledge-base page
        logger.warning("Could not compare the user's documents with the organisation's", exc_info=True)
        return []


def kb_conflicts_warning(conflicts: list[KbConflict]) -> IntegrityWarning:
    """The job's notice that the organisation's knowledge base overrode some of the user's own, with each entry and both values."""
    count = len(conflicts)
    return IntegrityWarning.make(
        WarningKind.KB_CONFLICTS_WITH_ORGANISATION,
        f"{count} of your knowledge-base entries {'was' if count == 1 else 'were'} overridden by the organisation's.",
        detail={"conflicts": [c.model_dump() for c in conflicts]},
    )


def _org_rubric(org_scope: str | None) -> tuple[KbProfile, RubricOverrides] | None:
    """The organisation's stored rubric and its administrators' pins and removals, when the organisation knowledge base is on, the
    orchestrator named the organisation and it has a profile with categories. Never built here: a job must not build the organisation's
    profile with its own user's model connection (the orchestrator has it built with an administrator's when the organisation's changes)."""
    if not settings.org_kb_enabled or not is_org_scope(org_scope):
        return None
    try:
        stored = _kb_profile_store.get(org_scope)
    except Exception:  # noqa: BLE001 -- the organisation's rubric sharpens scoring; it must never fail a job
        logger.warning("The organisation's KB profile could not be read; scoring with the user's own", exc_info=True)
        return None
    if stored is None or not stored.categories:
        return None
    return stored, _overrides_of(org_scope)


def _merged_with_org(
    user_id: str,
    personal: KbProfile | None,
    org: tuple[KbProfile, RubricOverrides],
    conflicts_out: list[KbConflict] | None,
) -> KbProfile:
    """The organisation's rubric with the user's own added (app.kb.scopes.merge_profiles); what it overrode goes to `conflicts_out`."""
    own = personal if personal is not None and personal.source == "kb" else None
    merged, conflicts = merge_profiles(org[0], org[1], own, _overrides_of(user_id))
    if conflicts_out is not None:
        conflicts_out.extend(conflicts)
    return merged if merged.categories else default_profile()


def _profile_for_job(
    user_id: str | None,
    job_model: str | None,
    org_scope: str | None = None,
    conflicts_out: list[KbConflict] | None = None,
) -> KbProfile | None:
    """The rubric this job is scored with: the user's KB profile, built when stale (pinned to the configured model, else to the model that
    built the stored one), with their pins and removals; with no KB or a KB that yields no categories, the built-in default rubric. None only
    without a user or with profile scoring switched off (scoring then behaves as it did before rubrics).

    With the organisation's knowledge base (`org_scope`, app.kb.scopes) its rubric is the base and the user's is added to it; what of the
    user's it overrode is appended to `conflicts_out`.

    `degraded` is set on the result when the job did not get the rubric it should have (the build failed or came back incomplete): it is then
    the last good stored rubric of the user, or the built-in one if nothing is stored. Such a result must not be cached as if it were the user's."""
    if not user_id or not settings.kb_profile_scoring:
        return None
    org = _org_rubric(org_scope)

    def finish(personal: KbProfile | None) -> KbProfile:
        if org is not None:
            return _merged_with_org(user_id, personal, org, conflicts_out)
        return _effective_rubric(
            user_id, personal if personal is not None and personal.categories else default_profile()
        )

    stored: KbProfile | None = None
    try:
        stored = _kb_profile_store.get(user_id)
        model = settings.kb_profile_model or (stored.built_with if stored else None) or job_model
        if not model:
            return finish(None)
        profile = ensure_profile(
            user_id, _kb_vector_store, _kb_profile_store, _make_profile_client(model), model=model
        )
        degraded = False
        if profile is not None and profile.degraded:
            # Half a profile would give this job categories that no later job has: keep the last good one (or the default).
            logger.warning(
                "KB profile build was incomplete; scoring with the last stored profile, if any"
            )
            profile, degraded = stored, True
        effective = finish(profile)
        return effective.model_copy(update={"degraded": True}) if degraded else effective
    except Exception:  # noqa: BLE001 -- the rubric improves scoring; it must never fail a job
        logger.warning(
            "KB profile unavailable for this job; scoring with the last stored rubric, if any",
            exc_info=True,
        )
        return finish(stored).model_copy(update={"degraded": True})


def _stored_profile_or_none(user_id: str | None, org_scope: str | None = None) -> KbProfile | None:
    """The rubric for a chat turn, a rescore, a rewrite check and the cache scope (never built here): the user's stored KB profile, else the
    built-in default rubric; merged into the organisation's when `org_scope` names one (app.kb.scopes). None without a user."""
    if not user_id:
        return None
    try:
        stored = _kb_profile_store.get(user_id)
    except Exception:  # noqa: BLE001 -- the rubric only sharpens a rewrite
        stored = None
    org = _org_rubric(org_scope)
    if org is not None:
        return _merged_with_org(user_id, stored, org, None)
    return _effective_rubric(
        user_id, stored if stored is not None and stored.categories else default_profile()
    )


def _stored_rubric(user_id: str | None, org_scope: str | None) -> KbProfile | None:
    """_stored_profile_or_none with the organisation's merged in only when the caller named one: without it, the call is the one it always was."""
    return _stored_profile_or_none(user_id, org_scope) if org_scope else _stored_profile_or_none(user_id)


def _make_profile_client(model: str) -> OrchestratorLlmClient:
    return OrchestratorLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer, model=model)


# Gemma4 repetition-collapse mitigation (confirmed upstream bug,
# ollama/ollama#15502) -- these are the Gemma4 team's own release-note-
# recommended sampler settings, confirmed in ollama/ollama#15502 to reduce
# degenerate token-repetition on long generations. Applied unconditionally
# to every SURVEY analysis call (see OrchestratorLlmClient's top_k/min_p
# forwarding) -- harmless for any other model/backend that ignores the
# passthrough options field (see LlmChatOptions.topK/minP's own docstring).
_SURVEY_TOP_K = 50
_SURVEY_MIN_P = 0.05

# Module-level singleton, same convention as _embed_client/_vector_store
# above -- no per-job model override needed, /dedup/check has no model
# context of its own (it's called once per diff-tree node, independent of
# any job's own SURVEY model choice). Backs check_for_duplicates.py's
# optional LLM verification pass (DuplicateJudgeClient).
_dedup_judge_client = OrchestratorLlmClient(
    settings.orchestrator_url, settings.llm_proxy_bearer, top_k=_SURVEY_TOP_K, min_p=_SURVEY_MIN_P
)
# Always built: the vision model is no longer a global setting (the
# orchestrator resolves it per call -- the job's own model when /ingest is
# given one, else the user's profile vision/chat model). Whether vision runs
# for a given /ingest request is decided per request (see ingest()'s
# vision_active), not by whether a client exists.
_vision_client = OrchestratorVisionClient(settings.orchestrator_url, settings.llm_proxy_bearer)
# Same bearer/base_url -- storing figure bytes for later ADO attachment
# only ever makes sense alongside real vision-based figure description in
# the first place (see _caption_and_store_one_figure).
_figure_file_client = OrchestratorFigureFileClient(
    settings.orchestrator_url, settings.llm_proxy_bearer
)
# KB quality-checklist extraction (runs ONCE per document, at ingest time --
# see OrchestratorLlmClient.extract_quality_checklist's own docstring for
# the cross-run scoring-determinism problem this fixes). Same always-on
# convention as _embed_client -- no separate opt-in flag, since this is a
# best-effort enhancement (failures are caught and logged, never fail the
# ingest, see ingest_service._store_document) rather than a capability gate
# like vision.
_checklist_client = OrchestratorLlmClient(
    settings.orchestrator_url, settings.llm_proxy_bearer, top_k=_SURVEY_TOP_K, min_p=_SURVEY_MIN_P
)
# Module-level singleton, mirroring _embed_client/_kb_vector_store above:
# RedisChatPublisher.__init__ opens a redis.asyncio connection pool via
# from_url() that is never explicitly closed. Constructing one per request
# (as /chat/{job_id}/{local_id}/turn used to) leaked a pool on every chat
# turn, risking FD/Redis maxclients exhaustion on a long-running process.
_chat_redis_publisher = RedisChatPublisher(settings.redis_url)
# Separate SYNCHRONOUS redis client (not redis.asyncio like the chat
# publisher above) -- build_survey_tree's progress_callback fires from
# inside run_in_threadpool, i.e. on a worker THREAD, not the event loop,
# where an async client can't be awaited without loop gymnastics a plain
# sync call sidesteps. See NarrationPublisher's own docstring.
_narration_redis = redis.Redis.from_url(settings.redis_url)
_study_redis = redis.Redis.from_url(
    settings.redis_url,
    socket_timeout=settings.survey_study_redis_timeout_seconds,
    socket_connect_timeout=settings.survey_study_redis_timeout_seconds,
)
# Same synchronous client, same threadpool-friendliness reasoning as above --
# DebugCapture.capture() is called from inside soft-failure warning paths
# that run on the same worker thread build_survey_tree itself runs on.
_debug_capture = DebugCapture(_narration_redis)
# S11: caches OrchestratorLlmClient's analyze_section/score_requirements_for_
# document calls -- same shared sync
# client as above (fail-open on any Redis error, see LlmResponseCache's own
# docstring), not a separate connection.
_llm_response_cache = LlmResponseCache(_narration_redis)
# Per-user store of the SURVEY document study's fully read windows (re-run / resume; fail-open, see StudyStore's docstring). Its own client,
# with short timeouts, so a hung Redis fails open instead of blocking the study.
_study_store = StudyStore(_study_redis, settings.survey_study_cache_ttl_seconds)
# Global, lease-based limit on the study's concurrent model calls (shared proxy; fail-open, see LeaseLimiter's docstring). Same short-timeout client.
_study_limiter = LeaseLimiter(
    _study_redis,
    settings.survey_study_global_slots,
    settings.survey_study_user_slots,
    settings.survey_study_lease_seconds,
)
# The Study's whole results (per user and document) and the model's measured seconds per window (its time budget); same client, fail-open.
_study_result_cache = StudyResultCache(_study_redis, settings.survey_study_cache_ttl_seconds)
# SSE: the reading between the wizard's preview and the job (app.structure.reading_session), on the same user-scoped Redis.
_reading_sessions = ReadingSessionStore(_study_redis, settings.structure_reading_ttl_seconds)
_study_timings = StudyTimings(_study_redis, settings.study_timing_samples, settings.survey_study_cache_ttl_seconds)
# The structure reading's seconds per 1,000 characters, per model (no user data): sizes its parts by time and says how long the rest takes.
_structure_timings = StudyTimings(
    _study_redis, settings.study_timing_samples, settings.survey_study_cache_ttl_seconds, prefix="structuretime-kchar"
)


def _sniff_image_mime_type(image_bytes: bytes) -> str | None:
    """Magic-byte sniff, not a filename/extension guess -- every
    describe_figure caller only ever has raw bytes (a docx/pptx-embedded
    image, or a standalone image file already opened into memory). Returns
    None for a non-raster format this function doesn't handle (e.g. a
    docx-embedded EMF/WMF vector graphic) -- _describe_figure now attempts a
    real conversion for that case (see emf_converter.py) before falling back
    to the orchestrator's pre-existing image/png default."""
    if image_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if image_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if image_bytes.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if image_bytes.startswith(b"BM"):
        return "image/bmp"
    if image_bytes.startswith(b"RIFF") and image_bytes[8:12] == b"WEBP":
        return "image/webp"
    if image_bytes.startswith((b"II*\x00", b"MM\x00*")):
        return "image/tiff"
    return None


# A week is long enough to cover repeated re-ingestion of the same document
# during review iteration (a real, common flow -- re-run SURVEY after
# tweaking KB documents or destination), short enough that a genuine
# vision-model swap self-heals within a week rather than serving stale
# captions forever.
_FIGURE_CAPTION_CACHE_TTL_SECONDS = 60 * 60 * 24 * 7
# Bumped whenever what the model is SENT for an image changes (not the prompt, which PROMPT_VERSION covers): a verdict cached from an older
# way of preparing the image (a transparent PNG sent as it was) must not outlive the fix for a week. "2": transparency flattened onto white.
_VISION_INPUT_VERSION = "2"


def _figure_caption_cache_key(
    original_image_bytes: bytes,
    document_context: str | None,
    model: str | None = None,
    purpose: Literal["survey", "kb"] = "survey",
) -> str:
    # `purpose` "kb" is the knowledge-base transcription mode (its own prompt, so its own version);
    # "survey" keeps the key shape it always had, so no cached survey caption is invalidated.
    # Keyed on the ORIGINAL bytes handed to _describe_figure, before any
    # EMF/WMF->PNG conversion below -- two callers with byte-identical
    # source images must hit the same cache entry regardless of which
    # conversion path either happened to take. document_context is now part
    # of the key -- see _describe_figure's own comment for why the same
    # image across two different documents can legitimately produce two
    # different significance verdicts once document context is a real
    # input to that judgment. PROMPT_VERSION is also part of the key --
    # see its own docstring in orchestrator_vision_client.py: without this,
    # a prompt wording change (which has happened twice in one real
    # debugging session already) would silently keep serving captions
    # generated under the OLD wording for up to the full 1-week TTL.
    context_hash = hashlib.sha256((document_context or "").encode("utf-8")).hexdigest()[:16]
    # The captioning model is part of the key too: two models can judge the
    # same figure differently, and a caption cached under one must not be
    # served for a job that selected another. None (KB routes, no explicit
    # model) keeps the pre-model key shape.
    model_part = f":{hashlib.sha256(model.encode('utf-8')).hexdigest()[:16]}" if model else ""
    prompt_version = KB_PROMPT_VERSION if purpose == "kb" else PROMPT_VERSION
    return f"figcap:{prompt_version}:{_VISION_INPUT_VERSION}:{hashlib.sha256(original_image_bytes).hexdigest()}:{context_hash}{model_part}"


def _rasterize_for_vision(image_bytes: bytes) -> tuple[bytes, str | None]:
    """Sniffs `image_bytes` and, for a non-raster vector format (most
    commonly a docx/pptx-embedded EMF/WMF metafile), converts it to PNG --
    shared by _describe_figure (vision captioning) AND
    _describe_figure_with_progress's figure-storage call (compress_figure_
    for_storage) below, which previously called Pillow directly on the
    ORIGINAL bytes and silently failed for every vector figure (Pillow has
    no EMF/WMF support -- confirmed real gap: a figure could be captioned
    successfully via this exact conversion yet never become attachable/
    viewable in the review UI, since only the caption path used it). Returns
    the original bytes and a None mime type unchanged when the format is
    already raster or the vector conversion itself fails -- callers must
    treat a None mime type as "use your own format detection/fallback",
    not as an error."""
    mime_type = _sniff_image_mime_type(image_bytes)
    if mime_type is not None:
        return image_bytes, mime_type
    vector_extension = sniff_vector_image_extension(image_bytes)
    if vector_extension is not None:
        converted = convert_vector_image_to_png(image_bytes, vector_extension)
        if converted is not None:
            return converted, "image/png"
    return image_bytes, None


def _flatten_for_vision(image_bytes: bytes, mime_type: str | None) -> tuple[bytes, str | None]:
    """A figure with transparency, composited onto white. Diagrams and table pictures are often drawn in dark ink on a transparent ground; a model
    (or the proxy in front of it) that drops the alpha channel sees that ground as black, and black ink on it is invisible: a table image read as
    empty, a layout drawing judged "not significant". An opaque, unreadable or unknown image is returned as it is."""
    if mime_type is None:
        return image_bytes, mime_type
    try:
        from PIL import Image  # local: only this path needs it

        with Image.open(io.BytesIO(image_bytes)) as image:
            has_alpha = (
                image.mode in ("RGBA", "LA")
                or (image.mode == "P" and "transparency" in image.info)
                or "transparency" in image.info
            )
            if not has_alpha:
                return image_bytes, mime_type
            rgba = image.convert("RGBA")
        ground = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        ground.alpha_composite(rgba)
        out = io.BytesIO()
        ground.convert("RGB").save(out, "PNG")
        return out.getvalue(), "image/png"
    except Exception:  # noqa: BLE001 -- a figure that cannot be flattened is described as it is
        return image_bytes, mime_type


def _describe_figure(
    image_bytes: bytes,
    document_context: str | None = None,
    # Optional out-param: a single-entry dict this function sets
    # caption_status_out["status"] on to "insignificant" or "vision_failed"
    # -- the 2 of its 3 internal outcomes (see this function's own return
    # points below) that collapse to caption=None, so a caller that needs to
    # know WHY (main.py's _describe_figure_with_progress, for
    # Figure.caption_status) can tell them apart without this function's
    # return type changing. Left unset (never a required 3rd positional arg)
    # so every existing 1-arg caller -- every loader passing this function
    # itself as its describe_figure callback (docx_loader.py etc., and the
    # 3 KB-ingestion routes below) -- stays byte-identical.
    #
    # Task 7 reuses this SAME dict for a second, independent key --
    # caption_status_out["title"] -- rather than adding a new parameter:
    # the vision model's short-title fallback for Figure.name, set only
    # when the figure is significant AND the model actually produced one.
    # Callers that don't care about it (every 1-arg caller above) simply
    # never read that key; this function never requires it to be present.
    #
    # Also carries "rasterized_bytes" (bytes, not str -- see this dict's
    # widened type) on a cache MISS only: the same rasterized bytes this
    # function computes below for the vision call itself, so a caller that
    # ALSO needs rasterized bytes afterward (main.py's figure-file storage
    # path) can reuse them instead of paying for a second, redundant
    # rasterization of the same image. Absent on a cache HIT (rasterization
    # never ran) -- that caller must still rasterize its own copy then.
    caption_status_out: dict[str, str | bytes] | None = None,
    user_id: str | None = None,
    # The job's selected model, threaded from /ingest's `vision_model`.
    # None (KB routes) lets the orchestrator use the user's profile model.
    model: str | None = None,
    # "kb" (the three KB-ingestion routes): also transcribe the image's visible text verbatim
    # and return it after the description, so a slide of rules or a diagram of ideas is
    # indexed by its words, not by a 2-4 sentence summary. Its own prompt, cache key and
    # cache entries; "survey" (every other caller) is exactly as before.
    purpose: Literal["survey", "kb"] = "survey",
) -> str | None:
    # SCOPE NOTE (KB ingestion): this function is shared by SURVEY-mode
    # /ingest AND the three KB-ingestion routes below (/kb/ingest-url,
    # /kb/ingest-folder-url, /kb/ingest-item), so KB-indexed documents' figures
    # ALSO go through the vision significance filter -- with
    # document_context=None there, since KB ingestion has no whole-document AI
    # primer. Consequence, stated plainly: a figure the vision model judges
    # insignificant (decorative logo, placeholder block) gets caption=None, so
    # no description or text of it is indexed (its "[FIGURE: none]" placeholder
    # is dropped by the KB chunker, app/kb/chunker.py). This is an accepted
    # side effect of routing every describe_figure caller through one
    # significance-aware implementation, not an original requirement of the
    # content-significance-filtering plan (whose Global Constraints scoped both
    # mechanisms to SURVEY mode) -- documented rather than bypassed because a
    # per-caller bypass flag is a larger, separately-reviewable change.
    #
    # Confirmed real root cause of run-to-run SURVEY node-count variance
    # (74 vs ~120 nodes for the identical document): a figure's caption was
    # previously freshly (re-)sampled on every single job run. Memoizing by
    # the image's own byte hash makes the SAME figure produce the SAME
    # result on every run -- but the cache key must now also depend on
    # document_context, since the SAME image embedded in two DIFFERENT
    # documents can legitimately get two DIFFERENT significance verdicts
    # once document context feeds the judgment (an image byte-identical
    # cache key alone would silently leak document A's verdict onto
    # document B). Fails open on any Redis error in either direction.
    cache_key = _figure_caption_cache_key(image_bytes, document_context, model, purpose)
    try:
        cached = _narration_redis.get(cache_key)
        if cached is not None:
            try:
                cached_obj = json.loads(cached.decode("utf-8"))
                if not cached_obj["significant"] and caption_status_out is not None:
                    caption_status_out["status"] = "insignificant"
                    if cached_obj.get(
                        "reason"
                    ):  # `.get`: an entry written before the reason existed simply has none
                        caption_status_out["reason"] = cached_obj["reason"]
                if not cached_obj["significant"]:
                    return None
                # Applied on read, not just at write time -- see
                # _strip_degenerate_continuation's own docstring for the
                # real bug this closes. A cache entry written by an
                # OLDER version of this same PROMPT_VERSION's parsing
                # logic (this repetition-strip fix landed after the
                # prompt/schema text it's keyed on last changed, so the
                # cache key alone would NOT have invalidated an already-
                # garbled entry) must still self-heal on the very next
                # read, not silently keep serving broken text for the
                # rest of its TTL.
                # Task 7: `.get`, not `["title"]` -- a cache entry written
                # before this field existed simply has no key, not a
                # malformed one; must not raise/miss the cache over it.
                if caption_status_out is not None and cached_obj.get("title"):
                    caption_status_out["title"] = cached_obj["title"]
                return _with_transcription(
                    _strip_degenerate_continuation(cached_obj["description"]),
                    cached_obj.get("visible_text"),
                    purpose,
                )
            except (json.JSONDecodeError, KeyError, UnicodeDecodeError):
                pass  # Treat an unparseable cache entry as a miss -- fall through to a live vision call.
    except Exception:
        logger.warning(
            "Figure-caption cache read failed -- falling through to a live vision call",
            exc_info=True,
        )

    describe_bytes, mime_type = _rasterize_for_vision(image_bytes)
    if caption_status_out is not None:
        caption_status_out["rasterized_bytes"] = (
            describe_bytes  # what is stored for the review UI stays as it was drawn
        )
    describe_bytes, mime_type = _flatten_for_vision(
        describe_bytes, mime_type
    )  # what the model is sent: transparency onto white
    # Only a KB call passes the extra keyword: the survey call stays byte-for-byte what it was.
    model_args = {
        **({"model": model} if model else {}),
        **({"transcribe": True} if purpose == "kb" else {}),
    }
    result = _vision_client.describe_figure(
        describe_bytes, mime_type, document_context, user_id=user_id, **model_args
    )
    cacheable = True
    if result is not None and not result.significant:
        # One verdict from one sample of a model is thin evidence for dropping a figure for good (a layout drawing was called "not
        # significant" in one run and "significant" in the next). So it gets a second look, and is let go only if the second answer agrees.
        # A second look that fails or comes back blank leaves the first verdict as it was for THIS run, but it is not kept: an unconfirmed
        # "not significant" must not be remembered for a week, and a failed extra call is not a failed figure (it must not count towards
        # the breaker that stops captioning).
        cacheable = False
        try:
            second = _vision_client.describe_figure(
                describe_bytes, mime_type, document_context, user_id=user_id, **model_args
            )
        except job_cancel.JobCancelled:
            raise
        except Exception:  # noqa: BLE001 -- the first verdict stands; the second look is a check, not the figure's only chance
            logger.warning(
                "Second look at a not-significant figure failed -- keeping the first verdict, not caching it",
                exc_info=True,
            )
            second = None
        if second is not None and second.significant and second.description.strip():
            logger.info("Figure verdict changed on the second look: not significant -> significant")
            result = second
            cacheable = True
        elif second is not None and not second.significant:
            cacheable = True  # two answers agree
    if result is None:
        # The vision client's single "ambiguous result" outcome: a totally
        # unparseable response OR a well-formed significant=True whose
        # description came back blank (see _parse_figure_response's own
        # comment -- the blank-caption cache-poisoning case a confirmed live
        # incident produced is folded into this same None so there is exactly
        # ONE place the "don't memorize a glitch for a week" rule lives).
        # Not cached; self-heals on the next call/run instead of being locked
        # in. A genuine significant=False verdict is NOT ambiguous and falls
        # through to the cache write below.
        if caption_status_out is not None:
            caption_status_out["status"] = "vision_failed"
        return None
    if cacheable:
        try:
            _narration_redis.set(
                cache_key,
                json.dumps(
                    {
                        "significant": result.significant,
                        "description": result.description,
                        "title": result.title,
                        "reason": result.reason,
                        "visible_text": result.visible_text,
                    }
                ),
                ex=_FIGURE_CAPTION_CACHE_TTL_SECONDS,
            )
        except Exception:
            logger.warning(
                "Figure-caption cache write failed -- caption still returned, just not cached",
                exc_info=True,
            )
    if not result.significant and caption_status_out is not None:
        caption_status_out["status"] = "insignificant"
        if result.reason:
            caption_status_out["reason"] = result.reason
    # Task 7: only for a significant figure -- an insignificant one gets no
    # caption AND no fallback name from either source, same as before.
    if result.significant and result.title and caption_status_out is not None:
        caption_status_out["title"] = result.title
    if not result.significant:
        return None
    return _with_transcription(result.description, result.visible_text, purpose)


def _with_transcription(description: str, visible_text: str | None, purpose: str) -> str:
    """A KB caption is the description followed by the image's own text (the survey caption is
    the description alone)."""
    if purpose != "kb":
        return description
    # A KB description is marked as the model's words (never quoted as the knowledge base's); the image's own text is not.
    marked = model_written(description)
    if not isinstance(visible_text, str) or not visible_text.strip():
        return marked
    return f"{marked}\n{_strip_degenerate_continuation(visible_text)}"


# Consecutive failed vision calls after which captioning stops for the rest
# of the document. A model that cannot do vision (or a down backend) fails
# every figure; without this a 36-figure document pays 36 full timeouts and
# a text-only model may invent captions instead of failing.
_VISION_BREAKER_THRESHOLD = 3


class _VisionBreaker:
    """Counts consecutive `vision_failed` outcomes across the captioning
    pass (workers may record concurrently, hence the lock). Any real
    caption or insignificant verdict resets the streak; skipped figures
    neither count nor reset."""

    def __init__(self, threshold: int) -> None:
        self._threshold = threshold
        self._consecutive_failures = 0
        self._tripped = False
        self._lock = threading.Lock()

    @property
    def tripped(self) -> bool:
        return self._tripped

    def record(self, outcome: "FigureCaptionOutcome") -> None:
        if outcome.skipped:
            return
        with self._lock:
            if outcome.status == "vision_failed":
                self._consecutive_failures += 1
                if self._consecutive_failures >= self._threshold:
                    self._tripped = True
            else:
                self._consecutive_failures = 0


# Baseline (no-vision) figure storage runs inside the ingest request: a small
# pool plus an overall budget keep a figure-heavy document from stalling it.
BASELINE_STORE_CONCURRENCY = 4
BASELINE_STORE_BUDGET_SECONDS = 240


class FigureCaptionOutcome(NamedTuple):
    """One figure's complete captioning result, as plain data returned to
    the calling thread.

    Everything /ingest needs to reassign onto the already-parsed
    CanonicalDoc, and nothing else -- so this work unit can run on a worker
    thread (see the post-parse captioning pass below) while every mutation,
    every narration publish, and every append to failed_figure_ids happens
    on the calling thread in figure-id order.

    `status` mirrors _describe_figure's caption_status_out["status"]
    ("insignificant" | "vision_failed" | None) and `title` its ["title"] --
    see Figure.caption_status' own docstring for what each means.
    `storage_failed` is the figure-file storage best-effort outcome; the
    caller folds it into CanonicalDoc.failed_figure_storage_ids, whose ORDER
    is user-visible (the orchestrator turns the list into a WarningRecord)."""

    figure_id: str
    caption: str | None
    status: str | None
    title: str | None
    storage_failed: bool
    # True when the breaker had tripped and no vision call was made.
    skipped: bool = False
    # status == "insignificant" only: the model's own few words on why (see FigureVisionResult.reason).
    reason: str | None = None


def _store_figure_bytes(
    job_id: str, figure_id: str, data: bytes, rasterized_bytes: bytes | None = None
) -> bool:
    """Best-effort: rasterize (EMF/WMF -> PNG, skipped when `rasterized_bytes`
    already carries that copy), compress and store one figure's bytes against
    the job. True only when stored; False on any failure -- including bytes that
    can't be opened/compressed (compress_figure_for_storage returns None only
    for failure), which the caller reports via failed_figure_storage_ids.
    Never raises."""
    try:
        if rasterized_bytes is None:
            rasterized_bytes, _ = _rasterize_for_vision(data)
        compressed = compress_figure_for_storage(rasterized_bytes)
        if compressed is None:
            logger.warning(
                "Figure %s could not be opened or converted for storage -- it will not be attachable in ADO",
                figure_id,
            )
            return False
        _figure_file_client.store(job_id, figure_id, compressed[0], compressed[1])
        return True
    except Exception:
        logger.warning(
            "Figure-file storage failed for %s -- it will not be attachable in ADO",
            figure_id,
            exc_info=True,
        )
        return False


def _store_figure_only(
    figure_id: str, image_bytes: bytes, job_id: str | None
) -> FigureCaptionOutcome:
    """Breaker-tripped path: no vision call, but the figure's bytes are still
    stored (best-effort, same as the captioning path) so it stays
    viewable/attachable in the review UI."""
    storage_failed = False
    if job_id is not None:
        storage_failed = not _store_figure_bytes(job_id, figure_id, image_bytes)
    return FigureCaptionOutcome(
        figure_id=figure_id,
        caption=None,
        status="vision_failed",
        title=None,
        storage_failed=storage_failed,
        skipped=True,
    )


def _caption_and_store_one_figure(
    figure_id: str,
    image_bytes: bytes,
    document_context: str | None,
    job_id: str | None,
    user_id: str | None = None,
    model: str | None = None,
    # True once the consecutive-failure breaker has tripped: no vision call
    # is made (the figure is left uncaptioned, status "vision_failed"), but
    # its bytes are still stored so it stays viewable/attachable.
    skip_caption: bool = False,
) -> FigureCaptionOutcome:
    """One figure's vision caption AND its figure-file storage, deliberately
    in ONE function.

    Splitting these two apart would reintroduce the "figure bytes rasterized
    twice per figure" bug a prior sweep item already closed: _describe_figure
    publishes the bytes it rasterized for the vision call out through
    caption_status_out["rasterized_bytes"] (on a cache MISS only), and the
    storage call below reads them back instead of paying for a second,
    redundant rasterization of the same image. That side channel lives for
    exactly one invocation of this function, so captioning and storage must
    stay co-located -- storage on the other side of a thread or phase
    boundary would have nothing to read and would silently rasterize again.

    Contains NO narration and NO shared-state mutation, which is what makes
    it safe to run on a worker thread: it returns everything the caller
    needs as plain data instead."""
    job_cancel.raise_if_cancelled()  # a cancelled run captions no further figure
    figure_started = time.monotonic()
    caption_status_out: dict[str, str | bytes] = {}
    if skip_caption:
        return _store_figure_only(figure_id, image_bytes, job_id)
    # Fail-soft per figure, and NOT optional: before captioning moved out of
    # the parse walk, every loader wrapped its own describe_figure call in
    # exactly this try/except ("a vision failure must not abort the whole
    # document" -- see docx_loader._describe_rel and its three siblings), so a
    # 5xx/timeout/malformed response from the vision service left ONE figure
    # uncaptioned and the document still ingested. This function now runs
    # OUTSIDE those loaders, so without this the same exception escapes the
    # worker, propagates out of future.result()/the dispatch loop, and 500s
    # the entire /ingest request. Storage is deliberately skipped in this
    # branch too -- the pre-move code path piggybacked storage on the very
    # same call the loader's except swallowed, so a failed caption never
    # attempted a store either.
    try:
        caption = _describe_figure(
            image_bytes, document_context, caption_status_out, user_id=user_id, model=model
        )
    except job_cancel.JobCancelled:
        raise  # a cancelled run is not a vision failure: stop, do not carry on with the next figure
    except Exception:  # noqa: BLE001 -- one figure's vision failure must not abort the whole document
        logger.warning(
            "Vision captioning failed for %s -- figure left uncaptioned", figure_id, exc_info=True
        )
        return FigureCaptionOutcome(
            figure_id=figure_id,
            caption=None,
            status="vision_failed",
            title=None,
            storage_failed=False,
        )
    status = cast(str, caption_status_out["status"]) if "status" in caption_status_out else None
    title = cast(str, caption_status_out["title"]) if "title" in caption_status_out else None
    reason = cast(str, caption_status_out["reason"]) if "reason" in caption_status_out else None

    # Captured for every figure regardless of relevance -- figure_ids
    # relevance isn't known until /level runs (see llm_leveling.py's
    # analyze_section), so everything is stored now and pruned down later
    # (pipeline.worker.ts, once the real WorkItemTree exists). Best-effort:
    # any failure here (network, oversized bytes compress_figure_for_storage
    # can't open even after rasterization) must never fail the captioning it
    # is piggybacking on -- a figure that doesn't get stored simply won't be
    # attachable/viewable later. Uses the SAME rasterized bytes
    # _describe_figure (above) used for captioning -- not the original
    # `image_bytes` -- confirmed real gap: an EMF/WMF figure captioned fine
    # here but compress_figure_for_storage (Pillow-only, no EMF/WMF support)
    # silently failed on the un-converted original bytes, so a real,
    # successfully-described figure was never storable.
    # `caption_status_out["rasterized_bytes"]` carries those SAME bytes out
    # when _describe_figure actually rasterized (a cache miss) -- reused here
    # instead of a second, redundant rasterization of the same image. Absent
    # on a cache hit (rasterization never ran that time), so this still falls
    # back to rasterizing its own copy in that case.
    storage_failed = False
    if job_id is not None:
        cached_rasterized = caption_status_out.get("rasterized_bytes")
        storage_failed = not _store_figure_bytes(
            job_id,
            figure_id,
            image_bytes,
            cached_rasterized if isinstance(cached_rasterized, bytes) else None,
        )
    logger.info(
        "Figure %s: %s in %.0fs",
        figure_id,
        "no usable reply"
        if status == "vision_failed"
        else "not significant"
        if status == "insignificant"
        else "described",
        time.monotonic() - figure_started,
    )
    return FigureCaptionOutcome(
        figure_id=figure_id,
        caption=caption,
        status=status,
        title=title,
        storage_failed=storage_failed,
        reason=reason,
    )


def _caption_figures(
    doc: CanonicalDoc,
    figure_bytes: Sequence[bytes | None],
    document_context: str | None,
    store_job_id: str | None,
    *,
    user_id: str | None,
    model: str | None,
    narration_publisher: NarrationPublisher | None,
    breaker: _VisionBreaker,
) -> list[str]:
    """The captioning pass over a parsed document's figures (figure_bytes[i] is figure f{i}): each figure described with
    `document_context` (/ingest's primer_context; _describe_figure's document_context), its caption written back onto the figure and
    its FIGURE block, its caption status, reason and fallback title patched onto the figure. With `store_job_id` each figure's bytes are
    also stored against that job (best-effort). Returns the ids of the figures whose storage failed, in figure order. A None entry (bytes
    /captions could not fetch) is left uncaptioned.

    Runs on a worker thread via run_in_threadpool, NEVER on the event loop: every figure makes a blocking vision HTTP call (up to
    vision_request_timeout_seconds), rasterizes the image, and talks to Redis and the figure-file store, all synchronously. In production
    this pass used to run inline in the `async def` handler, which froze the event loop for the whole pass -- /health went unanswered,
    six liveness probes failed, and kubelet killed the pod mid-job. Narration publishing and merging stay together on this ONE thread, in
    figure-id order. Shared by /ingest (captions while parsing) and /captions (captions after the Study)."""
    figure_total = len(figure_bytes)
    figure_outcomes: list[FigureCaptionOutcome] = []
    failed_figure_ids: list[str] = []
    figure_caption_status: dict[str, str] = {}
    figure_caption_reason: dict[str, str] = {}
    figure_title: dict[str, str] = {}

    def _publish_figure_start(figure_position: int) -> None:
        if narration_publisher is None:
            return
        narration_publisher.publish(
            LevelingProgress(
                phase="describe_figure",
                branch_index=None,
                branch_count=0,
                blocks_done=0,
                blocks_total=0,
                kb_grounded=False,
                kb_citations=[],
                figure_index=figure_position + 1,
                figure_count=figure_total,
            )
        )

    def _caption_one(figure_position: int) -> FigureCaptionOutcome:
        # Two byte-identical figures
        # could in principle race the same caption cache key here and
        # both make a live call; harmless, and unreachable within one
        # document anyway, since every loader already dedupes identical
        # figures by sha256 before the collector ever sees the second.
        image_bytes = figure_bytes[figure_position]
        if image_bytes is None:  # /captions could not fetch it: nothing to describe, and not a vision failure for the breaker
            return FigureCaptionOutcome(
                figure_id=f"f{figure_position}",
                caption=None,
                status="vision_failed",
                title=None,
                storage_failed=False,
                skipped=True,
            )
        outcome = _caption_and_store_one_figure(
            f"f{figure_position}",
            image_bytes,
            document_context,
            store_job_id,
            user_id=user_id,
            model=model,
            skip_caption=breaker.tripped,
        )
        breaker.record(outcome)
        return outcome

    def _merge_one(outcome: FigureCaptionOutcome) -> None:
        """Everything one finished figure changes, all on the CALLING
        thread and all at the moment that figure's result is consumed."""
        figure_outcomes.append(outcome)
        if outcome.status is not None:
            figure_caption_status[outcome.figure_id] = outcome.status
        if outcome.reason:
            figure_caption_reason[outcome.figure_id] = outcome.reason
        if outcome.title is not None:
            figure_title[outcome.figure_id] = outcome.title
        if outcome.storage_failed:
            failed_figure_ids.append(outcome.figure_id)
        if narration_publisher is not None:
            # caption is None exactly when the vision model judged this
            # figure non-significant (or vision failed) -- both cases get
            # the same honest "nothing here" narration copy.
            display_caption = (
                outcome.caption
                if outcome.caption is not None
                else "this figure has no discernible technical content"
            )
            narration_publisher.publish(
                LevelingProgress(
                    phase="describe_figure",
                    branch_index=None,
                    branch_count=0,
                    blocks_done=0,
                    blocks_total=0,
                    kb_grounded=False,
                    kb_citations=[],
                    figure_index=int(outcome.figure_id[1:]) + 1,
                    figure_caption=display_caption,
                    figure_count=figure_total,
                    # Distinct from display_caption above -- see
                    # LevelingProgress.figure_caption_status's own docstring.
                    figure_caption_status=outcome.status,
                    figure_caption_reason=outcome.reason,
                )
            )

    caption_concurrency = settings.vision_caption_concurrency
    if caption_concurrency <= 1 or len(figure_bytes) <= 1:
        # Byte-identical to this pass's pre-concurrency form: one figure
        # at a time, in document order, with no ThreadPoolExecutor
        # constructed at all -- zero new risk for every deployment that
        # hasn't opted into concurrency. Same guard shape
        # llm_leveling.py's own branch/batch fan-outs use.
        for figure_position in range(len(figure_bytes)):
            _publish_figure_start(figure_position)
            _merge_one(_caption_one(figure_position))
    else:
        with ThreadPoolExecutor(max_workers=caption_concurrency) as executor:
            futures = [
                job_cancel.submit_in_context(executor, _caption_one, figure_position)
                for figure_position in range(len(figure_bytes))
            ]
            # Consumed by INDEX (list position of the future), never by
            # completion order -- and each figure's "starting" event is
            # published LAZILY, immediately before its own result is
            # pulled, exactly as bounded_chunks.run_chunks_bounded's
            # generator lets its callers do. Publishing all the starts up
            # front instead (which this loop used to do) fires the whole
            # phase's narration back-to-back in microseconds: the progress
            # bar jumps to ~100% of the figure phase and then freezes for
            # the entire pass, and every caption lands in one burst at the
            # end. Same regression, same fix, as the chunked-pass
            # narration a sibling sweep item already corrected.
            for figure_position, future in enumerate(futures):
                _publish_figure_start(figure_position)
                _merge_one(future.result())
    _reassign_figure_captions(doc, figure_outcomes)
    # Patch each figure's caption_status from the per-request side channel
    # populated above -- can't be set until now since the Figure objects
    # themselves don't exist until dispatch_by_extension returns `doc`.
    # Empty (no-op loop) whenever vision_active is False, so caption_status
    # stays at its None default for every figure in that case (sub-fix (i)'s
    # tree-level warning covers that case instead -- see main.py's /level
    # route and _append_vision_disabled_warning below).
    if figure_caption_status or figure_title:
        _figures_by_id = {figure.id: figure for figure in doc.figures}
        for _figure_id, _status in figure_caption_status.items():
            _figure = _figures_by_id.get(_figure_id)
            if _figure is not None:
                _figure.caption_status = _status
                _figure.caption_reason = figure_caption_reason.get(_figure_id)
        # Task 7: ONLY a fallback -- applied when the loader itself found no
        # document caption for this figure (figure_utils.py's
        # extract_figure_title, used by PDF and docx -- docx via its own
        # Caption paragraph style). A figure the document already named
        # keeps that name unconditionally; the vision title never overrides
        # it.
        for _figure_id, _title in figure_title.items():
            _figure = _figures_by_id.get(_figure_id)
            if _figure is not None and _figure.name is None:
                _figure.name = _title
    return failed_figure_ids


def _reassign_figure_captions(doc: CanonicalDoc, outcomes: list[FigureCaptionOutcome]) -> None:
    """Writes each figure's post-parse caption back onto the already-built
    tree, by figure id. The ONE place the tree is mutated by the captioning
    pass -- always on the calling thread, always in figure-id order.

    Two fields, not one, and the second is the load-bearing one:

    - Figure.caption, the vision model's own prose.
    - The PAIRED inline FIGURE-kind Block's text. tree_builder._figure_line
      parses the caption back OUT of block.text ("[FIGURE: {caption or
      'none'}]"), and BOTH /level paths use that -- not Figure.caption -- to
      decide figure_ids vs uncaptioned_figure_ids (tree_builder.py's three
      node-building paths and llm_leveling.py's span-fold attribution). A
      reassignment that set Figure.caption alone would leave every captioned
      figure classified as uncaptioned and drop every caption out of every
      rendered section.

    Blocks are paired to figures POSITIONALLY -- the i-th FIGURE-kind block
    is doc.figures[i] -- by inverting tree_builder.figure_id_by_block_id,
    the codebase's own shared pairing helper. Deliberately NOT by
    source_ref: that helper's own docstring records why ("source_ref alone
    is ambiguous for docx's own floating-image fallback path, which can give
    several figures the identical (0, 0) placeholder ref").

    The block-text write is CONDITIONAL on a real caption existing, which is
    what preserves docx's Caption-paragraph behavior unchanged. That branch
    (docx_loader.py) reads `figures[-1].caption is None` DURING parsing to
    decide whether the author's own caption paragraph becomes the rendered
    text -- and under deferred captioning that is always None, so it always
    fires and always writes "[FIGURE: {author caption}]". Overwriting here
    only when vision produced real prose lands on exactly the same final
    string as the old inline order did in both cases: vision prose wins when
    it exists, the author's caption remains the fallback when it doesn't,
    and "[FIGURE: none]" remains the fallback when neither exists."""
    block_id_by_figure_id = {
        figure_id: block_id for block_id, figure_id in figure_id_by_block_id(doc).items()
    }
    blocks_by_id = {block.id: block for block in doc.blocks}
    figures_by_figure_id = {figure.id: figure for figure in doc.figures}
    for outcome in outcomes:
        figure = figures_by_figure_id.get(outcome.figure_id)
        if figure is None:
            # Defensive only -- the lockstep-append invariant makes this
            # unreachable. Never silently drop a caption without a trace.
            logger.warning(
                "Captioned figure %s has no matching Figure in the parsed document -- caption discarded",
                outcome.figure_id,
            )
            continue
        if outcome.caption is None:
            continue
        figure.caption = outcome.caption
        block_id = block_id_by_figure_id.get(outcome.figure_id)
        block = blocks_by_id.get(block_id) if block_id is not None else None
        if block is not None:
            block.text = f"[FIGURE: {outcome.caption}]"


# Lazily constructed (NOT at import time, unlike _vector_store above) --
# CriteriaRetriever's constructor makes a real embed() HTTP call to embed
# the corpus, and eagerly doing that at module-import time would make every
# test that imports `app.main` (most of the ingestion test suite) depend on
# a live embed proxy. Built on first actual SURVEY-mode-with-scoring request
# instead, and cached from then on (the corpus is static, no need to
# re-embed it every request). A failure to build it (embed proxy down,
# network error) degrades to ungrounded scoring (criteria_retriever=None)
# rather than failing the whole SURVEY job -- same "fail open" philosophy
# as the dedup check in dry-run.service.ts.
# Keyed by user_id (None included -- a caller with no identity still gets
# its own cache slot) rather than a single global instance: the orchestrator
# now requires X-Req2Ado-User-Id on every /llm/embed call with no shared/
# global fallback credential, so the one-time corpus embed a CriteriaRetriever
# does at construction must run under a REAL user's own Open WebUI
# connection, not a "whichever request happens to build it first" identity.
# Each user's own retriever is still built and cached exactly once (the
# corpus is static, tiny, and cheap to re-embed once per user) -- the
# resolve-once-per-key pattern OpenWebUiClientFactory already uses for the
# same reason.
_criteria_retrievers: dict[str | None, CriteriaRetriever | None] = {}
_criteria_retrievers_build_attempted: set[str | None] = set()


# One lock per user id (and one to hand them out): two jobs of the same user can start together, and the second must wait
# for the first one's build instead of reading a cache entry that does not exist yet (that raced into a KeyError and
# failed the job after 9 s). Different users never wait for each other. The user id is only marked "attempted" once its
# entry (a retriever, or None for "ungrounded") is stored.
_criteria_retriever_locks: dict[str | None, threading.Lock] = {}
_criteria_retriever_locks_guard = threading.Lock()


def _get_criteria_retriever(user_id: str | None) -> CriteriaRetriever | None:
    with _criteria_retriever_locks_guard:
        build_lock = _criteria_retriever_locks.setdefault(user_id, threading.Lock())
    with build_lock:
        if user_id in _criteria_retrievers_build_attempted and user_id in _criteria_retrievers:
            return _criteria_retrievers[user_id]
        try:
            _criteria_retrievers[user_id] = CriteriaRetriever(_embed_client, user_id=user_id)
        except Exception:
            logger.warning(
                "Failed to build CriteriaRetriever for user_id=%s -- SURVEY quality scoring will run ungrounded",
                user_id,
                exc_info=True,
            )
            _criteria_retrievers[user_id] = None
        _criteria_retrievers_build_attempted.add(user_id)
        return _criteria_retrievers[user_id]


def _build_survey_tree_with_scoring(
    doc: CanonicalDoc,
    client: OrchestratorLlmClient,
    user_id: str | None,
    link_type_catalog: list[dict] | None,
    job_id: str | None,
    model: str | None = None,
    primer_context: str | None = None,
    rubric_report: dict | None = None,
    impact_framing: str | None = None,
    org_scope: str | None = None,
) -> WorkItemTree:
    """Wraps build_survey_tree so BOTH the (possibly network-calling)
    CriteriaRetriever construction above AND the tree-building itself run
    inside run_in_threadpool -- constructing the retriever inline in the
    async /level route (before dispatching to the threadpool) would block
    the event loop for its httpx call, the exact problem run_in_threadpool
    below is already there to avoid for build_survey_tree itself.

    user_id is optional: when the caller omits it (no KB scope known yet),
    build_survey_tree skips KB retrieval entirely and behaves exactly as it
    did before KB retrieval existed. The Knowledge Base is scoped by this
    submitting user's identity, NOT any ADO area path (see
    KbVectorStore's own docstring) -- a job's ADO destination is unrelated
    to which KB documents its owner has ingested. link_type_client is only
    wired up when a catalog was actually supplied -- passing it
    unconditionally would make every survey call (including every
    pre-existing caller that omits this param) issue an extra
    infer_trace_links call, changing behavior for callers this must leave
    untouched. An empty catalog is treated the same as no catalog at all --
    infer_trace_links has nothing to validate against, so skipping it
    matches pipeline.worker.ts's documented degraded-mode contract (empty
    catalog -> empty trace_links, never blocking the rest of the job).

    job_id is optional: when the caller omits it (no job context, e.g. a
    direct test/curl call), no narration is published -- build_survey_tree
    behaves exactly as it did before narration existed. job_id_scope is
    entered here (this is where job_id is first available on the thread that
    actually does the work, since this function runs inside
    run_in_threadpool) so every logger.warning/exception below it in the
    call stack picks up job_id correlation automatically, with no
    parameter threading through llm_leveling.py's internals."""
    progress_callback = None
    if job_id is not None:
        progress_callback = NarrationPublisher(_narration_redis, job_id).publish
    with job_id_scope(job_id), live_emitter_scope(job_id, _narration_redis):
        # Job transparency (B2b): describe the document for the running
        # screen. Off by default; observation only, never raises, and runs
        # before any model call so the map is available from the first poll.
        # live_emitter_scope (B9) makes the job's live-frame emitter reachable
        # from deep inside the build; it is a no-op unless LIVE_PROGRESS is on.
        if settings.live_progress and job_id is not None:
            publish_document_map(_narration_redis, job_id, doc)
        # The organisation's knowledge base beside the user's own (app.kb.scopes), when it is on and the orchestrator named it.
        conflicts: list[KbConflict] = []
        profile = _profile_for_job(user_id, model, org_scope, conflicts) if org_scope else _profile_for_job(user_id, model)
        kb_reader = _kb_reader(org_scope)
        if user_id:
            conflicts.extend(_document_conflicts(user_id, org_scope))
        if (
            rubric_report is not None
        ):  # what this job was scored with, for the route to report (the result cache keys on it)
            rubric_report["version"] = profile.version if profile is not None else None
            rubric_report["degraded"] = bool(profile is not None and profile.degraded)
        try:
            client.authoring_standard = (
                render_authoring_standard(profile) if settings.kb_profile_generation else None
            )
        except (
            AttributeError
        ):  # a client double that is not an OrchestratorLlmClient has nowhere to put it
            pass
        if hasattr(client, "standard_requires"):
            # What the organization's standard requires beyond the built-in scoring categories (none without a profile).
            client.standard_requires = standard_requires(profile)
        if hasattr(client, "category_checks"):
            # Each scored category's fixed checks and weight (grading by checks); [] without a profile.
            client.category_checks = category_check_sets(profile)
        if hasattr(client, "language_policy"):
            # The output-language policy (app.language_policy): code reads the document's script; the obligation form is the
            # organization's (its profile), else the document's own.
            find_forms = getattr(client, "find_obligation_forms", None)
            client.language_policy = policy_for_document(
                doc,
                [f.text for f in profile.obligation_forms]
                if profile is not None and settings.kb_profile_generation
                else [],
                (lambda sample: find_forms(sample, user_id=user_id)) if find_forms else None,
            )
        tree = build_survey_tree(
            doc,
            rulebook=_rulebook_of(doc),
            analysis_client=client,
            scoring_client=client,
            criteria_retriever=_get_criteria_retriever(user_id),
            user_id=user_id,
            kb_profile=profile,
            embed_client=_embed_client,
            vector_store=kb_reader,
            link_type_client=client if link_type_catalog else None,
            link_type_catalog=link_type_catalog,
            # Same client, same "only wired when actually usable" convention as
            # link_type_client above -- verification is meaningless without KB
            # retrieval itself being enabled (user_id set), and only applies to
            # the non-tool-capable fallback path in the first place (§5c).
            kb_relevance_client=client if user_id else None,
            progress_callback=progress_callback,
            model=model,
            debug_capture=_debug_capture,
            # Confirmed real gap: this was never passed at all, so every
            # deterministically-built node kept its raw
            # extract_baseline_title-derived title (e.g. "The P." from "The
            # P. S shall include electronic fuses...") and empty tags in
            # production, even though title_and_tags_for_rows/
            # _apply_title_tag_pass were both fully built and tested. Same
            # client as everything else above -- OrchestratorLlmClient
            # implements the TitleTagClient protocol directly.
            title_tag_client=client,
            # Same client, implements SynthesisClient directly -- the actual
            # quality fix for deterministic leaves flagged needs_synthesis
            # (see id_hierarchy.HierarchyRow's own docstring): a fragment or
            # spec-table cell gets rewritten into a real requirement
            # statement instead of being emitted verbatim.
            synthesis_client=client,
            # Same client, implements ParentSummaryClient directly -- an
            # Epic/Feature's title AND description were both a verbatim
            # copy of the source heading text (confirmed real gap, live:
            # "Controls:", "Over 28V VDC input" read as literal section
            # titles, not ADO's own strategic-goal/capability framing).
            parent_summary_client=client,
            # Same client, implements ContentAuthoringClient directly: the prose items code built are rewritten on the fixed tree, in the
            # source's language and obligation form, and a rewrite that adds or drops a value is not kept (app.leveling.content_authoring).
            content_client=client,
            # Same client, implements ConflictJudgeClient directly -- real
            # capability gap closed here: this codebase previously had no
            # conflict/contradiction detection anywhere (see
            # _detect_conflicting_duplicates's own docstring).
            conflict_client=client,
            # Same client, implements RootGroupingClient directly -- closes
            # a document with no single top heading (e.g. AirPro's 77
            # disconnected root nodes, see _regroup_disconnected_roots's
            # own docstring) into a coherent hierarchy, structure-only.
            grouping_client=client,
            hierarchy_client=client,
            branch_concurrency=settings.survey_branch_concurrency,
            # Chunk-level counterpart, independent dial (the two never
            # compound -- see Settings.survey_chunk_concurrency's own
            # comment). Default 1 = the previous strictly-sequential
            # behavior for all five chunked enhancement passes.
            chunk_concurrency=settings.survey_chunk_concurrency,
            root_regroup_cosine_threshold=settings.root_regroup_cosine_threshold,
            primer_context=primer_context,
            # Same client again: acceptance-criteria proposals and the whole-document study that informs them (SURVEY only).
            acceptance_criteria_client=client,
            document_study_client=client,
            study_store=_study_store,
            study_limiter=_study_limiter,
            # Same client: the business-impact drafts, only when the job names the field they go to (app.leveling.business_impact).
            business_impact_client=client,
            business_impact_framing=impact_framing,
        )
        if conflicts:
            tree.warnings.append(kb_conflicts_warning(conflicts))
        return tree


class DedupCheckRequest(BaseModel):
    text: str
    title: str
    area_path: str
    # Job transparency (B9b): the job this check belongs to, so a confirmed
    # duplicate can be shown side by side on that job's running screen. Optional
    # and display-only; omitted by every caller that predates it.
    job_id: str | None = None
    # Settings-window-driven override (NEW-07) -- orchestrator's own
    # AppSettings row; omitted (None) falls through to
    # check_for_duplicates's own 0.90 default, identical to before this
    # field existed.
    threshold: float | None = None
    # What the proposed item is compared against: items of its own kind (Epic / Feature / Requirement; omitted = any kind), in the
    # area path and the ones under it ("area_path", the default) or anywhere in the project ("project").
    type_category: str | None = None
    scope: Literal["area_path", "project"] = "area_path"
    # The canonical reading (structure engine), when the item has one: its verbatim statement (compared instead of `text`; trace
    # references are kept apart, so they never reach the comparison), its printed Customer ID and its section path. Omitted on the
    # legacy path, which compares `text` exactly as before.
    statement: str | None = None
    customer_id: str | None = None
    parent_path: list[str] | None = None
    # The job's own model, for the duplicate judge (omitted: the user's connection model, as before).
    model: str | None = None
    # The submitting user's identity, forwarded to judge_duplicate_pair's
    # own per-call user_id param (see OrchestratorLlmClient's own
    # X-Req2Ado-User-Id threading) so this route's LLM tie-break judge call
    # resolves the caller's own Open WebUI connection instead of failing
    # 401 against the orchestrator's now-mandatory per-user auth. None for
    # any caller that doesn't have a user identity handy -- the judge call
    # simply fails the same way any other unauthenticated /llm/* call does.
    user_id: str | None = None


class DedupUpsertRequest(BaseModel):
    item_id: str
    text: str
    title: str
    area_path: str
    # The kind of work item (Epic / Feature / Requirement), stored so a check can compare like with like. Omitted = not known.
    type_category: str | None = None
    # Kept with the index entry for the duplicate judge, when known: the item's printed Customer ID and its section path (titles). The
    # title is kept too. An item indexed without them is read as "unknown".
    customer_id: str | None = None
    parent_path: list[str] | None = None
    # See DedupCheckRequest.user_id's own doc comment -- same purpose, this
    # route's own /llm/embed call needs it to resolve a per-user connection.
    user_id: str | None = None


class DedupUpsertBatchRequest(BaseModel):
    items: list[DedupUpsertRequest]
    # Batch-wide, not per-item -- every item in one batch upsert comes from
    # the SAME job's confirm() run (see JobsService.confirm() /
    # ingestion-http.client.ts's upsertDedupEntriesBatch), so one shared
    # user_id for the whole request is correct, not a per-item field.
    user_id: str | None = None


class DedupDeleteRequest(BaseModel):
    item_id: str
    area_path: str


# Tesseract language codes joined by "+" or "," (eng, heb+eng, "eng,heb" as the Helm values write OCR_LANGUAGES): the
# value reaches the OCR command line; dispatch.tesseract_languages turns the commas into "+".
_OCR_LANGUAGES_PATTERN = r"^[a-z_]{3,16}([+,][a-z_]{3,16})*$"


def _kb_ocr_languages(value: str | None) -> str | None:
    """The KB request's OCR languages in Tesseract's form, so a document stores the same value however the list was written."""
    return tesseract_languages(value) if value else None


class KbIngestUrlRequest(BaseModel):
    url: str
    user_id: str
    doc_type: str | None = None
    recursive: bool = False  # ignored by /kb/ingest-url (single doc); folder route only
    # "retrieve" (default, None also means this) or "always_include" -- see
    # KbVectorStore.upsert_chunk's own docstring. Ignored by
    # /kb/ingest-folder-url (single-doc routes only) -- a whole folder of
    # files being unconditionally injected into every prompt is a much
    # larger blast radius than one deliberately-chosen standards doc, so
    # this stays scoped to the single-document upload path for now.
    retrieval_mode: str | None = None
    # The acting user's own SharePoint token, from the orchestrator's credential vault. Required for every SharePoint call: there is no
    # server-wide token (_user_graph_token).
    graph_token: str | None = None
    # The organisation's knowledge base (`org:<hash>`, app.kb.scopes) instead of the user's own; the user is then the administrator acting.
    kb_scope: str | None = None
    # Tesseract languages for a scanned page or image (the orchestrator's OCR_LANGUAGES, e.g. "heb+eng"); None reads English.
    languages: str | None = Field(default=None, pattern=_OCR_LANGUAGES_PATTERN)


class KbIngestItemRequest(BaseModel):
    name: str
    item_id: str
    download_url: str
    user_id: str
    doc_type: str | None = None
    retrieval_mode: str | None = None
    graph_token: str | None = None
    # The organisation's knowledge base (`org:<hash>`, app.kb.scopes) instead of the user's own; the user is then the administrator acting.
    kb_scope: str | None = None
    # Tesseract languages for a scanned page or image (the orchestrator's OCR_LANGUAGES, e.g. "heb+eng"); None reads English.
    languages: str | None = Field(default=None, pattern=_OCR_LANGUAGES_PATTERN)


class KbIngestDriveItemRequest(BaseModel):
    drive_id: str
    item_id: str
    user_id: str
    doc_type: str | None = None
    retrieval_mode: Literal["retrieve", "always_include"] | None = None
    graph_token: str | None = None
    # The organisation's knowledge base (`org:<hash>`, app.kb.scopes) instead of the user's own; the user is then the administrator acting.
    kb_scope: str | None = None
    # Tesseract languages for a scanned page or image (the orchestrator's OCR_LANGUAGES, e.g. "heb+eng"); None reads English.
    languages: str | None = Field(default=None, pattern=_OCR_LANGUAGES_PATTERN)


class KbBrowseFolderRequest(BaseModel):
    url: str
    graph_token: str | None = None


class KbBrowseChildrenRequest(BaseModel):
    drive_id: str
    item_id: str
    graph_token: str | None = None


class KbSharePointStatusRequest(BaseModel):
    graph_token: str | None = None


class KbSharePointStatusResult(BaseModel):
    status: str  # "not_configured" | "valid" | "invalid" | "unreachable"
    expires_in_seconds: int | None = None


class ChatTurnItem(BaseModel):
    type: str
    title: str
    description: str
    childType: str | None = None
    qualityIssues: list[str] = []
    # The item's score per quality category (from its scoring pass); used to aim a rewrite at the weakest one.
    qualityCategoryScores: dict[str, float] | None = None
    # Where the item sits in its document (parents, siblings, linked items, captions), built by the orchestrator from the job's
    # own data; see app.chat.context_pack.
    context: dict | None = None
    # Grading by checks: the item's check results, and the facts they read besides its text (app.chat.chat_service.quality_checks_note).
    qualityChecks: list[dict] | None = None
    customerId: str | None = None
    traceRefs: list[str] = []


class ChatTurnMessage(BaseModel):
    role: str
    content: str


class ChatTurnRequest(BaseModel):
    item: ChatTurnItem
    history: list[ChatTurnMessage] = []
    message: str
    model: str | None = None
    user_id: str | None = None


@app.get("/health")
async def health() -> dict[str, bool]:
    # async def on purpose: answered on the event loop, so a saturated
    # threadpool (CPU-bound parse/OCR work shares it) cannot starve the
    # liveness probe.
    # Liveness: process is up, nothing more. Deliberately does NOT check
    # Chroma -- a k8s liveness-probe failure restarts the pod, the wrong
    # response to "a dependency blipped" (that's what /ready is for).
    # Previously the ONLY health endpoint, unconditional {ok:True}.
    return {"ok": True}


@app.get("/ready")
def ready() -> Response:
    chroma_ok = _vector_store.ping()
    # Real gap this closes: an outage of the KB store (every SURVEY job's
    # grounding depends on it, not just dedup) had no healthcheck at all --
    # a completed job with a silently-empty KB context was indistinguishable
    # from "no KB attached" from the outside. Both stores are independent
    # Chroma collections behind the same client/mode config (see
    # KbVectorStore's own docstring) -- either one being down is a real
    # readiness failure, not just dedup's.
    kb_chroma_ok = _kb_vector_store.ping()
    ok = chroma_ok and kb_chroma_ok
    body = {"ok": ok, "chroma": chroma_ok, "kbChroma": kb_chroma_ok}
    if not ok:
        return JSONResponse(status_code=503, content=body)
    return JSONResponse(status_code=200, content=body)


@app.get("/debug/{job_id}")
def get_debug_captures(job_id: str) -> list[dict[str, str]]:
    """Every raw-model-response capture recorded for a soft-failure warning
    during this job's SURVEY run (see app.debug_capture) -- proxied by the
    orchestrator's own GET /jobs/:id/debug route (ownership-checked there;
    this endpoint is service-to-service only, same trust boundary as every
    other ingestion route). Empty list if nothing was captured -- the common
    case, since capture only fires on an actual soft failure."""
    return _debug_capture.list_captures(job_id)


_UPLOAD_READ_CHUNK_BYTES = 1024 * 1024


@app.post("/ingest", response_model=CanonicalDoc)
async def ingest(
    request: Request,
    file: UploadFile,
    redact: bool = False,
    languages: str = "eng",
    skip_vision: bool = False,
    mode: str = "baseline",
    # Optional -- present only for a real job submission (pipeline.worker.ts
    # passes job.id), absent for /jobs/preview's own call (which has no job
    # yet to narrate for). Lets this route publish real parse-stage
    # progress on the SAME job-events channel /level's SURVEY narration
    # already uses, instead of the parse stage being a total black box --
    # confirmed live against a real 39-figure document that the "Parsing
    # document..." UI showed zero detail for however many minutes the
    # figures' sequential vision-LLM calls took.
    job_id: str | None = None,
    # Whole-document AI context primer (Phase 6/orchestrator's pipeline.worker.ts,
    # now computed BEFORE this call, not after) -- threaded to every figure's
    # describe_figure call during this document's own parse, so vision
    # significance can be judged relative to the whole document. Optional;
    # None produces byte-identical figure-only prompts to before this
    # parameter existed (see _build_prompt in orchestrator_vision_client.py).
    # Named `primer_context` (not `document_context`) to match the query key
    # ingestion-http.client.ts sends and /level already uses -- only renamed
    # to `document_context` internally, below, when passed into the
    # figure-description closure (a plain in-process argument, never a wire
    # key of its own).
    # Optional -- identifies which user's vaulted Open WebUI credential the
    # orchestrator's /llm/vision proxy should use for this request's figure
    # captioning (see OrchestratorVisionClient.describe_figure's own
    # X-Req2Ado-User-Id doc comment). Same optional query-param convention as
    # job_id/primer_context above. Sent by every real job submission
    # (ingestion-http.client.ts's ingest(), threading job.userId through
    # pipeline.worker.ts) -- omitted only for a caller with genuinely no
    # user context (e.g. /jobs/preview, which sets skip_vision anyway, so
    # vision never fires there). None here degrades to "no identity
    # available," not a fabricated fallback, and the orchestrator's own 401
    # on /llm/vision is the correct, honest failure signal for that case.
    # The job's selected model -- figure captions are generated by the SAME
    # model as the rest of the job (there is no separate vision model
    # setting). Optional/omitted: the orchestrator then falls back to the
    # user's own profile vision/chat model.
    vision_model: str | None = None,
    # Set by the orchestrator when it already decided to skip vision for a
    # reason ingestion cannot see (e.g. "model_not_vision_capable", from the
    # model catalog check). Only meaningful together with skip_vision=true;
    # surfaced on CanonicalDoc.vision_skip_reason for the job warning.
    vision_skip_reason: str | None = None,
    # STUDY_PHASE on: parse exactly as a captioned run does and store every figure's bytes, but write no caption -- /captions writes them
    # after the Study, from the stored copies. Only with vision on and a job id (the stored copy is what /captions reads); otherwise ignored.
    defer_captions: bool = False,
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
    x_primer_context: str | None = Header(default=None, alias=PRIMER_HEADER),
) -> CanonicalDoc:
    user_id = resolve_user_id(x_user_id)
    primer_context = resolve_primer_context(x_primer_context)
    # skip_vision: /jobs/preview (orchestrator) only needs blockCount/
    # sectionCount/fileType to show the user before they even pick a mode --
    # it never reads figure captions. Without this, every embedded image in
    # a merely-previewed document paid the full per-image vision-LLM
    # inference cost (observed live: a single small image made preview take
    # 28s instead of ~30ms) for output nobody uses. Real job submission
    # (pipeline.worker.ts) never sets this -- captions still matter there.
    #
    # mode: BASELINE is contractually verbatim/no-AI -- describe_figure must
    # never run for it regardless of skip_vision or the job's model, so a
    # figure's caption cannot become model-authored text inside a contract-
    # baseline System.Description. Only the literal string "survey" opens the
    # vision gate below (fail-safe default, same direction as /level's own
    # `if mode == "survey"` fork) -- anything else, including an unrecognized
    # value, is treated as baseline.
    # Previously `tmp.write(await file.read())` -- the whole upload was
    # buffered into memory unconditionally, with no size guard at this
    # layer at all (the orchestrator's own upload-size check happens before
    # it forwards a file here, but this endpoint is independently reachable
    # and had zero protection if called directly). Now streams in bounded
    # chunks and aborts as soon as the configured cap is exceeded, rather
    # than reading the entire body first and checking after the fact.
    max_bytes = settings.max_upload_size_mb * 1024 * 1024
    suffix = Path(file.filename or "").suffix
    total_bytes = 0
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp_path = tmp.name
        while chunk := await file.read(_UPLOAD_READ_CHUNK_BYTES):
            total_bytes += len(chunk)
            if total_bytes > max_bytes:
                Path(tmp_path).unlink(missing_ok=True)
                raise HTTPException(
                    status_code=413,
                    detail=f"file exceeds the {settings.max_upload_size_mb}MB upload limit",
                )
            tmp.write(chunk)

    narration_publisher = NarrationPublisher(_narration_redis, job_id) if job_id else None
    vision_active = not skip_vision and mode == "survey" and bool(user_id)
    deferring_captions = defer_captions and vision_active and job_id is not None
    # Why the gate is shut, for CanonicalDoc.vision_skip_reason (None when
    # vision is active). Order matters: BASELINE is the contractual reason
    # and wins over anything else.
    if vision_active:
        skip_reason: str | None = None
    elif mode != "survey":
        skip_reason = "baseline_mode"
    elif skip_vision:
        skip_reason = vision_skip_reason or "skip_vision_requested"
    else:
        skip_reason = "no_user"
    breaker = _VisionBreaker(_VISION_BREAKER_THRESHOLD)

    describe_figure_fn = None
    # Populated below on a store() failure (figure captioned fine, but its
    # bytes never made it to storage) -- surfaced on the response as
    # CanonicalDoc.failed_figure_storage_ids since storage happens here, in
    # /ingest, not in /level, so it can never become a WorkItemTree
    # IntegrityWarning; the orchestrator turns a non-empty list here into
    # its own synthesized WarningRecord (mirrors ado_verification_failed's
    # precedent -- see pipeline.worker.ts).
    failed_figure_ids: list[str] = []
    # Every figure's original bytes, in loader-append order -- collected
    # during the parse, captioned afterward (see the post-parse captioning
    # pass below). The collector deliberately does NOTHING but record and
    # return None: the loaders' own lockstep-append invariant means the Nth
    # call corresponds to figure id f"f{N-1}", so recording in call order is
    # all the id bookkeeping this needs. Returning None is safe for every
    # loader: each one already treats a None caption as the normal
    # "uncaptioned figure" outcome (that is exactly what it gets when vision
    # is disabled and describe_figure is None at all, and what its own
    # per-figure except returns on a vision failure), so the figure list and
    # the ids it produces are identical either way.
    collected_figure_bytes: list[bytes] = []
    if vision_active:

        def _collect_figure_bytes(image_bytes: bytes) -> str | None:
            collected_figure_bytes.append(image_bytes)
            return None

        describe_figure_fn = _collect_figure_bytes

    # BASELINE (no vision) with a job: the same bytes are collected through
    # the loaders' on_figure_bytes hook instead of describe_figure -- passing
    # describe_figure would flip the loaders' "vision wired up" branches and
    # change BASELINE's verbatim block text. Same call order, so the Nth byte
    # string is figure f{N-1}, exactly as in the vision pass.
    on_figure_bytes_fn = None
    if not vision_active and job_id:
        on_figure_bytes_fn = collected_figure_bytes.append

    try:
        # run_in_threadpool: dispatch_by_extension can now make a real
        # network call per figure (vision description) when
        # vision is active for this request, on top of the CPU-bound
        # parsing/OCR work it already did -- must not block the event loop
        # (same reasoning as /level's SURVEY path).
        # Job transparency (B10): scanned-page progress, only with live progress on.
        ocr_progress = ocr_progress_callback(job_id, _narration_redis)
        dispatch_extra = {"on_ocr_page": ocr_progress} if ocr_progress is not None else {}
        with live_emitter_scope(job_id, _narration_redis):
            doc = await run_in_threadpool(
                dispatch_by_extension,
                file.filename or "",
                tmp_path,
                languages=languages,
                describe_figure=describe_figure_fn,
                on_figure_bytes=on_figure_bytes_fn,
                **dispatch_extra,
            )
        # Real page numbers for a docx's own blocks/tables/figures -- a docx
        # carries none in its own file format (see docx_pagination.py's own
        # module docstring; pagination is a rendering-time computation, not
        # document structure). Deliberately called HERE, at the route level,
        # rather than inside load_docx/dispatch_by_extension themselves:
        # this is an OPTIONAL, route-gated enrichment (the
        # docx_page_alignment_enabled kill switch below, plus its own
        # narration events) that pays an expensive docx->PDF conversion, so
        # it stays a decision /ingest makes once per request instead of a
        # cost every caller of the loaders silently inherits. Needs
        # `tmp_path` (still on disk -- the `finally` below hasn't run yet
        # ), not `doc.document.path` (dispatch_by_extension already
        # rewrote every SourceRef.document_path to the ORIGINAL filename by
        # the time doc is returned -- see
        # dispatch._normalize_document_identity). settings.docx_page_
        # alignment_enabled is a kill switch (default on) for disabling
        # this without a code deploy; annotate_docx_pages' own blanket
        # try/except already makes a conversion/alignment FAILURE
        # transparent (doc returned unchanged) -- this flag instead skips
        # even ATTEMPTING it.
        docx_uploaded = Path(file.filename or "").suffix.lower() == ".docx"
        if settings.docx_page_alignment_enabled and docx_uploaded:
            if narration_publisher is not None:
                narration_publisher.publish(
                    LevelingProgress(
                        phase="page_alignment",
                        branch_index=None,
                        branch_count=0,
                        blocks_done=0,
                        blocks_total=0,
                        kb_grounded=False,
                        kb_citations=[],
                    )
                )
            doc, page_alignment = await run_in_threadpool(annotate_docx_pages, doc, tmp_path)
            if narration_publisher is not None:
                narration_publisher.publish(
                    LevelingProgress(
                        phase="page_alignment",
                        branch_index=None,
                        branch_count=0,
                        blocks_done=0,
                        blocks_total=0,
                        kb_grounded=False,
                        kb_citations=[],
                        page_align_page_count=page_alignment.page_count,
                        page_align_anchored_ratio=page_alignment.anchored_ratio,
                    )
                )
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    # POST-PARSE CAPTIONING PASS -- phase 2 of two, now bounded-concurrent.
    # Parsing (above) collected every figure's bytes in loader-append order
    # without making a single vision call; this pass captions them with at
    # most settings.vision_caption_concurrency in flight, and phase 3
    # (_reassign_figure_captions) writes the results back by figure id.
    #
    # Runs HERE, after the try/finally, so it operates on the FINAL `doc`
    # (including whatever annotate_docx_pages returned, which can replace
    # Block/SourceRef objects). It needs no tmp_path -- the bytes are
    # already in hand -- so the finally's unlink above is harmless. And it
    # must run BEFORE the caption_status/name patch loop and the parse_done
    # narration below, both of which read what it produces.
    #
    # Three parts, and the split is the whole correctness story:
    #  - DISPATCH, on this thread: submit every figure's work unit, then walk
    #    the results in submission order, firing each figure's "starting"
    #    narration LAZILY -- immediately before that figure's own result is
    #    consumed, never all up front (see the loop's own comment).
    #  - WORKERS: _caption_and_store_one_figure and nothing else. It has no
    #    shared-state mutation and no narration by construction (see its own
    #    docstring), which is what makes it safe here -- and it keeps
    #    captioning and figure-file storage together, so the
    #    rasterized-bytes reuse a prior fix introduced still holds.
    #  - MERGE, on this thread, BY SUBMISSION INDEX (never completion order)
    #    and one figure at a time as its result arrives: fire that figure's
    #    "captioned" narration, populate the
    #    caption_status/title side channels, append storage failures, and
    #    reassign onto the tree. Everything user-visible therefore comes out
    #    in document order: ProgressBanner derives its overall percentage
    #    from the LAST narration event's figureIndex and the frontend's
    #    NarrationEvent carries no timestamp or sequence field at all, so an
    #    out-of-order index is a backwards-moving progress bar; and
    #    failed_figure_storage_ids' order reaches the user as a
    #    WarningRecord.
    #
    # Exact, for every format: parsing has already finished, so the real
    # figure count is simply how many the collector saw. This replaced a
    # per-format precount that existed only because inline captioning
    # narrated before the total was knowable -- a whole second document walk
    # for docx/pptx, a hardcoded 1 for images, and an explicitly APPROXIMATE
    # pypdf xobject count for pdf (which the loaders' own suppression/dedupe
    # gates could legitimately reduce). The denominator the user sees is now
    # the number of figures that will actually be captioned.

    def _run_baseline_store_pass() -> None:
        # Store-only: no vision, no caption_status, no narration -- the figure
        # bytes just need to be attachable to the work items later (and, with
        # captions deferred, to be read back by /captions after the Study).
        # Bounded: a small pool, an overall time budget, and the cancellation
        # check on this (calling) thread before each submit.
        assert job_id is not None
        started_at = time.monotonic()
        failed_positions: list[int] = []
        pending: dict[Future[bool], int] = {}

        def _collect(done: set[Future[bool]]) -> None:
            for future in done:
                position = pending.pop(future)
                if not future.result():
                    failed_positions.append(position)

        executor = ThreadPoolExecutor(max_workers=BASELINE_STORE_CONCURRENCY)
        try:
            for figure_position, image_bytes in enumerate(collected_figure_bytes):
                job_cancel.raise_if_cancelled()
                while len(pending) >= BASELINE_STORE_CONCURRENCY:
                    _collect(wait(pending, return_when=FIRST_COMPLETED).done)
                    job_cancel.raise_if_cancelled()
                if time.monotonic() - started_at >= BASELINE_STORE_BUDGET_SECONDS:
                    unstarted = range(figure_position, len(collected_figure_bytes))
                    failed_positions.extend(unstarted)
                    logger.warning(
                        "Baseline figure storage exceeded its %.0fs budget -- %d figure(s) not stored",
                        BASELINE_STORE_BUDGET_SECONDS,
                        len(unstarted),
                    )
                    break
                future = executor.submit(
                    _store_figure_bytes, job_id, f"f{figure_position}", image_bytes
                )
                pending[future] = figure_position
            if pending:
                _collect(wait(pending).done)
        except BaseException:
            executor.shutdown(wait=True, cancel_futures=True)
            raise
        executor.shutdown(wait=True)
        failed_figure_ids.extend(f"f{position}" for position in sorted(failed_positions))

    if collected_figure_bytes and (not vision_active or deferring_captions):
        with job_cancel.cancellation_scope() as cancel_token:
            async with job_cancel.watch_for_disconnect(request, cancel_token):
                try:
                    await run_in_threadpool(_run_baseline_store_pass)
                except job_cancel.JobCancelled:
                    raise HTTPException(
                        status_code=499, detail="the caller disconnected; the run was cancelled"
                    ) from None
            if cancel_token.cancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the run was cancelled"
                )

    if collected_figure_bytes and vision_active and not deferring_captions:
        # The caller (the orchestrator's request) going away cancels the figures not yet captioned and the call in flight:
        # a cancelled job must not keep a one-request-at-a-time backend busy describing figures nobody will read.
        with job_cancel.cancellation_scope() as cancel_token:
            async with job_cancel.watch_for_disconnect(request, cancel_token):
                try:
                    failed_figure_ids.extend(
                        await run_in_threadpool(
                            lambda: _caption_figures(
                                doc,
                                collected_figure_bytes,
                                primer_context,
                                job_id,
                                user_id=user_id,
                                model=vision_model,
                                narration_publisher=narration_publisher,
                                breaker=breaker,
                            )
                        )
                    )
                except job_cancel.JobCancelled:
                    raise HTTPException(
                        status_code=499, detail="the caller disconnected; the run was cancelled"
                    ) from None
            if cancel_token.cancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the run was cancelled"
                )

    doc.failed_figure_storage_ids = failed_figure_ids
    doc.vision_active = vision_active
    doc.vision_skip_reason = "breaker_tripped" if breaker.tripped else skip_reason

    if narration_publisher is not None:
        narration_publisher.publish(
            LevelingProgress(
                phase="parse_done",
                branch_index=None,
                branch_count=0,
                blocks_done=0,
                blocks_total=0,
                kb_grounded=False,
                kb_citations=[],
                block_count=len(doc.blocks),
                table_count=len(doc.tables),
                figure_count=len(doc.figures),
            )
        )
        # One event per Table, right after parse_done -- answers "did my
        # tables ingest correctly" (row count + deterministic-detection
        # qualifying status) up front, rather than the user having to wait
        # for analysis/scoring to find out a table was mis-parsed.
        for table_index, table in enumerate(doc.tables, start=1):
            # Real bug (confirmed live): rows_from_table returns only the
            # ID-hierarchy-QUALIFYING rows (legitimately [] for a table
            # whose content just isn't ID-shaped) -- using that as the
            # reported row count made every non-qualifying table read as
            # "0 row(s)", indistinguishable from a genuinely empty/mis-
            # parsed table. table.rows is the real raw row count; qualifying
            # status is reported separately, never conflated with size.
            qualifying_rows = rows_from_table(table)
            narration_publisher.publish(
                LevelingProgress(
                    phase="table_detected",
                    branch_index=None,
                    branch_count=0,
                    blocks_done=0,
                    blocks_total=0,
                    kb_grounded=False,
                    kb_citations=[],
                    table_id=table.id,
                    table_row_count=len(table.cells),
                    table_qualifies=bool(qualifying_rows),
                    table_index=table_index,
                    table_count=len(doc.tables),
                )
            )

    if redact:
        doc = await run_in_threadpool(redact_canonical_doc, doc)
    # The running screen's "what is in your document" map exists from here on, not only once /level starts (minutes later). Same
    # build /level does (it overwrites this with an identical map); observation only, a no-op unless live progress is on.
    if settings.live_progress and job_id is not None:
        await run_in_threadpool(publish_document_map, _narration_redis, job_id, doc)
    return doc


class CaptionsRequest(BaseModel):
    doc: CanonicalDoc  # as /ingest returned it with defer_captions (figures stored, none captioned)
    context: str | None = None  # the captions' document context (what the primer was); absent: taken from `study`
    study: dict | None = None  # the job's Study (its JSON form): its orientation is the context, rendered as /level renders it
    vision_model: str | None = None
    redact: bool = False  # the job's own /ingest redact flag: captions written now are redacted the same way


def _fetch_figure_bytes(job_id: str, figure_ids: list[str]) -> list[bytes | None]:
    """Each figure's stored copy, in figure order; None for one that was never stored or cannot be fetched (it is left uncaptioned)."""
    fetched: list[bytes | None] = []
    for figure_id in figure_ids:
        job_cancel.raise_if_cancelled()
        try:
            fetched.append(_figure_file_client.fetch(job_id, figure_id))
        except Exception:  # noqa: BLE001 -- one figure that cannot be read is left uncaptioned, never a failed job
            logger.warning("Stored figure %s could not be read for captioning", figure_id, exc_info=True)
            fetched.append(None)
    return fetched


@app.post("/captions", response_model=CanonicalDoc)
async def captions(
    request: Request,
    body: CaptionsRequest,
    job_id: str,
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
) -> CanonicalDoc:
    """Writes the figure captions of a document parsed with defer_captions, after its Study: the same captioning pass /ingest runs
    (_caption_figures), with the Study's orientation as context, describing each figure from the copy /ingest stored for the job (no second
    parse). A BASELINE document is captioned the same way (/ingest stores its figures; the orchestrator asks only for a user with a model
    connection), and is then marked as captioned. A SURVEY document vision was turned off for (a model that cannot read images), or one
    with no figure, comes back unchanged. The caller going away cancels the pass (499)."""
    user_id = resolve_user_id(x_user_id)
    doc = body.doc
    baseline = doc.vision_skip_reason == "baseline_mode"
    if not (doc.vision_active or baseline) or not doc.figures or not user_id:
        return doc
    figure_ids = [figure.id for figure in doc.figures]
    if figure_ids != [f"f{position}" for position in range(len(figure_ids))]:
        raise HTTPException(status_code=422, detail="the document's figures are not numbered as /ingest numbers them")
    narration_publisher = NarrationPublisher(_narration_redis, job_id)
    breaker = _VisionBreaker(_VISION_BREAKER_THRESHOLD)
    context = body.context
    if context is None and body.study is not None:
        given = study_of(doc.model_copy(update={"study": body.study}))
        context = orientation_text(given.orientation) if given is not None else None

    def _run() -> list[str]:
        figure_bytes = _fetch_figure_bytes(job_id, figure_ids)
        return _caption_figures(
            doc,
            figure_bytes,
            context,
            None,  # already stored by /ingest
            user_id=user_id,
            model=body.vision_model,
            narration_publisher=narration_publisher,
            breaker=breaker,
        )

    with job_cancel.cancellation_scope() as cancel_token:
        async with job_cancel.watch_for_disconnect(request, cancel_token):
            try:
                await run_in_threadpool(_run)
            except job_cancel.JobCancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the run was cancelled"
                ) from None
        if cancel_token.cancelled:
            raise HTTPException(
                status_code=499, detail="the caller disconnected; the run was cancelled"
            )
    if baseline:
        doc.vision_active = True
        doc.vision_skip_reason = None
    if breaker.tripped:
        doc.vision_skip_reason = "breaker_tripped"
    if body.redact:
        doc = await run_in_threadpool(redact_canonical_doc, doc)
    return doc


@app.post("/document-map")
async def document_map(doc: CanonicalDoc, job_id: str) -> dict[str, bool]:
    """Publishes the run map of `job_id` from a given document, without ingesting or leveling it: a job served from the result cache
    skips both, so the orchestrator hands the cached document here. No model call; a no-op (published: false) unless live
    progress is on."""
    if not settings.live_progress:
        return {"published": False}
    return {
        "published": await run_in_threadpool(publish_document_map, _narration_redis, job_id, doc)
    }


@app.post("/source-excerpt", response_model=SourceExcerpt)
async def source_excerpt(
    file: UploadFile,
    start_offset: int,
    end_offset: int,
    page: int | None = None,
    extent: Literal["span", "section"] = "span",
    row_hint: str | None = None,
    languages: str = "eng",
    block_id: str | None = None,
    last_block_id: str | None = None,
) -> SourceExcerpt:
    """The original wording a stored item's SourceRef points at (the review dialog's evidence strip). Re-parses the uploaded
    original with the pipeline's own loader path, since the offsets index extracted text, not file bytes. Read-only, no model
    call; an empty or unmatched span answers kind "unavailable", never invented text. See app/source_excerpt.py."""
    # Same bounded streaming upload as /ingest, hashing as it goes so the parsed document can be reused by content.
    max_bytes = settings.max_upload_size_mb * 1024 * 1024
    filename = file.filename or ""
    digest = hashlib.sha256()
    total_bytes = 0
    with tempfile.NamedTemporaryFile(suffix=Path(filename).suffix, delete=False) as tmp:
        tmp_path = tmp.name
        while chunk := await file.read(_UPLOAD_READ_CHUNK_BYTES):
            total_bytes += len(chunk)
            if total_bytes > max_bytes:
                Path(tmp_path).unlink(missing_ok=True)
                raise HTTPException(
                    status_code=413,
                    detail=f"file exceeds the {settings.max_upload_size_mb}MB upload limit",
                )
            digest.update(chunk)
            tmp.write(chunk)
    languages = tesseract_languages(languages)
    cache_key = f"{digest.hexdigest()}\x00{Path(filename).suffix.lower()}\x00{languages}"
    # The parse owns the temp file (it removes it when done): if the caller gives up on a slow parse, this request is cancelled, but the
    # parse thread keeps running and must still have its file, so it finishes, fills the cache and the next open is instant.
    doc = await run_in_threadpool(parse_cached, cache_key, filename, tmp_path, languages, cleanup=True)
    return excerpt_for_span(
        doc, start_offset, end_offset, page=page, extent=extent, row_hint=row_hint, block_id=block_id, last_block_id=last_block_id
    )


_VISION_SKIP_EXPLANATIONS = {
    "model_not_vision_capable": "the selected model does not support image input",
    "skip_vision_requested": "vision was explicitly turned off for this job",
    "no_user": "no submitting user identity was available to resolve the model",
    "vision_client_unavailable": "no vision client was available",
    "baseline_mode": "baseline mode never uses AI",
    "breaker_tripped": "several consecutive vision calls failed",
}


def _append_vision_disabled_warning(
    tree: WorkItemTree,
    doc: CanonicalDoc,
    mode: str,
) -> WorkItemTree:
    """Sub-fix (i) of issue 4(b): a single TREE-level warning (never one per
    figure) explaining every one of this tree's uncaptioned_figure_ids at
    once, whenever vision never even ran for this document (doc.vision_active
    is False, set once by /ingest -- see CanonicalDoc.vision_active's own
    docstring for why this is carried on `doc` rather than a new /level query
    param) AND the document actually has at least one figure (a figure-less
    document has nothing this warning would explain). Applied uniformly to
    BOTH mode's builders from this one call site in /level, rather than
    threaded into build_survey_tree/build_baseline_tree separately -- those
    have several internal return points each (headingless/flat-list/
    structured for BASELINE); wrapping the route's own return value here
    guarantees exactly one emission per request regardless of which internal
    path produced the tree.

    Gated to `mode == "survey"` only (final whole-branch review finding):
    BASELINE mode never activates vision by design (see the `vision_active`
    computation above, which requires `mode == "survey"`), so `doc.
    vision_active` is unconditionally False for every BASELINE job with at
    least one figure -- this is an expected, permanent, non-actionable fact
    for that mode, not something worth flagging on literally every BASELINE
    run. SURVEY jobs where vision was explicitly turned off still get the
    warning, since there it reflects a real per-job configuration choice
    worth surfacing."""
    breaker_tripped = doc.vision_skip_reason == "breaker_tripped"
    if mode == "survey" and doc.figures and (not doc.vision_active or breaker_tripped):
        reason = doc.vision_skip_reason
        explanation = _VISION_SKIP_EXPLANATIONS.get(
            reason or "", "vision captioning was disabled for this run"
        )
        if breaker_tripped:
            message = (
                f"Figure captioning stopped early -- {explanation}. Figures from that point on have no "
                "description; check that the selected model supports images and that the model backend is reachable."
            )
        else:
            message = (
                f"Vision captioning was disabled for this run ({explanation}) -- "
                f"{len(doc.figures)} figure(s) have no description as a result."
            )
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.VISION_CAPTIONING_DISABLED,
                message,
                detail={"reason": reason, "figureCount": len(doc.figures)},
            )
        )
    return tree


def _check_requirement_coverage(tree: WorkItemTree, doc: CanonicalDoc) -> WorkItemTree:
    """Adds a warning when requirements the document numbers with its own code are in no Requirement item, and says, on the missing
    Customer ID warning, when the document does number its requirements (leveling/document_grammar.py). Then the proof checks: a tree that
    contradicts the document (leveling/tree_proof.py) is flagged, whatever built it."""
    rulebook = _rulebook_of(doc)
    warning = requirement_coverage(doc, tree.nodes, rulebook)
    if warning is not None:
        tree.warnings.append(warning)
    tree.warnings.extend(proof_warnings(doc, tree, rulebook))
    shape = document_code_shape(doc, rulebook)
    if shape is not None:
        tree.warnings = [
            w.model_copy(
                update={
                    "raw": f"{len(w.node_ids)} Requirement(s) have no Customer ID, although the document numbers its requirements "
                    f"(codes shaped like {shape.shape}, e.g. {', '.join(shape.examples[:3])}); none was invented -- check each one "
                    "and add its code if the document gives it one.",
                    "detail": {**(w.detail or {}), "documentCodeShape": shape.shape},
                }
            )
            if w.kind == WarningKind.MISSING_SOURCE_REFERENCE
            else w
            for w in tree.warnings
        ]
    return tree


def _enforce_requirement_only_fields(tree: WorkItemTree) -> WorkItemTree:
    """Customer ID (WorkItemNode.customer_id), classification
    (WorkItemNode.tags), and the SE coverage reference
    (WorkItemNode.se_coverage_ref) are all per-Requirement attributes --
    never applied to Epic/Feature. Customer ID is additionally never
    fabricated when no real document-authored identifier exists;
    se_coverage_ref is never auto-populated at all, under any
    circumstance (always None out of ingestion -- see its own docstring).
    Every node-construction site in tree_builder.py/id_tree_builder.py/
    llm_leveling.py already gets this right on its own, but this belt-and-
    suspenders pass, applied uniformly to BOTH mode's builders from this
    one call site (same VISION_CAPTIONING_DISABLED precedent immediately
    above -- fires exactly once regardless of BASELINE/SURVEY mode or
    which internal builder path produced the tree), makes the invariant
    provable rather than dependent on every current and future
    construction site individually staying correct.

    Non-Requirement nodes: customer_id/se_coverage_ref forced to None,
    tags forced to [] unconditionally (Epic/Feature never carry any of
    these, even if some future change accidentally set one). A stripped
    Epic/Feature value is a silently-corrected internal invariant, not
    reviewer-actionable, so it gets no warning -- unlike customer_id below.
    se_coverage_ref never warns even on a Requirement: unlike a missing
    Customer ID, an absent SE coverage reference is the expected default
    (nothing to extract, ever), not a review-worthy gap.

    Requirement nodes with no customer_id: left as None (never invented),
    but flagged in ONE tree-level MISSING_SOURCE_REFERENCE warning listing
    every affected node -- matching this codebase's established one-per-
    tree, not one-per-node, dedup convention (see DROPPED_BLOCKS/
    ZERO_NODES).

    Guards against a value that both stage 1 (model self-report) and
    stage 3 (table-fallback extraction) can individually pass as verbatim-
    grounded and yet still be wrong -- e.g. a recurring product/variant
    name mentioned in the source text, mistaken for a per-row customer-
    assigned identifier. Neither stage has visibility into what value
    landed on any OTHER node, so this whole-tree pass is the only layer
    that can catch it: a genuine customer ID is unique to ONE requirement
    by definition, so any value shared by 2+ nodes ACROSS THE WHOLE TREE
    gets stripped from every node that carries it (never guessing which,
    if any, is genuinely correct), flagged via its own
    DUPLICATE_CUSTOMER_ID warning, separate from MISSING_SOURCE_REFERENCE
    (that one means "no id was ever offered"; this one means "an id WAS
    offered but couldn't be trusted"). Computed BEFORE the missing-id loop
    above, over the ORIGINAL per-node values, so a node stripped here is
    reported only in the duplicate warning, not double-counted as merely
    "missing" too. Confirmed live case and the two prior mechanisms this
    backstops: docs/handoff-heading-tier-detector-and-customer-id-fixes.md."""
    customer_id_counts: dict[str, int] = {}
    for node in tree.nodes:
        if node.type == WorkItemType.REQUIREMENT and node.customer_id:
            customer_id_counts[node.customer_id] = customer_id_counts.get(node.customer_id, 0) + 1
    duplicate_values = {value for value, count in customer_id_counts.items() if count > 1}

    missing_node_ids: list[str] = []
    duplicate_node_ids_by_value: dict[str, list[str]] = {}
    for node in tree.nodes:
        if node.type != WorkItemType.REQUIREMENT:
            node.customer_id = None
            node.tags = []
            node.se_coverage_ref = None
        elif node.customer_id in duplicate_values:
            duplicate_node_ids_by_value.setdefault(node.customer_id, []).append(node.local_id)
            node.customer_id = None
        elif node.customer_id is None:
            missing_node_ids.append(node.local_id)
    for value, node_ids in duplicate_node_ids_by_value.items():
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.DUPLICATE_CUSTOMER_ID,
                f"Customer ID '{value}' was reported on {len(node_ids)} different Requirements -- "
                "a real customer ID is unique to one requirement, so it was removed from all of them "
                "rather than guessing which (if any) is correct; review and add the real ID manually "
                "if the source document has one.",
                node_ids=node_ids,
                detail={"duplicateValue": value},
            )
        )
    if missing_node_ids:
        tree.warnings.append(
            IntegrityWarning.make(
                WarningKind.MISSING_SOURCE_REFERENCE,
                f"{len(missing_node_ids)} Requirement(s) have no document-authored Customer ID / "
                "source-requirement-number -- none was invented; review and add one manually if the "
                "source document has one that couldn't be automatically extracted.",
                node_ids=missing_node_ids,
            )
        )
    return tree


def _rulebook_of(doc: CanonicalDoc) -> FileRulebook | None:
    """The rulebook the orchestrator stored for this file and sent in the body (None: not studied; an empty one: studied, nothing learned)."""
    if doc.rulebook is None:
        return None
    try:
        return rulebook_from_json(doc.rulebook)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=f"the rulebook sent with the document is not valid: {error}") from None


def _check_stated_structure(tree: WorkItemTree, doc: CanonicalDoc, include_model: bool = True) -> WorkItemTree:
    """Adds a RULEBOOK_MISMATCH warning when the finished tree disagrees with the types and parents the file states (leveling/rule_builder.py).
    Best effort by design: the check only reports, so if it cannot run the job still completes, and the failure is logged, never swallowed."""
    try:
        tree.warnings.extend(verify_tree_against_rules(doc, tree))
        rulebook = _rulebook_of(doc)
        if rulebook is not None and rulebook.tables and include_model:
            # Tables read by the stored rulebook's rules (the recognised ones were checked above).
            model_rules = {
                t: r for t, r in study_tables(doc, rulebook).items() if t in rulebook.tables and t not in study_tables(doc)
            }
            tree.warnings.extend(verify_tree_against_rules(doc, tree, model_rules))
    except Exception:
        logger.exception("the stated-structure check could not run")
    return tree


async def _survey_client(model: str | None, user_id: str | None) -> OrchestratorLlmClient:
    """The LLM client of a SURVEY run for `model`: its context window is sized the same way the whole-document gate sizes it (see _survey_level),
    so the job and the wizard's study read the document with identical settings."""
    probe_client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=model,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    num_ctx = (
        await run_in_threadpool(_resolve_caps, model, probe_client, user_id)
    ).context_budget_tokens
    client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=model,
        num_ctx=num_ctx,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
        cache=_llm_response_cache,
    )
    return client


async def _survey_level(
    doc: CanonicalDoc,
    model: str | None,
    user_id: str | None,
    link_type_catalog: str | None,
    job_id: str | None,
    primer_context: str | None,
    rubric_report: dict,
    impact_framing: str | None = None,
    org_scope: str | None = None,
) -> WorkItemTree:
    """The SURVEY run of /level: the clients for the job's model, then the build in the threadpool. The caller owns the cancellation scope.
    `rubric_report` is filled with the rubric the job was scored with."""
    # One real client instance satisfies SurveyModelClient (and every
    # other build_survey_tree Protocol). run_in_threadpool:
    # OrchestratorLlmClient's HTTP calls are synchronous (httpx.Client,
    # not an async client) — calling build_survey_tree inline in this
    # async route would block ingestion's single-worker event loop for
    # the whole job's duration, starving every other concurrent request
    # (including /health). Moving the blocking work to FastAPI's
    # threadpool keeps the loop free.
    # link_type_catalog arrives as a JSON-encoded query param (matches
    # the existing lightweight query-param style user_id here already
    # uses) rather than restructuring the request body around
    # CanonicalDoc — the orchestrator is the only caller that populates it.
    # model is an optional per-job override of the orchestrator's own
    # LLM_CHAT_MODEL default (see OpenWebUiClient.chat's opts.model) --
    # unset means "use whatever the orchestrator is configured with",
    # matching pre-model-selection behavior exactly. Also resolved by
    # build_survey_tree's own _resolve_caps(model) for branch-size cap +
    # tool-calling capability (§5c/§6).
    # num_ctx (§6 of the whole-document redesign): Ollama's actual
    # runtime context window isn't what a model's architectural max
    # implies -- without setting it explicitly, Ollama truncates to its
    # own small default regardless of how large a prompt this proxies,
    # so the §3 whole-document gate's promise ("fits budget -> analyzed
    # in one call") wouldn't actually hold for a local model. Sized from
    # the SAME _resolve_caps(model) budget build_survey_tree itself uses
    # for the gate decision, so num_ctx and the gate never disagree. A
    # genuine OpenAI-compat backend (the production frontier-model
    # proxy) ignores this unrecognized field -- harmless to always send.
    # caps_client=probe_client: _resolve_caps's optional live /api/show
    # lookup (for a model NOT already in _MODEL_CAPS) is a real,
    # synchronous httpx.Client HTTP call (same convention as every
    # other OrchestratorLlmClient method) -- run in its OWN threadpool
    # dispatch, never inline in this async route, for the exact reason
    # build_survey_tree's own call below is already threadpool-
    # dispatched. probe_client needs no num_ctx of its own (show_model's
    # request doesn't use it); construction itself is cheap/sync
    # (no I/O), so building a second instance below with the now-known
    # num_ctx is simpler than mutating this one after the fact.
    client = await _survey_client(model, user_id)
    catalog = json.loads(link_type_catalog) if link_type_catalog else None
    tree = await run_in_threadpool(
        _build_survey_tree_with_scoring,
        doc,
        client,
        user_id,
        catalog,
        job_id,
        model,
        primer_context,
        rubric_report,
        # Only when the target has a business-impact field / an organisation knowledge base: every other run keeps the call it always made.
        **({"impact_framing": impact_framing} if impact_framing else {}),
        **({"org_scope": org_scope} if org_scope else {}),
    )
    tree = await run_in_threadpool(_with_requirement_titles, tree, _rulebook_of(doc), client, user_id)
    # With AI review offers wording changes for the items the document's grammar built; they are never applied (app.leveling.suggestions).
    await run_in_threadpool(write_suggestions, tree.nodes, client, tree.warnings, user_id)
    return tree


def _needs_model_passes(tree: WorkItemTree) -> bool:
    """Whether the tree has anything the model passes after the build work on: grammar-built requirements to title, items the build left
    without a parent (R1), or titles it had to shorten (R6)."""
    return any(
        n.verbatim and n.type == WorkItemType.REQUIREMENT or was_shortened(n) for n in tree.nodes
    ) or any(w.kind == WarningKind.CATCHALL_EPIC_WRAP for w in tree.warnings)


def _with_requirement_titles(tree: WorkItemTree, rulebook: FileRulebook | None, client, user_id: str | None) -> WorkItemTree:  # noqa: ANN001
    """The model passes after the build, in both modes (owner rules, 2026-11-26), all fail-open: code's result stays when a pass fails.
    First the parents of the items the build left without one (app.leveling.parent_choice, R1); then short titles for the requirements the
    document's grammar built, unless the study found the file gives each requirement its own title (title policy "extract"), and for every
    title the build had to shorten to the Azure DevOps limit, whatever the policy (app.leveling.requirement_titles, R6)."""
    choose_parents(tree.nodes, tree.warnings, client, user_id)
    document = rulebook.document if rulebook is not None else None
    write_requirement_titles(
        tree.nodes,
        client,
        tree.warnings,
        user_id,
        settings.survey_chunk_concurrency,
        grammar_requirements=getattr(document, "title_policy", None) != "extract",
    )
    return tree


# How often a streamed /level sends a heartbeat line while its run works.
LEVEL_HEARTBEAT_SECONDS = 15.0


def _budget_failure_detail(detail: str | None) -> str:
    """What a run stopped by a used-up token budget reports. It carries the code the orchestrator stores as the job's failure class."""
    text = (detail or "the token budget is used up").strip()
    return text if "LLM_BUDGET_EXCEEDED" in text else f"LLM_BUDGET_EXCEEDED: {text}"


def _raise_if_budget_stopped(token: job_cancel.CancelToken) -> None:
    """A run whose token was cancelled for a used-up budget is a failure, never a result: its stages are fail-open, so what comes back
    is a tree missing whatever the refused calls would have produced."""
    if token.cancelled and token.reason == job_cancel.BUDGET_REASON:
        raise HTTPException(status_code=402, detail=_budget_failure_detail(token.reason_detail))


def _level_failure(request: Request, exc: Exception) -> tuple[int, str]:
    """A failed streamed run as the (status, detail) the plain route's handlers give the same failure."""
    if isinstance(exc, HTTPException):
        return exc.status_code, str(exc.detail)
    if isinstance(exc, job_cancel.LlmBudgetExceeded):
        return 402, _budget_failure_detail(str(exc))
    logger.exception("Unhandled exception in %s", request.url)
    _publish_job_failed(request, exc)
    return (502 if isinstance(exc, ValueError) else 500), describe_exception(exc)


def _level_result(doc: CanonicalDoc, tree: WorkItemTree, rubric_report: dict) -> dict:
    final = _check_requirement_coverage(_enforce_requirement_only_fields(_append_vision_disabled_warning(tree, doc, "survey")), doc)
    return {
        "tree": final.model_dump(mode="json", by_alias=True),
        "rubric": {
            "version": rubric_report.get("version") or None,
            "degraded": bool(rubric_report.get("degraded")),
        },
    }


class PrestudyRequest(BaseModel):
    doc: CanonicalDoc
    # A user's edit to check against the document (no model is asked); absent: the model is asked how the file states its structure.
    rulebook: dict | None = None
    model: str | None = None
    votes: int | None = Field(default=None, ge=1, le=5)
    # The user asked to read the file again: the model is asked afresh, its earlier answers are not reused.
    fresh: bool = False


class PrestudyResponse(BaseModel):
    rulebook: dict
    hash: str
    version: str
    source: str  # "model" (learned), "user" (an edit that passed the checks) or "none" (nothing learned)
    rules: list[str]  # how each table will be read, in plain words, for the wizard
    warnings: list[IntegrityWarning]
    # What the rules make of this file, for the wizard to check them against it: counts, a few items, the rows not imported. Display only:
    # not part of the rulebook, its hash or prestudy_version().
    details: dict | None = None


def _prestudy_response(
    doc: CanonicalDoc,
    rulebook: FileRulebook,
    source: str,
    warnings: list[IntegrityWarning],
    sheet_client: object | None = None,
    user_id: str | None = None,
) -> PrestudyResponse:
    rules: list[str] = []
    tables: list[dict] = []
    by_table = study_tables(doc, rulebook)  # once: it reads every table of the file
    for table in doc.tables:
        name = table.caption or f"Table {table.id}"
        rule = by_table.get(table.id)
        if rule is None:
            continue
        how = "recognised headings" if rule.origin == "stated" else "your edit" if source == "user" else "read by the model"
        rules.append(f"{name}: {rule.describe()} ({how})")
        tables.append(table_details(table, rule))
    document = rulebook.document
    document_part = None
    if document is not None:
        rules += [f"Headings that begin with '{r.label}{r.separator}' are {r.type}s." for r in document.labels]
        rules += [f"Headings at depth {depth + 1} are {name}s." for depth, name in document.depth_types]
        document_part = document_details(doc, document)
    # The new-job page's verdict, decisions and outline, for every file type (app.study.reading): a plain sheet is read with the job's own
    # sheet study, so the page shows the tree the job builds.
    reading = file_reading(doc, rulebook, sheet_client, user_id)
    customer_code = customer_code_details(doc, rulebook.customer_code, rulebook)
    details = {"approximate": document_part is not None, "tables": tables, "document": document_part, "reading": reading, "customer_code": customer_code}
    return PrestudyResponse(
        rulebook=rulebook_to_json(rulebook),
        hash=rulebook.hash,
        version=prestudy_version(),
        source=source,
        rules=rules,
        warnings=warnings,
        details=details,
    )


@app.get("/prestudy/version")
async def prestudy_version_route() -> dict:
    """How a file is studied right now (prompts, schemas, votes, code pass): a rulebook stored under another version is not reused."""
    return {"version": prestudy_version()}


@app.post("/prestudy", response_model=PrestudyResponse)
async def prestudy_route(
    request: Request,
    body: PrestudyRequest,
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
    # The Open WebUI file the orchestrator uploaded for this study (the hybrid route): attached to the model's calls beside the profile.
    x_file_id: str | None = Header(default=None, alias="X-Req2Ado-File-Id"),
    # The job the reading is for, when a job asks (not the wizard): its live screen names the step instead of a silent Parse.
    job_id: str | None = None,
) -> PrestudyResponse:
    """How a file states its structure. With `rulebook`: checks a user's edit against the document (no model). Without: asks the model (the file's own
    row, column and heading numbers in a bounded profile, its answers validated against the whole file and voted), and returns the rulebook it can stand
    behind, or an empty one. Never fails for a model that fails: the warnings say what happened."""
    user_id = resolve_user_id(x_user_id)
    doc = body.doc
    if body.rulebook is not None:
        try:
            rulebook = rulebook_from_json(body.rulebook, origin="user")
        except ValueError as error:
            raise HTTPException(status_code=422, detail=f"the rules are not valid: {error}") from None
        reason = check_rulebook(doc, rulebook)
        if reason is not None:
            raise HTTPException(status_code=422, detail=reason)
        # A plain sheet's reading uses the job's sheet study (no model is asked about the edit itself).
        sheet_client = await _survey_client(body.model, user_id) if not doc.blocks and doc.tables else None
        return await run_in_threadpool(_prestudy_response, doc, rulebook, "user", [], sheet_client, user_id)
    if job_id is not None:
        NarrationPublisher(_narration_redis, job_id).publish(
            LevelingProgress(phase="learn_layout", branch_index=None, branch_count=0, blocks_done=0, blocks_total=0, kb_grounded=False, kb_citations=[])
        )
    client = await _survey_client(body.model, user_id)
    client.study_file_id = x_file_id or None
    client.study_fresh = body.fresh
    # The caller going away (the wizard stopped waiting or changed the file, the orchestrator gave up) cancels the study: no further vote is
    # asked, and its answer is not returned (the orchestrator stores the rulebook, so nothing is kept).
    with job_cancel.cancellation_scope() as cancel_token:
        async with job_cancel.watch_for_disconnect(request, cancel_token):
            try:
                rulebook, warnings = await run_in_threadpool(prestudy, doc, client, user_id, body.votes)
            except job_cancel.JobCancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the study was cancelled"
                ) from None
        if cancel_token.cancelled:
            raise HTTPException(
                status_code=499, detail="the caller disconnected; the study was cancelled"
            )
    # "none" says the MODEL learned nothing; the customer-code pass is code, added after, and does not change that.
    source = "none" if rulebook.is_empty() else "model"
    rulebook = with_proposed_customer_code(doc, rulebook, source)
    return await run_in_threadpool(_prestudy_response, doc, rulebook, source, warnings, client, user_id)


class CustomerCodeStudyRequest(BaseModel):
    doc: CanonicalDoc


@app.post("/customer-code/study")
async def customer_code_study_route(body: CustomerCodeStudyRequest) -> dict:
    """The customer-code pass of the study on its own (owner decision 2026-12-17): by code, no model, so it is cheap and the same for every engine.
    `rule` is the proposal (the rule's JSON form) or null when no column fits; `details` lists every candidate column for the wizard."""
    doc = body.doc
    proposal = propose_customer_code(doc)
    return {
        "rule": customer_code_to_json(proposal) if proposal is not None else None,
        "details": customer_code_details(doc, proposal),
    }


def _study_progress(job_id: str | None) -> Callable[[int, int], None] | None:
    """Publishes the Study's reading as the job's study stage (windows accounted for of windows to read); None without a job."""
    if job_id is None:
        return None
    publisher = NarrationPublisher(_narration_redis, job_id)

    def report(done: int, total: int) -> None:
        publisher.publish(
            LevelingProgress(
                phase="study_window",
                branch_index=None,
                branch_count=0,
                blocks_done=done,
                blocks_total=total,
                kb_grounded=False,
                kb_citations=[],
            )
        )

    return report


class StudyRequest(BaseModel):
    doc: CanonicalDoc  # its rulebook, when the file was pre-studied, decides which tables state their items' types
    model: str | None = None
    file_context: bool = False  # a With AI review job: also describe a spreadsheet for the AI and the reviewer (Study.file_context)
    notes: str | None = Field(default=None, max_length=1000)  # what the person said about the file, for that description


@app.get("/study/version")
async def study_version_route() -> dict:
    """How a Study is made right now (window reading, orientation prompt, code pass): a Study cached under another version is not reused."""
    return {"version": study_result_version()}


# How often a streamed /study sends a heartbeat line (with how many windows are read) while it reads.
STUDY_HEARTBEAT_SECONDS = 2.0


@app.post("/study", response_model=None)
async def study_route(
    request: Request,
    body: StudyRequest,
    job_id: str | None = None,  # the job the reading is for: its study stage counts the windows; absent (the wizard): no job progress
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
) -> Study | StreamingResponse:
    """One reading of the document (app.leveling.study): the grounded facts, a short orientation and each stated table's vocabulary. Never
    fails for a model that fails: the stats and warnings say what was read.

    Asked with `Accept: application/x-ndjson` (the wizard, which shows how far the reading is): streamed as heartbeat lines that carry
    `windowsDone`/`windowsTotal`, then one `{"type":"result","study":{...}}` line (or an error line); closing the stream cancels the reading.
    Otherwise one JSON response, the caller going away cancelling the reading (499)."""
    user_id = resolve_user_id(x_user_id)
    doc = body.doc
    rulebook = _rulebook_of(doc)
    client = await _survey_client(body.model, user_id)
    progress = {"windowsDone": 0, "windowsTotal": 0}
    report_job = _study_progress(job_id)

    # The summary of the file is one more call after the parts are read: counted as a step, so the job page never shows the
    # reading as complete while that call is still open.
    summary_steps = 1 if body.file_context else 0

    def on_progress(done: int, total: int) -> None:
        progress.update(windowsDone=done, windowsTotal=total)
        if report_job is not None:
            report_job(done, total + summary_steps)

    def run() -> Study:
        study = build_study(
            doc,
            client,
            user_id,
            body.model,
            rulebook=rulebook,
            file_context=body.file_context,
            notes=body.notes,
            store=_study_store,
            limiter=_study_limiter,
            timings=_study_timings,
            cache=_study_result_cache,
            on_progress=on_progress,
            # Shown while the study's first call waits in the model server's queue (another reading goes first): not reading yet.
            on_waiting=lambda waiting: progress.update(waitingForModel=waiting),
        )
        total = progress["windowsTotal"]
        if summary_steps and total and report_job is not None:
            report_job(total + summary_steps, total + summary_steps)
        return study

    if NDJSON in request.headers.get("accept", ""):
        token = job_cancel.CancelToken()

        async def work() -> dict:
            with job_cancel.cancellation_scope(token):
                study = await run_in_threadpool(run)
            return {"study": study.model_dump(mode="json")}

        def describe(exc: Exception) -> tuple[int, str]:
            if isinstance(exc, job_cancel.JobCancelled):
                return 499, "the caller disconnected; the study was cancelled"
            logger.exception("Unhandled exception in %s", request.url)
            return 500, describe_exception(exc)

        return StreamingResponse(
            ndjson_stream(
                work, token, heartbeat_seconds=STUDY_HEARTBEAT_SECONDS, describe_failure=describe, status=lambda: dict(progress)
            ),
            media_type=NDJSON,
        )
    # The caller going away cancels the reading: no further window is asked, and a run that was cancelled stores nothing.
    with job_cancel.cancellation_scope() as cancel_token:
        async with job_cancel.watch_for_disconnect(request, cancel_token):
            try:
                study = await run_in_threadpool(run)
            except job_cancel.JobCancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the study was cancelled"
                ) from None
        if cancel_token.cancelled:
            raise HTTPException(
                status_code=499, detail="the caller disconnected; the study was cancelled"
            )
    return study


@app.post("/level", response_model=WorkItemTree)
async def level(
    request: Request,
    response: Response,
    doc: CanonicalDoc,
    mode: str = "baseline",
    link_type_catalog: str | None = None,
    model: str | None = None,
    job_id: str | None = None,
    # Which Azure DevOps field the business-impact drafts go to, as the orchestrator's target profile resolved it ("justification" /
    # "impact_assessment"); omitted when the project has neither, and then nothing is drafted (SURVEY only).
    impact_framing: str | None = None,
    # Identity and the document overview travel in headers (see app.request_identity), never in the URL.
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
    x_primer_context: str | None = Header(default=None, alias=PRIMER_HEADER),
    # The caller's organisation knowledge base (app.kb.scopes), read beside the user's own when ORG_KB_ENABLED is on.
    x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER),
) -> WorkItemTree:
    user_id = resolve_user_id(x_user_id)
    org_scope = resolve_org_scope(x_kb_org_scope)
    primer_context = resolve_primer_context(x_primer_context)
    rulebook = _rulebook_of(doc)  # fail fast on a rulebook that does not parse
    # The stored rulebook was studied on another parse (the wizard's study, an earlier ingestion version, a user's edit): it is used only if the
    # document this job parsed still passes the checks a model's answer had to pass. Otherwise this run reads the file by its recognised
    # conventions (an empty rulebook: studied, so SURVEY does not ask the model again) and the tree says why; the job does not fail.
    stale_rulebook: list[IntegrityWarning] = []
    reason = check_rulebook(doc, rulebook) if rulebook is not None else None
    if reason is not None:
        stale_rulebook.append(
            IntegrityWarning.make(
                WarningKind.PRESTUDY_REJECTED,
                f"The stored reading of how this file states its items was not used: {reason}. The file was read by its recognised headings "
                "and its shape instead; study the file again to use its own rules.",
                detail={"source": "the stored rulebook", "reason": reason},
            )
        )
        rulebook = FileRulebook()
        doc.rulebook = rulebook_to_json(rulebook)
    if mode == "survey":
        if NDJSON in request.headers.get("accept", ""):
            # Streamed: heartbeats while the run works, then one result (or error) line. The caller's limit is silence, not total time;
            # closing the stream cancels the run (see app.level_stream).
            token = job_cancel.CancelToken()

            async def work() -> dict:
                with job_cancel.cancellation_scope(token):
                    rubric_report: dict = {}
                    tree = await _survey_level(
                        doc,
                        model,
                        user_id,
                        link_type_catalog,
                        job_id,
                        primer_context,
                        rubric_report,
                        impact_framing,
                        org_scope,
                    )
                _raise_if_budget_stopped(token)
                tree.warnings.extend(stale_rulebook)
                return await run_in_threadpool(_level_result, doc, tree, rubric_report)

            return StreamingResponse(
                ndjson_stream(
                    work,
                    token,
                    heartbeat_seconds=LEVEL_HEARTBEAT_SECONDS,
                    describe_failure=lambda exc: _level_failure(request, exc),
                ),
                media_type=NDJSON,
            )
        # The caller (the orchestrator's request) going away cancels this run: its remaining model calls are not made.
        with job_cancel.cancellation_scope() as cancel_token:
            async with job_cancel.watch_for_disconnect(request, cancel_token):
                rubric_report: dict = {}
                try:
                    tree = await _survey_level(
                        doc,
                        model,
                        user_id,
                        link_type_catalog,
                        job_id,
                        primer_context,
                        rubric_report,
                        impact_framing,
                        org_scope,
                    )
                except job_cancel.LlmBudgetExceeded as exc:
                    raise HTTPException(
                        status_code=402, detail=_budget_failure_detail(str(exc))
                    ) from None
            _raise_if_budget_stopped(cancel_token)
            if cancel_token.cancelled:
                raise HTTPException(
                    status_code=499, detail="the caller disconnected; the run was cancelled"
                )
        # Which rubric the job was scored with (and whether it got the one it should have): the result cache keys on it, not on whatever the
        # user's rubric is by the time the job ends.
        response.headers["X-Req2Ado-Rubric-Version"] = rubric_report.get("version") or ""
        if rubric_report.get("degraded"):
            response.headers["X-Req2Ado-Rubric-Degraded"] = "1"
        tree.warnings.extend(stale_rulebook)
        return _check_requirement_coverage(
            _enforce_requirement_only_fields(
                _check_stated_structure(_append_vision_disabled_warning(tree, doc, mode), doc, include_model=False)
            ),
            doc,
        )
    # A spreadsheet is read by the model too, both modes (owner decision 11): a plain sheet is studied once and built as its own tree
    # (build_baseline_tree's sheet_study_client). Fail-open: with no model client the sheet is built as before.
    client = None
    if user_id and not doc.blocks and doc.tables:
        try:
            client = await _survey_client(model, user_id)
        except Exception as exc:  # noqa: BLE001 -- fail-open: the sheet is built from what the code reads alone
            logger.warning("Spreadsheet study skipped: no model client (%s)", type(exc).__name__)
    tree = await run_in_threadpool(build_baseline_tree, doc, rulebook, True, client, user_id)
    tree.warnings.extend(stale_rulebook)
    # Both modes read the file with AI (owner decision, 2026-11-25): a job's requirements get short titles. A call without a user (the
    # wizard's left-out preview) has no model of its own and keeps the extracted titles.
    if user_id and _needs_model_passes(tree):
        try:
            client = client or await _survey_client(model, user_id)
        except Exception as exc:  # noqa: BLE001 -- fail-open: titles are an enhancement, never a dependency of the tree
            logger.warning("Requirement titles skipped: no model client (%s)", type(exc).__name__)
            tree.warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_CALL_FAILED,
                    "Short titles could not be written: no AI model was available. The requirements keep the title taken from their text.",
                    detail={"pass": "requirement_titles"},
                )
            )
        else:
            tree = await run_in_threadpool(_with_requirement_titles, tree, rulebook, client, user_id)
    return _check_requirement_coverage(
        _enforce_requirement_only_fields(_check_stated_structure(_append_vision_disabled_warning(tree, doc, mode), doc)),
        doc,
    )


class RelativeItem(BaseModel):
    """A parent or child of the item being scored, as the model reads it beside the item."""

    type: str = ""
    title: str = ""
    text: str = ""


class ScoreItemRequest(BaseModel):
    """CR-7d rescore: re-judge ONE already-formalized requirement's current
    title+description after a manual/AI-chat edit, without re-running the
    whole SURVEY pipeline. `category_checklist`, when supplied (the item's
    OWN previously-scored categoryScores keys), forces the rescore to judge
    the SAME rubric as the original scoring pass -- see
    score_single_requirement_text's own docstring."""

    description: str
    category_checklist: list[str] | None = None
    user_id: str | None = None
    model: str | None = None
    # The job's scoring background (its file context), so a rescore is told what the job's own scoring was. Used only when the
    # file_context_in_scoring setting is on.
    background: str | None = None
    # The item's place in the tree ({type, title, text} each; parents nearest first): the model grades it with them, as the job did
    # (owner rule, 2026-12-16). None: not known (an older orchestrator).
    parents: list[RelativeItem] | None = None
    children: list[RelativeItem] | None = None


def _relatives(parents: list[RelativeItem] | None, children: list[RelativeItem] | None) -> dict | None:
    """The item's parents and children as scoring sends them with it; None when the caller sent neither."""
    if parents is None and children is None:
        return None
    def view(item: RelativeItem) -> dict:
        # Descriptions come as stored (HTML): the model reads them as text, like the item itself.
        return {"type": item.type, "title": item.title, "text": description_for_model(item.text)}

    return {"parents": [view(p) for p in parents or []], "children": [view(c) for c in children or []]}


class ScoreItemResponse(BaseModel):
    quality_score: int | None
    quality_issues: list[str]
    quality_category_scores: dict[str, int] | None
    # The categories assessed without a score ({name: "not_applicable" | "insufficient_evidence"}); null when there are none.
    quality_category_status: dict[str, str] | None = None
    # SWEEP.md section 7's abstain channel, serialized as its plain string
    # value ('high'|'medium'|'low') rather than the enum -- this is the JSON
    # response the orchestrator's IngestionHttpClient.scoreItem parses. null
    # when the model said nothing usable (see scoring._parse_confidence).
    quality_confidence: str | None
    # Grading by the rubric's checks: one result per check and the categories with an unmet condition; null when not graded by checks.
    # A check-graded item's quality_score is the plain average of its graded categories (no weights). quality_category_weights: legacy.
    quality_checks: list[dict] | None = None
    quality_failed_categories: list[str] | None = None
    quality_category_weights: dict[str, float] | None = None


async def _rescoring_kb_context(user_id: str | None, text: str, org_scope: str | None = None) -> str | None:
    """The context a rescore is judged with: the same one the original scoring used (the user's KB profile: pass conditions and
    mandatory rules, small and constant), so a new score is comparable with the old one. Only a user without a profile falls back
    to chunks retrieved for the text (what every score used before profiles)."""
    if not user_id:
        return None
    # Same switch as the job's own scoring (_profile_for_job): a rescore must be judged in the frame the job was.
    profile = (
        await run_in_threadpool(_stored_rubric, user_id, org_scope)
        if settings.kb_profile_scoring
        else None
    )
    if profile is not None:
        _names, _definitions, context = scoring_inputs(profile)
        if context:
            return context
    # Blocking embed + vector-store calls: off the event loop, like every other blocking call here (a blocked loop fails /health).
    kb_context, _ = await run_in_threadpool(
        retrieve_context, user_id, description_for_model(text), _embed_client, _kb_reader(org_scope)
    )
    return kb_context


async def _rescoring_standard_requires(user_id: str | None, org_scope: str | None = None) -> frozenset[str]:
    """What the user's standard requires (app.kb.profile.standard_requires), from the profile the job was scored with, so a rescore
    judges the same categories the job did."""
    if not user_id or not settings.kb_profile_scoring:
        return frozenset()
    return standard_requires(await run_in_threadpool(_stored_rubric, user_id, org_scope))


async def _rescoring_check_sets(user_id: str | None, org_scope: str | None = None) -> list:
    """The rubric's check sets (app.kb.profile.category_check_sets) from the profile the job was scored with, so a rescore grades by the
    same checks the job did."""
    if not user_id or not settings.kb_profile_scoring:
        return []
    return category_check_sets(await run_in_threadpool(_stored_rubric, user_id, org_scope))


@app.post("/score-item", response_model=ScoreItemResponse)
async def score_item(body: ScoreItemRequest, x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER)) -> ScoreItemResponse:
    if not body.description.strip():
        raise HTTPException(status_code=400, detail="description must not be blank")
    org_scope = resolve_org_scope(x_kb_org_scope)
    kb_context = await _rescoring_kb_context(body.user_id, body.description, org_scope)
    # Mirrors /level's own construct-probe-then-construct-real pattern (see
    # that route's comment for why _resolve_caps's optional live /api/show
    # lookup must be threadpool-dispatched, not run inline in an async
    # route). Unlike main.py's two module-level singleton clients -- which
    # genuinely have no per-job model to probe against, and are documented
    # as correctly-by-design without numCtx -- this route DOES carry a real
    # model (body.model), so the same caps resolution applies directly.
    # top_k/min_p are the same model-independent Gemma4 repetition-collapse
    # mitigation constants every other correctly-configured client gets;
    # without them the sibling topK/minP forwarding fix inside
    # score_requirements_for_document (which this route reaches via
    # score_single_requirement_text) was silently inert on this route.
    probe_client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    num_ctx = (
        await run_in_threadpool(_resolve_caps, body.model, probe_client, body.user_id)
    ).context_budget_tokens
    client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        num_ctx=num_ctx,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    client.standard_requires = await _rescoring_standard_requires(body.user_id, org_scope)
    client.category_checks = await _rescoring_check_sets(body.user_id, org_scope)

    def _score() -> tuple:
        return score_single_requirement_text(
            body.description,
            client,
            _get_criteria_retriever(body.user_id),
            kb_context,
            body.category_checklist,
            user_id=body.user_id,
            relatives=_relatives(body.parents, body.children),
        )

    with scoring_background(body.background if settings.file_context_in_scoring else None):
        scored = await run_in_threadpool(_score)
    score, issues, category_scores, confidence, category_status = scored
    return ScoreItemResponse(
        quality_score=score,
        quality_issues=issues,
        quality_category_scores=category_scores,
        quality_category_status=category_status,
        quality_confidence=confidence.value if confidence is not None else None,
        quality_checks=getattr(scored, "checks", None),
        quality_failed_categories=getattr(scored, "failed_categories", None),
        quality_category_weights=getattr(scored, "weights", None),
    )


# How long a rewrite check waits for the model's prediction before answering with the warnings only.
REWRITE_PREDICTION_SECONDS = 60


class RewriteCompareRequest(BaseModel):
    """A proposed rewrite of one requirement, to be judged against the original before the user applies it."""

    original_title: str | None = None
    original_description: str
    proposed_title: str | None = None
    proposed_description: str
    # The item's own categories (its scored key-set), so both texts are judged against the rubric the job used.
    category_checklist: list[str] | None = None
    user_id: str | None = None
    model: str | None = None
    # Only the checks that need no model, answered at once: the prediction can take as long as a model call does.
    warnings_only: bool = False
    # The item's parents and children (see ScoreItemRequest): both versions are judged with them.
    parents: list[RelativeItem] | None = None
    children: list[RelativeItem] | None = None


def _score_view(scored: tuple) -> dict:
    score, issues, categories, confidence, category_status = scored
    return {
        "score": score,
        "issues": issues,
        "categoryScores": categories,
        "categoryStatus": category_status,
        "confidence": confidence.value if confidence is not None else None,
        # Grading by checks: each condition's result and the categories with an unmet one (no overall score then); null otherwise.
        "checks": getattr(scored, "checks", None),
        "failedCategories": getattr(scored, "failed_categories", None),
    }


@app.post("/rewrite/compare")
async def rewrite_compare(body: RewriteCompareRequest, request: Request, x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER)) -> dict:
    """Original and proposal scored in ONE call (one frame, one rubric, the profile's context), plus the deterministic checks of
    app.chat.rewrite_check. The delta is only meaningful because of that: two separate scorings were never comparable."""
    if not body.original_description.strip() or not body.proposed_description.strip():
        raise HTTPException(status_code=400, detail="both descriptions must be non-blank")
    warnings = check_rewrite(
        body.original_title,
        body.original_description,
        body.proposed_title,
        body.proposed_description,
    )
    nothing = {"score": None, "issues": [], "categoryScores": None, "categoryStatus": None, "confidence": None}
    if body.warnings_only:
        return {
            "before": nothing,
            "after": nothing,
            "delta": None,
            "categoryDeltas": {},
            "warnings": warnings,
        }
    org_scope = resolve_org_scope(x_kb_org_scope)
    kb_context = await _rescoring_kb_context(body.user_id, body.original_description, org_scope)
    checklist = body.category_checklist
    if not checklist and body.user_id and settings.kb_profile_scoring:
        names, _definitions, _context = scoring_inputs(
            await run_in_threadpool(_stored_rubric, body.user_id, org_scope)
        )
        checklist = names
    probe_client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    num_ctx = (
        await run_in_threadpool(_resolve_caps, body.model, probe_client, body.user_id)
    ).context_budget_tokens
    client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        num_ctx=num_ctx,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    client.request_timeout_seconds = REWRITE_PREDICTION_SECONDS + CAPPED_CALL_GRACE_SECONDS
    client.standard_requires = await _rescoring_standard_requires(body.user_id, org_scope)
    client.category_checks = await _rescoring_check_sets(body.user_id, org_scope)

    def _score() -> dict:
        return score_texts_together(
            {"before": body.original_description, "after": body.proposed_description},
            client,
            _get_criteria_retriever(body.user_id),
            kb_context,
            checklist,
            user_id=body.user_id,
            relatives=_relatives(body.parents, body.children),
        )

    try:
        # The prediction waits for the model at most REWRITE_PREDICTION_SECONDS (a 429 retry or a slow model can take minutes); past that
        # the user gets the warnings and no score, and the run is cancelled so it asks no further.
        with job_cancel.cancellation_scope() as token:
            # The reviewer moved to another item (the caller's connection closed): the run is cancelled, so its in-flight model call is
            # closed and no further one is asked.
            async with job_cancel.watch_for_disconnect(request, token):
                try:
                    scored = await asyncio.wait_for(
                        run_in_threadpool(_score), timeout=REWRITE_PREDICTION_SECONDS
                    )
                except TimeoutError:
                    token.cancel()
                    logger.warning(
                        "Rewrite prediction took longer than %ss; answering with the warnings only",
                        REWRITE_PREDICTION_SECONDS,
                    )
                    return {
                        "before": nothing,
                        "after": nothing,
                        "delta": None,
                        "categoryDeltas": {},
                        "warnings": warnings,
                    }
            if token.cancelled:
                # Nobody is waiting for the answer any more: never a score from a run that was stopped.
                logger.info("Rewrite prediction stopped: the caller went away")
                return {
                    "before": nothing,
                    "after": nothing,
                    "delta": None,
                    "categoryDeltas": {},
                    "warnings": warnings,
                }
    except Exception as exc:  # noqa: BLE001 -- the checks of the two texts need no model; only the prediction is lost
        logger.warning("Rewrite comparison could not be scored: %s", describe_exception(exc))
        return {
            "before": nothing,
            "after": nothing,
            "delta": None,
            "categoryDeltas": {},
            "warnings": warnings,
        }
    before, after = scored["before"], scored["after"]
    graded_by_checks = getattr(before, "checks", None) is not None and getattr(after, "checks", None) is not None
    if before is None or after is None or ((before[0] is None or after[0] is None) and not graded_by_checks):
        # Never a made-up comparison: without both scores there is no delta, but the warnings stand. Check-graded texts with no graded
        # category have no overall number: their categories are still compared, and the overall delta stays null.
        return {
            "before": _score_view(before) if before else nothing,
            "after": _score_view(after) if after else nothing,
            "delta": None,
            "categoryDeltas": {},
            "warnings": warnings,
        }
    shared = [name for name in (after[2] or {}) if name in (before[2] or {})]
    return {
        "before": _score_view(before),
        "after": _score_view(after),
        "delta": after[0] - before[0] if before[0] is not None and after[0] is not None else None,
        "categoryDeltas": {
            name: (after[2] or {})[name] - (before[2] or {})[name] for name in shared
        },
        "warnings": warnings,
    }


# How long "Why this score?" waits for the model before answering 504. The first real click took 97 s on Opus.
EXPLAIN_SECONDS = 120
# A capped call's connection to the orchestrator ends this long after the cap, so a call the caller stopped waiting for does not run on.
CAPPED_CALL_GRACE_SECONDS = 5


class ScoreExplainRequest(BaseModel):
    title: str | None = None
    description: str
    type: str | None = "Requirement"
    # The item's score per category (from its scoring pass); the weakest are explained unless `categories` names which.
    category_scores: dict[str, float] | None = None
    categories: list[str] | None = None
    # Where the item sits in the document (parents, neighbours, linked items, captions), as for the chat.
    context: dict | None = None
    user_id: str | None = None
    model: str | None = None


@app.post("/score-explain")
async def score_explain(body: ScoreExplainRequest, x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER)) -> dict:
    """The reason for each low category of an item, on demand: from the user's rubric (the knowledge base's pass conditions, as pinned by the
    user) when there is one, otherwise from the built-in rubric and its design philosophy. One model call; it explains, it never rewrites."""
    if not body.description.strip():
        raise HTTPException(status_code=400, detail="description must not be blank")
    rubric = (
        await run_in_threadpool(_stored_rubric, body.user_id, resolve_org_scope(x_kb_org_scope))
        if body.user_id
        else default_profile()
    )
    names = choose_categories(body.category_scores, body.categories)
    if not names:
        raise HTTPException(status_code=400, detail="the item has no category scores to explain")
    described = describe_categories(rubric, names, body.category_scores)
    basis, basis_tag = basis_for(rubric)
    probe_client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    num_ctx = (
        await run_in_threadpool(_resolve_caps, body.model, probe_client, body.user_id)
    ).context_budget_tokens
    client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        num_ctx=num_ctx,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    client.request_timeout_seconds = EXPLAIN_SECONDS + CAPPED_CALL_GRACE_SECONDS
    item = {
        "type": body.type or "Requirement",
        "title": body.title or "",
        "description": description_for_model(body.description),
    }

    def _explain() -> list[dict]:
        return client.explain_category_scores(
            item, render_context_pack(body.context), described, basis, user_id=body.user_id
        )

    try:
        with job_cancel.cancellation_scope() as token:
            try:
                answered = await asyncio.wait_for(
                    run_in_threadpool(_explain), timeout=EXPLAIN_SECONDS
                )
            except TimeoutError as exc:
                token.cancel()
                raise HTTPException(
                    status_code=504, detail="the explanation is taking too long; try again"
                ) from exc
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("Score explanation failed: %s", describe_exception(exc))
        raise HTTPException(
            status_code=502, detail=f"the explanation could not be made: {describe_exception(exc)}"
        ) from exc
    reasons = {_explain_key(e["category"]): " ".join(e["reason"].split())[:300] for e in answered}
    return {
        "explanations": [
            {
                "category": d["name"],
                "score": d["score"],
                "reason": reasons.get(_explain_key(d["name"])) or None,
                "passCondition": d["pass_condition"],
            }
            for d in described
        ],
        "basis": basis_tag,
        "rubric": {
            "source": rubric.source if rubric else "default",
            "version": rubric.version if rubric else None,
        },
    }


def _explain_key(name: str) -> str:
    return " ".join(name.casefold().split())


class EnhanceItem(BaseModel):
    id: str
    # The leaf's CURRENT verbatim text -- what the failed first-run call was
    # given (a failed item kept its verbatim text).
    text: str
    # 'Epic' | 'Feature' | 'Requirement' -- only a Requirement keeps tags
    # from a synthesis response (see id_tree_builder.synthesis_updates).
    type: str
    # " > "-joined parent chain titles, root first. Synthesis pass only.
    context: str = ""
    # parent_summary only: `text` is then the Epic/Feature's CURRENT TITLE, and these carry what
    # its summary is written from -- every descendant Requirement's title and description,
    # however deep (the caller holds the whole tree) -- plus the titles of its direct children,
    # which the proposed title is checked against.
    requirement_titles: list[str] = []
    requirement_descriptions: list[str] = []
    child_titles: list[str] = []


class EnhanceItemsRequest(BaseModel):
    """Post-hoc retry of the optional enhancement passes that failed during a
    run (see WarningKind.ENHANCEMENT_CALL_FAILED), for just the affected
    items. `parent_summary` additionally needs each node's descendants' text
    (EnhanceItem.requirement_titles / requirement_descriptions), which the
    caller -- it holds the whole tree -- sends."""

    # summary_suggestions / wording_suggestions: the "With AI review" suggestion passes (app.leveling.suggestions). Their answer is only a
    # suggestion for the reviewer (`description_suggestion`); the item's text is never changed.
    enhancement_pass: Literal["title_tag", "synthesis", "parent_summary", "summary_suggestions", "wording_suggestions"]
    items: list[EnhanceItem]
    user_id: str | None = None
    model: str | None = None


class EnhancedItem(BaseModel):
    # parent_summary: True when the proposed title matched a title under the node, so the
    # heading was kept (`title` is then None).
    title_collision: bool = False
    title: str | None = None
    tags: list[str] | None = None
    # Synthesis only: new description, with the hash/score recomputed the
    # same way the pipeline does.
    description: str | None = None
    grounding_score: float | None = None
    fidelity_hash: str | None = None
    # The suggestion passes only: the checked summary or rewrite, offered to the reviewer as the item's pending suggestion.
    description_suggestion: str | None = None


class EnhanceItemsResponse(BaseModel):
    results: dict[str, EnhancedItem]
    # Ids the model returned nothing usable for (or that had blank text).
    omitted: list[str]


# Same size the pipeline's own passes chunk at -- one LLM call per request.
_ENHANCE_ITEMS_MAX = _TITLE_TAG_CHUNK_SIZE
# A parent's request carries every descendant's text, so far fewer fit in one call.
_ENHANCE_PARENT_ITEMS_MAX = 25


@app.post("/enhance-items", response_model=EnhanceItemsResponse)
async def enhance_items(body: EnhanceItemsRequest) -> EnhanceItemsResponse:
    if not body.items:
        raise HTTPException(status_code=400, detail="items must not be empty")
    parent_pass = body.enhancement_pass in ("parent_summary", "summary_suggestions")
    max_items = _ENHANCE_PARENT_ITEMS_MAX if parent_pass else _ENHANCE_ITEMS_MAX
    if len(body.items) > max_items:
        raise HTTPException(status_code=400, detail=f"at most {max_items} items per request")
    try:
        node_types = {item.id: WorkItemType(item.type) for item in body.items}
    except ValueError as error:
        raise HTTPException(status_code=400, detail=f"unknown item type: {error}") from error
    if parent_pass and any(
        node_type not in (WorkItemType.EPIC, WorkItemType.FEATURE)
        for node_type in node_types.values()
    ):
        raise HTTPException(
            status_code=400, detail=f"{body.enhancement_pass} applies to Epic and Feature items only"
        )

    # Blank text can't be enhanced; report it rather than spend a call on it.
    sendable = [item for item in body.items if item.text.strip()]
    blank_ids = [item.id for item in body.items if not item.text.strip()]
    if not sendable:
        return EnhanceItemsResponse(results={}, omitted=blank_ids)

    # Same construct-probe-then-construct-real pattern as /score-item, for
    # the same reasons (num_ctx needs the model's caps, which is a blocking
    # lookup that must not run inline in an async route).
    probe_client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )
    num_ctx = (
        await run_in_threadpool(_resolve_caps, body.model, probe_client, body.user_id)
    ).context_budget_tokens
    client = OrchestratorLlmClient(
        settings.orchestrator_url,
        settings.llm_proxy_bearer,
        model=body.model,
        num_ctx=num_ctx,
        top_k=_SURVEY_TOP_K,
        min_p=_SURVEY_MIN_P,
    )

    try:
        if body.enhancement_pass == "title_tag":
            raw = await run_in_threadpool(
                client.title_and_tags_for_rows,
                {item.id: item.text for item in sendable},
                body.user_id,
            )
        elif parent_pass:
            raw = await run_in_threadpool(
                client.summarize_parent_nodes,
                {
                    item.id: {
                        "title": item.text,
                        "requirement_titles": item.requirement_titles,
                        "requirement_descriptions": item.requirement_descriptions,
                    }
                    for item in sendable
                },
                body.user_id,
            )
        else:
            raw = await run_in_threadpool(
                client.synthesize_leaf_requirements,
                {item.id: {"text": item.text, "context": item.context} for item in sendable},
                body.user_id,
            )
    except Exception as error:
        # The caller treats a 502 as "this batch failed" and leaves every
        # item exactly as it was -- retry is a pure enhancement, like the
        # pipeline passes it mirrors.
        logger.warning("enhance-items %s call failed: %s", body.enhancement_pass, error)
        raise HTTPException(status_code=502, detail=f"enhancement call failed: {error}") from error

    results: dict[str, EnhancedItem] = {}
    omitted = list(blank_ids)
    for item in sendable:
        entry = (raw or {}).get(item.id)
        if not isinstance(entry, dict) or not entry:
            omitted.append(item.id)
            continue
        if body.enhancement_pass in ("summary_suggestions", "wording_suggestions"):
            # The run's own checks (write_suggestions): a summary grounded in the requirements under it and not just the title; a rewrite
            # that keeps the statement's obligations.
            suggestion = (
                checked_summary(entry.get("description"), item.text, item.requirement_descriptions or [])
                if body.enhancement_pass == "summary_suggestions"
                else checked_rewrite(entry.get("text"), item.text)
            )
            if suggestion is None:
                omitted.append(item.id)
            else:
                results[item.id] = EnhancedItem(description_suggestion=suggestion)
            continue
        if body.enhancement_pass == "parent_summary":
            parent_updates = parent_summary_updates(
                entry,
                item.text,
                item.requirement_titles,
                item.requirement_descriptions,
                item.child_titles,
            )
            if not parent_updates:
                omitted.append(item.id)
                continue
            proposed_title = parent_updates.get("title")
            parent_description = parent_updates.get("description")
            results[item.id] = EnhancedItem(
                # Unchanged or colliding titles are not reported as changes.
                title=proposed_title if proposed_title and proposed_title != item.text else None,
                title_collision="collision" in parent_updates,
                description=parent_description,
                grounding_score=parent_updates.get("grounding_score"),
                fidelity_hash=_hash_description(parent_description) if parent_description else None,
            )
            continue
        if body.enhancement_pass == "title_tag":
            updates = title_tag_updates(entry)
        else:
            updates = synthesis_updates(entry, item.text, node_types[item.id])
        if not updates:
            omitted.append(item.id)
            continue
        results[item.id] = EnhancedItem(
            title=updates.get("title"),
            tags=[tag.value for tag in updates["tags"]] if "tags" in updates else None,
            description=updates.get("description"),
            grounding_score=updates.get("grounding_score"),
            fidelity_hash=updates.get("fidelity_hash"),
        )
    return EnhanceItemsResponse(results=results, omitted=omitted)


# A dedup check slower than this logs its embed / store / judge split.
_SLOW_DEDUP_CHECK_MS = 500


def _dedup_judge_for(model: str | None) -> OrchestratorLlmClient:
    """The duplicate judge on the job's own model when the caller names one (no fallback to another model); the shared client, on the
    user's connection model, otherwise."""
    if not model:
        return _dedup_judge_client
    return OrchestratorLlmClient(
        settings.orchestrator_url, settings.llm_proxy_bearer, model=model, top_k=_SURVEY_TOP_K, min_p=_SURVEY_MIN_P
    )


class StructureReadingRequest(BaseModel):
    doc: CanonicalDoc
    file_sha256: str
    model: str
    user_id: str
    # Plan S3: the reading a job makes for itself, after Start. No session is kept (nothing is stored here; D1): the job takes the
    # reading from this answer's `reading` field straight to /level.
    job_id: str | None = None


class StructureReadingRef(BaseModel):
    session_id: str
    user_id: str
    file_sha256: str | None = None
    model: str | None = None
    job_id: str | None = None


_STORAGE_NOT_AUTHORIZED = (
    "Keeping a structure reading before Start needs reading storage, which is not authorised on this deployment. Start the job "
    "without a reading made in advance (the job reads the structure itself), or an administrator sets STRUCTURE_READING_STORAGE_AUTHORIZED=true."
)


def _structure_engine_available(stores_reading: bool = True) -> None:
    """A reading is made only with SSE selected; one that is kept (the wizard's preview session, and the claim that hands it to a job)
    also needs reading storage authorised, and the caller is told why (never a silent switch to the legacy engine). A job's own reading
    (`job_id` given) is never kept here: it goes back to the job that asked and nowhere else, so the storage authorisation does not
    apply to it (owner, 2026-12-14: that authorisation covers stored readings only)."""
    if settings.structure_engine != "sse":
        raise HTTPException(status_code=409, detail={"code": "disabled", "message": "The legacy engine is selected (emergency rollback)."})
    if stores_reading and not settings.structure_reading_storage_authorized:
        raise HTTPException(status_code=409, detail={"code": "storage_not_authorized", "message": _STORAGE_NOT_AUTHORIZED})


@app.get("/structure/status")
def structure_status() -> dict:
    """Which engine new jobs use, whether reading storage is authorised, and the activation scope (area-path prefixes; empty means
    everywhere). The orchestrator decides each submit from this, so the engine has one source of truth."""
    return {
        "engine": settings.structure_engine,
        "storage_authorized": settings.structure_reading_storage_authorized,
        "scope": list(settings.structure_engine_scope),
    }


def _reading_error(exc: ReadingSessionError) -> HTTPException:
    status = {"expired": 410, "mismatch": 409, "claimed": 409}.get(exc.code, 400)
    return HTTPException(status_code=status, detail={"code": exc.code, "message": str(exc), "field": exc.field, "jobId": exc.job_id})


@app.post("/structure/reading", response_model=None)
async def structure_reading(request: Request, body: StructureReadingRequest) -> dict | StreamingResponse:
    """The wizard's preview: read the file's structure once, with the job's model, and keep the reading for the job (a session).

    Asked with `Accept: application/x-ndjson` (the wizard, which shows how far the reading is): streamed as heartbeat lines that carry
    `partsDone`/`partsTotal`, then one `{"type":"result", ...}` line with the same fields as the plain answer, or an error line;
    closing the stream cancels the reading (the model call in flight too). Otherwise one JSON answer, the caller going away
    cancelling the reading (499). A file of many parts takes several model calls of minutes each: a caller must not cut it short."""
    _structure_engine_available(stores_reading=not body.job_id)
    progress: dict[str, int | None] = {"partsDone": 0, "partsTotal": 0, "secondsLeft": None, "sectionsFound": 0, "requirementsFound": 0}

    def on_progress(done: int, total: int, seconds_left: float | None = None, found: tuple[int, int] = (0, 0)) -> None:
        progress.update(
            partsDone=done,
            partsTotal=total,
            secondsLeft=None if seconds_left is None else int(seconds_left),
            sectionsFound=found[0],
            requirementsFound=found[1],
        )

    call: dict = {}

    def on_call(info: dict) -> None:
        call.clear()
        call.update(info, started=time.monotonic())

    def live_status() -> dict:
        # The open call's own clock: an estimate made before it was sent counts down while it runs, and is withdrawn once the call
        # has clearly outrun it.
        shown = dict(progress)
        if not call:
            return shown
        seconds = int(time.monotonic() - call["started"])
        expected = call.get("expectedSeconds")
        shown.update({k: v for k, v in call.items() if k not in ("started", "expectedSeconds") and v is not None})
        shown["callSeconds"] = seconds
        if expected is not None and seconds > expected * 1.25 + 10:
            shown.update(secondsLeft=None, overrun=True)
        elif shown.get("secondsLeft") is not None:
            shown["secondsLeft"] = max(shown["secondsLeft"] - seconds, 0)
        return shown

    if NDJSON in request.headers.get("accept", ""):
        token = job_cancel.CancelToken()

        async def work() -> dict:
            with job_cancel.cancellation_scope(token):
                return await run_in_threadpool(_read_structure_for_preview, body, on_progress, on_call)

        def describe(exc: Exception) -> tuple[int, object]:
            if isinstance(exc, HTTPException):
                return exc.status_code, exc.detail
            if isinstance(exc, job_cancel.JobCancelled):
                return 499, "the caller disconnected; the reading was cancelled"
            logger.exception("Unhandled exception in %s", request.url)
            return 500, describe_exception(exc)

        return StreamingResponse(
            ndjson_stream(
                work, token, heartbeat_seconds=STUDY_HEARTBEAT_SECONDS, describe_failure=describe, status=live_status
            ),
            media_type=NDJSON,
        )
    with job_cancel.cancellation_scope() as cancel_token:
        async with job_cancel.watch_for_disconnect(request, cancel_token):
            try:
                return await run_in_threadpool(_read_structure_for_preview, body, on_progress, on_call)
            except job_cancel.JobCancelled:
                raise HTTPException(status_code=499, detail="the caller disconnected; the reading was cancelled") from None


_PROBLEM_CODE = re.compile(r"[a-z][a-z0-9_]{0,40}")


def _read_structure_for_preview(
    body: StructureReadingRequest, on_progress: Callable[..., None], on_call: Callable[[dict], None] | None = None
) -> dict:
    """The structure reading itself (blocking: model calls), with what the preview shows of it. Raises HTTPException(422) when no
    valid reading came back, and job_cancel.JobCancelled when the caller left."""
    from app.structure import engine as structure_engine
    from app.structure.explicit import explicit_preset

    client = OrchestratorLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer, model=body.model)
    units = structure_engine.units_of(body.doc)
    try:
        # A table that states its own structure (a tracker export or a studied spreadsheet) is read by code, never chunked for the model.
        structure = structure_engine.read_structure(
            units,
            structure_engine.client_ask(client, body.user_id),
            preset=explicit_preset(body.doc, units, sheet_client=client, user_id=body.user_id),
            on_progress=on_progress,
            on_call=on_call,
            # Parts sized by the model's measured speed, so each fits well inside the time a model call may run (production's proxy cuts
            # one at about 300 s); what this reading measures is kept for the next.
            pace=structure_engine.Pace(
                seconds_per_kchar=_structure_timings.median(body.model),
                target_seconds=settings.structure_part_target_seconds,
                record=lambda sample: _structure_timings.record(body.model, [sample]),
            ),
        )
    except structure_engine.StructureReadFailed as exc:
        # An invalid reading has no structure, so nothing can be previewed or written; never a fallback to another model or engine.
        # A part too slow for the model even at its smallest says so: another model, not another try, is the way out.
        # The model placed the same text twice in a part, and it was still so when asked again naming the conflict: said as such, with the part.
        code = "part_too_slow" if "too_slow" in exc.problems else "overlap_unresolved" if "overlapping_spans" in exc.problems else "read_failed"
        # The category, the part and the problem codes, so a failed reading can be explained afterwards. Never text: a problem that is
        # not a plain code is logged as "other", and the file is named only by a prefix of its hash.
        logger.warning(
            "structure reading failed: category=%s part=%d problems=%s model=%s file=%s",
            code,
            exc.window + 1,
            ",".join(p if _PROBLEM_CODE.fullmatch(p) else "other" for p in exc.problems[:10]) or "none",
            body.model or "default",
            (body.file_sha256 or "")[:12] or "unknown",
        )
        raise HTTPException(status_code=422, detail={"code": code, "problems": exc.problems[:10], "part": exc.window + 1}) from exc
    contract = structure.contract()
    if body.job_id:
        session_id, expires_at = None, None
    else:
        session_id, expires_at = _reading_sessions.create(body.user_id, body.file_sha256, body.model, contract)
    logger.info(
        "structure reading: %d requirement(s), %d section(s), %d finding(s), %d window(s), %d model call(s), %d table(s) read by code",
        len(contract["requirements"]), len(contract["sections"]), len(contract["findings"]), structure.windows, structure.calls,
        len(structure.explicit_tables),
    )  # counts only, never text
    from app.structure.integration import asset_summary, reading_outline

    summary = {**asset_summary(body.doc, contract), "model_calls": structure.calls}
    # The tree the job builds from this reading, for the page's "What it will build" (no model). A failure leaves the preview without it.
    try:
        outline = reading_outline(body.doc, contract)
    except Exception:  # noqa: BLE001 - display only; the reading itself is valid and kept
        logger.exception("structure reading: the outline could not be built")
        outline = None
    answer = {"session_id": session_id, "expires_at": expires_at, "model": body.model, "contract": contract, "assets": summary, "outline": outline}
    if body.job_id:
        from app.structure.reading_session import SCHEMA_VERSION, engine_version

        # The same shape a claimed session gives a job (ClaimedReading.as_doc_field), without a session.
        answer["reading"] = {
            "session_id": None,
            "file_sha256": body.file_sha256,
            "model": body.model,
            "engine_version": engine_version(),
            "schema_version": SCHEMA_VERSION,
            "contract": contract,
        }
    return answer


@app.post("/structure/reading/claim")
def structure_reading_claim(body: StructureReadingRef) -> dict:
    _structure_engine_available()
    if not (body.file_sha256 and body.model and body.job_id):
        raise HTTPException(status_code=422, detail="file_sha256, model and job_id are required")
    try:
        return _reading_sessions.claim(body.session_id, body.user_id, body.file_sha256, body.model, body.job_id).as_doc_field()
    except ReadingSessionError as exc:
        raise _reading_error(exc) from exc


@app.post("/structure/reading/release")
def structure_reading_release(body: StructureReadingRef) -> dict[str, bool]:
    try:
        _reading_sessions.release(body.session_id, body.user_id, body.job_id or "")
    except ReadingSessionError as exc:
        raise _reading_error(exc) from exc
    return {"released": True}


@app.post("/structure/reading/complete")
def structure_reading_complete(body: StructureReadingRef) -> dict[str, bool]:
    try:
        _reading_sessions.complete(body.session_id, body.user_id, body.job_id or "")
    except ReadingSessionError as exc:
        raise _reading_error(exc) from exc
    return {"completed": True}


@app.post("/structure/reading/cancel")
def structure_reading_cancel(body: StructureReadingRef) -> dict[str, bool]:
    _reading_sessions.cancel(body.session_id, body.user_id)
    return {"cancelled": True}


@app.post("/dedup/check", response_model=DuplicateCheckResult)
def dedup_check(body: DedupCheckRequest) -> DuplicateCheckResult:
    # body.threshold is None when the caller didn't override it (the
    # orchestrator's own Settings-window lookup failed or wasn't wired) --
    # only pass an explicit kwarg when it's actually set, so
    # check_for_duplicates's own default (0.90) governs otherwise, exactly
    # as before this field existed.
    kwargs = {"threshold": body.threshold} if body.threshold is not None else {}
    timings: dict[str, int] = {}
    check_started = time.monotonic()
    result = _with_embedding_retry(
        lambda: check_for_duplicates(
            body.text,
            body.title,
            item_id="",
            area_path=body.area_path,
            embed_client=_embed_client,
            vector_store=_vector_store,
            judge_client=_dedup_judge_for(body.model),
            user_id=body.user_id,
            timings=timings,
            type_category=body.type_category,
            scope=body.scope,
            statement=body.statement,
            customer_id=body.customer_id,
            parent_path=body.parent_path,
            **kwargs,
        )
    )
    total_ms = round((time.monotonic() - check_started) * 1000)
    if (
        total_ms >= _SLOW_DEDUP_CHECK_MS
    ):  # a slow check says where its time went: embed, store or judge (counts only)
        logger.info(
            "dedup_check timing job=%s embed_ms=%s query_ms=%s judge_ms=%s",
            body.job_id or "-",
            timings.get("embed_ms", "-"),
            timings.get("query_ms", "-"),
            timings.get("judge_ms", "-"),
        )
    if body.job_id and result.is_duplicate and result.matched_text is not None:
        # Display only: a no-op unless LIVE_PROGRESS is on, and never raises.
        with live_emitter_scope(body.job_id, _narration_redis) as emitter:
            if emitter is not None:
                emitter.compare(
                    kind="duplicate",
                    a_ref="proposed",
                    a_text=body.text,
                    b_ref=result.matched_item_id or "existing",
                    b_text=result.matched_text,
                    similarity=result.similarity or 0.0,
                    a_title=body.title,
                    b_title=None,  # the store keeps the matched item's text, not its title: shown as not recorded
                )
    return result


@app.post("/dedup/upsert")
def dedup_upsert(body: DedupUpsertRequest) -> dict[str, bool]:
    # An item with no text is embedded by its title (embed_titles_and_texts): an empty text is refused by /llm/embed.
    [embedding] = embed_titles_and_texts(lambda texts: _embed_for_dedup(texts, body.user_id), [(body.title, body.text)])
    # document=body.text: stores the item's original text alongside its
    # embedding, so a future check_for_duplicates call can run its
    # numeric-literal guard (X7) against the actual matched text.
    _vector_store.upsert(body.item_id, embedding, body.area_path, document=body.text, type_category=body.type_category)
    return {"ok": True}


@app.post("/dedup/delete")
def dedup_delete(body: DedupDeleteRequest) -> dict[str, bool]:
    # Counterpart to /dedup/upsert -- a dedup_skip match downgraded to
    # 'create' because its ADO work item no longer exists (see
    # verifyExistingAdoIdsStillExist) must have its stale Chroma entry
    # removed too, or it keeps matching future jobs against a dead id.
    _vector_store.delete(body.item_id, body.area_path)
    return {"ok": True}


def _with_embedding_retry(call):
    """Runs `call` (which embeds through the orchestrator). A refusal by the embedding service (401: the user has no usable model
    connection, or the call carried no user) used to surface as a bare 500 indistinguishable from a crash. It is now a 502 that names
    the upstream status, so the caller can tell a refusal (retrying cannot help) from a transient fault. A server error or an
    unreachable service is retried once."""
    last: Exception | None = None
    for _attempt in range(2):
        try:
            return call()
        except httpx.HTTPStatusError as exc:
            last = exc
            if exc.response.status_code < 500:
                break
        except httpx.TransportError as exc:
            last = exc
    if isinstance(last, httpx.HTTPStatusError):
        raise HTTPException(
            status_code=502, detail=f"the embedding service answered {last.response.status_code}"
        ) from last
    raise HTTPException(status_code=502, detail="the embedding service is unreachable") from last


# Most inputs sent to the embedding service in one call. One huge `input` array (2N texts for a large confirmed write) killed the
# Ollama runner, answered 400 and lost the whole dedup index update; the same texts embedded a few at a time work.
DEDUP_EMBED_BATCH_SIZE = 64


def _embed_for_dedup(texts: list[str], user_id: str | None) -> list[list[float]]:
    embeddings: list[list[float]] = []
    for start in range(0, len(texts), DEDUP_EMBED_BATCH_SIZE):
        chunk = texts[start : start + DEDUP_EMBED_BATCH_SIZE]
        chunk_embeddings = _with_embedding_retry(
            lambda chunk=chunk: _embed_client.embed(chunk, user_id=user_id)
        )
        if len(chunk_embeddings) != len(chunk):
            raise HTTPException(
                status_code=502,
                detail=f"the embedding service returned {len(chunk_embeddings)} vectors for {len(chunk)} inputs",
            )
        embeddings.extend(chunk_embeddings)
    return embeddings


@app.post("/dedup/upsert-batch")
def dedup_upsert_batch(body: DedupUpsertBatchRequest) -> dict[str, bool]:
    # Previously every confirmed work item triggered its own single-item
    # /dedup/upsert call (one embed() round-trip per item) from
    # JobsService.confirm()'s per-node loop, despite embed() already
    # accepting a list. Items are processed in chunks (each chunk's titles
    # AND texts, at most DEDUP_EMBED_BATCH_SIZE inputs, in one embed() call)
    # and each chunk is indexed before the next is embedded, so a failing
    # chunk keeps the earlier chunks indexed.
    if not body.items:
        return {"ok": True}
    n = len(body.items)
    chunk_size = max(1, DEDUP_EMBED_BATCH_SIZE // 2)
    for start in range(0, n, chunk_size):
        chunk_items = body.items[start : start + chunk_size]
        try:
            # Items with no text are embedded by their title (embed_titles_and_texts): an empty text is refused by /llm/embed.
            blended_embeddings = embed_titles_and_texts(
                lambda texts: _embed_for_dedup(texts, body.user_id), [(item.title, item.text) for item in chunk_items]
            )
        except HTTPException as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail=f"{str(exc.detail)} (indexed {start} of {n} items before the failure)",
            ) from exc

        # Group by area_path before calling vector_store.upsert_many -- one
        # Chroma round trip per distinct area path instead of one per item
        # (previously: N individual upsert() calls, undercutting this
        # endpoint's own batching intent, which only batched the embed() call).
        # Each DedupUpsertRequest item carries its own area_path, so this must
        # not assume every item in the batch shares one -- in practice every
        # item in one confirm() call shares the submitting job's single
        # areaPath (see JobsService's dedupUpsertItems), but the grouping here
        # stays correct even if that ever stops holding.
        items_by_area_path: dict[str, list[tuple[str, list[float], str]]] = {}
        kinds_by_area_path: dict[str, list[str | None]] = {}
        meta_by_area_path: dict[str, list[dict]] = {}
        for item, embedding in zip(chunk_items, blended_embeddings):
            items_by_area_path.setdefault(item.area_path, []).append(
                (item.item_id, embedding, item.text)
            )
            kinds_by_area_path.setdefault(item.area_path, []).append(item.type_category)
            meta_by_area_path.setdefault(item.area_path, []).append(
                {"title": item.title, "customer_id": item.customer_id, "parent_path": item.parent_path}
            )

        try:
            for area_path, items in items_by_area_path.items():
                _vector_store.upsert_many(
                    items,
                    area_path,
                    type_categories=kinds_by_area_path[area_path],
                    item_metadata=meta_by_area_path[area_path],
                )
        except Exception as exc:
            logger.exception(
                "dedup upsert-batch: vector store write failed after %d of %d items", start, n
            )
            raise HTTPException(
                status_code=502,
                detail=f"{exc} (indexed {start} of {n} items before the failure)",
            ) from exc
    return {"ok": True}


class KbProfileRequest(BaseModel):
    user_id: str
    # The model that reads the documents; recorded in the profile (built_with) and part of its version, so changing the
    # model rebuilds it and a rerun with the same model does not.
    model: str
    # Re-read every document and rebuild even though nothing changed (a stored extraction is otherwise reused for good).
    refresh: bool = False
    # The organisation's knowledge base (`org:<hash>`, app.kb.scopes) instead of the user's own; the user is then the administrator acting.
    kb_scope: str | None = None


def _profile_response(profile: KbProfile, *, outdated: bool) -> dict:
    return {
        "version": profile.version,
        # The stored profile no longer matches the KB (a document added, changed or removed, or a use-anyway choice made since it was
        # built): the KB page shows a notice beside Rebuild. A degraded build is never stored, so it is outdated from the start.
        "outdated": outdated,
        "builtWith": profile.built_with,
        "docsInKb": profile.docs_in_kb,
        "docsContributing": profile.docs_contributing,
        "profile": profile.model_dump(mode="json"),
    }


@app.post("/kb/profile")
async def kb_build_profile(body: KbProfileRequest) -> dict:
    """The user's KB profile: the stored one while their documents and the model are unchanged, otherwise rebuilt from
    every document and stored. 404 when the user has no KB documents."""
    # The organisation's (kb_scope) is built from its documents with the acting administrator's model connection (app.kb.scopes.ActingAs).
    storage_key, _embed, _checklist = _kb_storage(body)
    client = _make_profile_client(body.model)
    profile = await run_in_threadpool(
        ensure_profile,
        storage_key,
        _kb_vector_store,
        _kb_profile_store,
        client if storage_key == body.user_id else ActingAs(client, body.user_id),
        model=body.model,
        refresh=body.refresh,
    )
    if profile is None:
        raise HTTPException(status_code=404, detail="No knowledge-base documents for this user")
    return _profile_response(profile, outdated=profile.degraded)


def _ingestion_version() -> str | None:
    """This ingestion build, or None when it cannot be told (not installed as a package): the result cache then keys on nothing and caches nothing."""
    try:
        from importlib import metadata

        return metadata.version("req2ado-ingestion")
    except Exception:  # noqa: BLE001
        return None


@app.get("/cache-scope")
async def cache_scope(
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
    x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER),
) -> dict:
    """What a stored job result depends on besides the file: this ingestion build (its version and the fingerprint of its code and
    prompts), and the version of the rubric the user's jobs are scored with (null without a user). The orchestrator puts both in its
    result-cache key, so changed code, a changed prompt or a changed rubric never serves old results. The user comes in the header:
    identity does not travel in URLs."""
    user = resolve_user_id(x_user_id)
    profile = (
        await run_in_threadpool(_stored_rubric, user, resolve_org_scope(x_kb_org_scope)) if user else None
    )
    version = _ingestion_version()
    if version is not None:
        # The package version changes only on a release; the code's own fingerprint changes with any code or prompt change.
        version = f"{version}+code.{code_fingerprint()[:12]}"
        if not settings.description_text_for_model_enabled:
            version = f"{version}+html"  # results built from the stored HTML are not the ones built from its text form
    return {"ingestion": version, "profile": profile.version if profile is not None else None}


class RubricPinBody(BaseModel):
    name: str
    passCondition: str
    # A KB admin's checks for it ({kind, question}) and its weight; absent = keep what the rubric derived.
    checks: list[dict] | None = None
    weight: float | None = None


class RubricPutRequest(BaseModel):
    user_id: str
    # The user's whole set of pins (a category to fix, or one of their own) and removals; sending empty lists returns to the derived rubric.
    pinned: list[RubricPinBody] = []
    removed: list[str] = []


def _rubric_base(user_id: str) -> KbProfile:
    stored = _kb_profile_store.get(user_id)
    return stored if stored is not None and stored.categories else default_profile()


def _rubric_view_with_org(user_id: str, org: tuple[KbProfile, RubricOverrides]) -> dict:
    """The user's own part of a rubric merged into the organisation's: their categories with the pins and removals that hold (those on an
    organisation category do not, app.kb.scopes), the organisation's categories beside them, and every conflict with both values."""
    stored = _kb_profile_store.get(user_id)
    own = stored if stored is not None and stored.categories else KbProfile(version="none", built_with=org[0].built_with)
    overrides = _kb_profile_store.get_overrides(user_id)
    merged, conflicts = merge_profiles(org[0], org[1], stored if stored is not None and stored.source == "kb" else None, overrides)
    taken = organisation_wordings(*org)
    holding = RubricOverrides(
        pinned=[p for p in overrides.pinned if _profile_key(p.name) not in taken],
        removed=[n for n in overrides.removed if _profile_key(n) not in taken],
    )
    view = rubric_view(apply_overrides(own, holding), own, holding)
    organisation = apply_overrides(*org)
    view["version"] = merged.version
    view["organisation"] = {
        "version": organisation.version,
        # What the KB states each requires and how it is judged (one check per condition, its fixed checks, or its pass condition as one
        # question): shown, read only. No weights (owner decision 2026-12-15).
        "categories": [
            {
                "name": c.name,
                "passCondition": c.pass_condition,
                "conditions": conditions_view(c),
                "checks": checks_view(effective_checks(c.checks, c.pass_condition, c.name, c.conditions)),
                "checksDrafted": bool(c.checks),
            }
            for c in organisation.categories
        ],
    }
    view["conflicts"] = [c.model_dump() for c in conflicts]
    return view


def _rubric_view_for(user_id: str, org_scope: str | None = None) -> dict:
    org = _org_rubric(org_scope)
    documents = _document_conflicts(user_id, org_scope)
    if org is not None:
        view = _rubric_view_with_org(user_id, org)
        view["conflicts"] += [c.model_dump() for c in documents]
        return view
    view = _rubric_view_alone(user_id)
    if documents:
        view["conflicts"] = [c.model_dump() for c in documents]
    return view


def _rubric_view_alone(user_id: str) -> dict:
    base = _rubric_base(user_id)
    overrides = _kb_profile_store.get_overrides(user_id)
    effective = apply_overrides(base, overrides)
    if not effective.categories:
        # Jobs fall back to the built-in rubric when nothing is left (see _effective_rubric): the view shows what they really use.
        base = effective = default_profile()
        overrides = RubricOverrides()
    return rubric_view(effective, base, overrides)


@app.get("/kb/rubric")
async def kb_get_rubric(
    x_user_id: str | None = Header(default=None, alias=USER_ID_HEADER),
    x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER),
) -> dict:
    """The rubric the user's jobs are graded against: every category with its pass condition, whether it is pinned, where it comes from (the
    knowledge base, the built-in default, or the user's own) and what was removed. Never builds anything. The user comes in the header."""
    user = resolve_user_id(x_user_id)
    if not user:
        raise HTTPException(status_code=400, detail="a user is required")
    org = resolve_org_scope(x_kb_org_scope)
    return await run_in_threadpool(_rubric_view_for, user, org) if org else await run_in_threadpool(_rubric_view_for, user)


@app.put("/kb/rubric")
async def kb_put_rubric(
    body: RubricPutRequest,
    x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER),
) -> dict:
    org = resolve_org_scope(x_kb_org_scope)
    try:
        overrides = validate_overrides(
            [
                {"name": p.name, "pass_condition": p.passCondition, "checks": p.checks, "weight": p.weight}
                for p in body.pinned
            ],
            body.removed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    def store() -> dict:
        # Beside the organisation's rubric the user's own may be left with none: the organisation's categories still grade every job.
        if _org_rubric(org) is None and not apply_overrides(_rubric_base(body.user_id), overrides).categories:
            raise HTTPException(
                status_code=400, detail="the rubric must keep at least one category"
            )
        _kb_profile_store.put_overrides(body.user_id, overrides)
        return _rubric_view_for(body.user_id, org) if org else _rubric_view_for(body.user_id)

    return await run_in_threadpool(store)


class RelevanceOverrideRequest(BaseModel):
    # The knowledge base's scope key (a user's own, or the organisation's), as the rubric's.
    user_id: str
    file: str
    # True: read this file although it was judged not relevant ("Use it anyway"); False: take that back.
    use: bool


@app.put("/kb/relevance-override")
async def kb_put_relevance_override(body: RelevanceOverrideRequest) -> dict:
    """Stores a user's choice to use a knowledge-base file that was judged not relevant (owner finding 2026-12-15), or takes it back. The
    choice is part of the profile's version, so the next build reads the file without the relevance judgment. Returns every file used anyway."""
    file = body.file.strip()
    if not file:
        raise HTTPException(status_code=400, detail="a file is required")

    def store() -> list[str]:
        if file not in _kb_vector_store.list_documents(body.user_id):
            raise HTTPException(status_code=404, detail="No such file in this knowledge base")
        current = _kb_profile_store.get_relevance_overrides(body.user_id)
        files = current | {file} if body.use else current - {file}
        _kb_profile_store.put_relevance_overrides(body.user_id, frozenset(files))
        return sorted(files)

    return {"useAnyway": await run_in_threadpool(store)}


@app.get("/kb/profile")
async def kb_get_profile(user_id: str) -> dict:
    profile = await run_in_threadpool(_kb_profile_store.get, user_id)
    if profile is None:
        raise HTTPException(status_code=404, detail="No stored KB profile for this user")
    outdated = await run_in_threadpool(profile_is_outdated, user_id, _kb_vector_store, _kb_profile_store, profile)
    return _profile_response(profile, outdated=outdated)


def _user_graph_token(body: BaseModel) -> str:
    """The acting user's own SharePoint token, which the orchestrator sends with every SharePoint request. There is no server-wide token
    to fall back to (owner finding, 2026-11-26: one shared token served every user): without the user's own, the request is refused."""
    token = getattr(body, "graph_token", None)
    if not token:
        raise HTTPException(status_code=424, detail="SharePoint is not connected for this user.")
    return token


def _kb_storage(body) -> tuple[str, object, object | None]:
    """Where an ingest stores and which clients it calls the model with: the user's own knowledge base with their own clients, or, with
    `kb_scope`, the organisation's, embedded and read through the acting administrator's model connection (app.kb.scopes.ActingAs).
    The orchestrator decides who may write the organisation's; this only refuses what can never be right."""
    scope = getattr(body, "kb_scope", None)
    if scope is None:
        return body.user_id, _embed_client, _checklist_client
    if not settings.org_kb_enabled:
        raise HTTPException(status_code=409, detail="The organisation knowledge base is switched off")
    if not is_org_scope(scope):
        raise HTTPException(status_code=400, detail="kb_scope must name an organisation knowledge base")
    checklist = ActingAs(_checklist_client, body.user_id) if _checklist_client is not None else None
    return scope, ActingAs(_embed_client, body.user_id), checklist


@app.post("/kb/ingest-url", response_model=IngestResult)
async def kb_ingest_url(body: KbIngestUrlRequest) -> IngestResult:
    # Token from env (SHAREPOINT_TOKEN / GRAPH_TOKEN). GraphClient raises
    # ValueError if unset — mapped to 400 below. ingest_document_from_url
    # makes synchronous httpx calls; run in the threadpool like /level and
    # the old /kb/sync so it never blocks the single-worker event loop.
    storage_key, embed_client, checklist_client = _kb_storage(body)
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(
            ingest_document_from_url,
            body.url,
            storage_key,
            body.doc_type,
            graph_client,
            embed_client,
            _kb_vector_store,
            # KB ingestion shares SURVEY's figure-significance filter (with no
            # document_context) -- an insignificant figure is dropped and will
            # not be KB-retrievable. See _describe_figure's own SCOPE NOTE.
            # Closes over body.user_id (this route's real, wire-supplied
            # identity) so the vision call carries the correct
            # X-Req2Ado-User-Id -- _describe_figure itself is per-user-safe
            # (user_id is a per-call arg, never stored), but the loader's
            # `describe_figure` callback contract is a single-bytes-arg
            # Callable, so the closure is what threads user_id through.
            describe_figure=(
                (
                    lambda image_bytes: _describe_figure(
                        image_bytes, user_id=body.user_id, purpose="kb"
                    )
                )
                if _vision_client is not None
                else None
            ),
            checklist_client=checklist_client,
            retrieval_mode=body.retrieval_mode,
            languages=_kb_ocr_languages(body.languages),
        )
    except ValueError as exc:
        # SSRF/scheme/host/size/content-type violation, or missing token.
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        # Surface Graph's own status where it maps cleanly; else 502.
        status = exc.status if exc.status in (401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.post("/kb/ingest-folder-url", response_model=FolderIngestResult)
async def kb_ingest_folder_url(body: KbIngestUrlRequest) -> FolderIngestResult:
    # Same token/threadpool reasoning as /kb/ingest-url. Unlike the
    # single-document route, per-file failures are collected into the
    # response rather than raised — one bad file must not abort the batch.
    # Listing the folder itself (validate_share_url, list_folder_children)
    # can still fail with ValueError/GraphApiError, mapped the same way.
    storage_key, embed_client, checklist_client = _kb_storage(body)
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(
            ingest_folder_from_url,
            body.url,
            storage_key,
            body.doc_type,
            graph_client,
            embed_client,
            _kb_vector_store,
            body.recursive,
            # KB ingestion shares SURVEY's figure-significance filter (with no
            # document_context) -- an insignificant figure is dropped and will
            # not be KB-retrievable. See _describe_figure's own SCOPE NOTE.
            # Closes over body.user_id -- see /kb/ingest-url's identical comment.
            describe_figure=(
                (
                    lambda image_bytes: _describe_figure(
                        image_bytes, user_id=body.user_id, purpose="kb"
                    )
                )
                if _vision_client is not None
                else None
            ),
            checklist_client=checklist_client,
            languages=_kb_ocr_languages(body.languages),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        # 400 included here (unlike the single-doc route): Graph's own
        # response to /children on a non-folder driveItem is a 400, and that
        # is a client input error ("this link isn't a folder"), not a
        # Graph-unreachable 502.
        status = exc.status if exc.status in (400, 401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.post("/kb/ingest-item", response_model=IngestResult)
async def kb_ingest_item(body: KbIngestItemRequest) -> IngestResult:
    # Ingests exactly one file already seen via /kb/browse-folder or
    # /kb/browse-children, addressed by its pre-signed Graph download URL --
    # lets the tree view's per-row "ingest" action work without that file's
    # own sharing link. Same token/threadpool/error-mapping reasoning as
    # every other Graph-backed route here.
    storage_key, embed_client, checklist_client = _kb_storage(body)
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(
            ingest_folder_child,
            body.name,
            body.item_id,
            body.download_url,
            body.doc_type,
            storage_key,
            graph_client,
            embed_client,
            _kb_vector_store,
            # KB ingestion shares SURVEY's figure-significance filter (with no
            # document_context) -- an insignificant figure is dropped and will
            # not be KB-retrievable. See _describe_figure's own SCOPE NOTE.
            # Closes over body.user_id -- see /kb/ingest-url's identical comment.
            describe_figure=(
                (
                    lambda image_bytes: _describe_figure(
                        image_bytes, user_id=body.user_id, purpose="kb"
                    )
                )
                if _vision_client is not None
                else None
            ),
            checklist_client=checklist_client,
            retrieval_mode=body.retrieval_mode,
            languages=_kb_ocr_languages(body.languages),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        status = exc.status if exc.status in (401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.post("/kb/ingest-drive-item", response_model=IngestResult)
async def kb_ingest_drive_item(body: KbIngestDriveItemRequest) -> IngestResult:
    # Ingests one file addressed by drive + item id (not a pre-signed download URL): the batch runner queues files and
    # ingests them later, when a URL it was handed at browse time may have expired, so the file is looked up and downloaded
    # here, now. Same token/threadpool/error-mapping reasoning as /kb/ingest-item above.
    storage_key, embed_client, checklist_client = _kb_storage(body)
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(
            ingest_drive_item,
            body.drive_id,
            body.item_id,
            storage_key,
            body.doc_type,
            graph_client,
            embed_client,
            _kb_vector_store,
            # Closes over body.user_id -- see /kb/ingest-url's identical comment.
            describe_figure=(
                (
                    lambda image_bytes: _describe_figure(
                        image_bytes, user_id=body.user_id, purpose="kb"
                    )
                )
                if _vision_client is not None
                else None
            ),
            checklist_client=checklist_client,
            retrieval_mode=body.retrieval_mode,
            languages=_kb_ocr_languages(body.languages),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        status = exc.status if exc.status in (401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.delete("/kb/documents")
async def kb_delete_document(user_id: str, source_file: str, source_id: str) -> dict[str, bool]:
    # Wraps KbVectorStore.delete_file_chunks (kb_vector_store.py), which
    # already exists but was previously only called internally by re-ingest
    # (ingest_service.py) to clear stale chunks before writing fresh ones --
    # no HTTP route existed to call it standalone for a real user-initiated
    # remove. run_in_threadpool: same reasoning as every other route here --
    # Chroma's client is synchronous I/O, must not block the event loop.
    await run_in_threadpool(_kb_vector_store.delete_file_chunks, user_id, source_file, source_id)
    # An audit line for a destructive action (a KB once vanished with no trace of what removed it). The user is shown as a
    # short hash: the line is for correlating events, not for identifying a person.
    logger.info(
        "KB document removed: user=%s file=%r source_id=%s",
        _audit_user(user_id),
        source_file,
        source_id,
    )
    return {"ok": True}


@app.get("/kb/sources")
async def kb_list_sources(user_id: str) -> list[dict]:
    """What a user's KB really holds, one entry per source (see KbVectorStore.list_sources): lets the orchestrator find content its own
    list of KB documents has no record of. Read-only."""
    if not user_id.strip():
        raise HTTPException(status_code=400, detail="user_id is required")
    return await run_in_threadpool(_kb_vector_store.list_sources, user_id)


@app.delete("/kb/sources/unattributed")
async def kb_delete_unattributed(user_id: str) -> dict[str, int]:
    """Deletes this user's chunks that carry no source_id, which /kb/documents (matching on source_id) cannot reach."""
    if not user_id.strip():
        raise HTTPException(status_code=400, detail="user_id is required")
    deleted = await run_in_threadpool(_kb_vector_store.delete_unattributed_chunks, user_id)
    logger.info("KB chunks without a source removed: user=%s chunks=%d", _audit_user(user_id), deleted)
    return {"deleted": deleted}


class KbSetRetrievalModeRequest(BaseModel):
    user_id: str
    source_id: str
    retrieval_mode: str


@app.put("/kb/documents/retrieval-mode")
async def kb_set_retrieval_mode(body: KbSetRetrievalModeRequest) -> dict[str, bool]:
    # Switches an ALREADY-ingested file between similarity-gated "retrieve" and
    # full-context "always_include" by retagging its stored chunks -- no
    # re-parse/re-embed. run_in_threadpool: Chroma's client is synchronous I/O.
    if body.retrieval_mode not in ("retrieve", "always_include"):
        raise HTTPException(
            status_code=400, detail="retrieval_mode must be 'retrieve' or 'always_include'"
        )
    await run_in_threadpool(
        _kb_vector_store.set_retrieval_mode, body.user_id, body.source_id, body.retrieval_mode
    )
    logger.info(
        "KB retrieval mode set: user=%s source_id=%s mode=%s",
        _audit_user(body.user_id),
        body.source_id,
        body.retrieval_mode,
    )
    return {"ok": True}


def _audit_user(user_id: str) -> str:
    return hashlib.sha256(user_id.encode()).hexdigest()[:10]


@app.delete("/kb/collection")
async def kb_purge_collection(
    user_id: str,
    x_confirm_purge: str | None = Header(default=None, alias="X-Req2Ado-Confirm-Purge"),
) -> dict[str, bool]:
    # Admin/CLI-only remediation (see docs/runbook.md) for a deleted-and-
    # recreated ADO account whose new session resolves to the same
    # descriptor-derived user_id as the old one -- KbVectorStore.purge_user
    # irreversibly drops the ENTIRE collection, not just one file's chunks
    # (contrast with kb_delete_document above). run_in_threadpool: same
    # reasoning as every other Chroma-touching route here.
    #
    # Rejects a blank/whitespace-only user_id explicitly: this delete is
    # irreversible, so a malformed query string must 400 loudly rather than
    # either silently no-op against a nonexistent collection or (if it ever
    # collided with a real descriptor) drop the wrong user's KB.
    if not user_id.strip():
        raise HTTPException(status_code=400, detail="user_id is required")
    # The whole collection is dropped, irreversibly: the caller must repeat the exact user id in a confirmation header, so a
    # bare or mistaken request (a script, a retry, a wrong URL) cannot delete a knowledge base.
    if x_confirm_purge != user_id:
        raise HTTPException(
            status_code=400, detail="Purging a KB needs X-Req2Ado-Confirm-Purge set to the user id"
        )
    chunks = await run_in_threadpool(_kb_vector_store.chunk_count, user_id)
    await run_in_threadpool(_kb_vector_store.purge_user, user_id)
    logger.warning("KB collection purged: user=%s chunks=%d", _audit_user(user_id), chunks)
    return {"ok": True}


@app.post("/kb/browse-folder", response_model=list[FolderChildSummary])
async def kb_browse_folder(body: KbBrowseFolderRequest) -> list[FolderChildSummary]:
    # Read-only listing of a shared folder's immediate children -- no
    # ingest side effects, unlike /kb/ingest-folder-url. Lets a user see
    # what's inside a SharePoint link before deciding whether/what to
    # ingest. Same token/error-mapping/threadpool reasoning as every other
    # Graph-backed route here.
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(browse_shared_folder, body.url, graph_client)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        status = exc.status if exc.status in (400, 401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.post("/kb/browse-children", response_model=list[FolderChildSummary])
async def kb_browse_children(body: KbBrowseChildrenRequest) -> list[FolderChildSummary]:
    # Same as /kb/browse-folder, for a subfolder reached during tree
    # expansion (addressed by drive_id + item_id, not a share URL -- see
    # browse_service.browse_subfolder's docstring).
    try:
        graph_client = GraphClient(_user_graph_token(body), settings.graph_base_url)
        return await run_in_threadpool(browse_subfolder, body.drive_id, body.item_id, graph_client)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except GraphApiError as exc:
        status = exc.status if exc.status in (400, 401, 403, 404) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.post("/kb/sharepoint/status", response_model=KbSharePointStatusResult)
async def kb_sharepoint_status(body: KbSharePointStatusRequest) -> KbSharePointStatusResult:
    # POST (not GET) so the token never rides in a query string / access log.
    # `body.graph_token` lets the orchestrator check a candidate token before
    # committing it to the vault (see /kb/sharepoint/reconnect there) as well
    # as the currently-effective one after rotation; falls back to this
    # process's own env var exactly like every other Graph-backed route.
    token = body.graph_token
    if not token:
        return KbSharePointStatusResult(status="not_configured")
    expires_in_seconds = decode_jwt_expiry_seconds(token)
    try:
        graph_client = GraphClient(token, settings.graph_base_url)
        await run_in_threadpool(graph_client.validate)
    except GraphApiError as exc:
        status = "invalid" if exc.status in (401, 403) else "unreachable"
        # Why the check failed, for whoever investigates a "not reachable" badge: the kind (tls, dns, timeout, network, http) and the
        # status. The message names at most the Graph host and the TLS verifier's reason (graph_client._transport_error); never the token.
        logger.warning(
            "SharePoint status check failed: result=%s kind=%s status=%s reason=%s", status, exc.kind, exc.status, exc
        )
        return KbSharePointStatusResult(status=status, expires_in_seconds=expires_in_seconds)
    return KbSharePointStatusResult(status="valid", expires_in_seconds=expires_in_seconds)


@app.post("/chat/{job_id}/{local_id}/turn")
async def chat_turn(job_id: str, local_id: str, body: ChatTurnRequest, x_kb_org_scope: str | None = Header(default=None, alias=KB_ORG_SCOPE_HEADER)) -> dict[str, bool]:
    # ChatLlmClient and RedisChatPublisher are fully async (httpx.AsyncClient,
    # redis.asyncio) — no run_in_threadpool needed for those, unlike /level
    # and /kb/ingest-*, which wrap synchronous httpx.Client calls. However,
    # run_chat_turn also calls retrieve_context, which IS a blocking sync
    # call (embed client + vector store I/O) — it's wrapped in
    # run_in_threadpool inside run_chat_turn itself (chat_service.py), so
    # this route stays non-blocking end-to-end. The caller (orchestrator's
    # ChatService) doesn't await this request's completion either way — see
    # chat.service.ts.
    chat_client = ChatLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer)
    await run_chat_turn(
        job_id,
        local_id,
        body.item.model_dump(),
        [m.model_dump() for m in body.history],
        body.message,
        body.model,
        body.user_id,
        _embed_client,
        _kb_reader(resolve_org_scope(x_kb_org_scope)),
        chat_client,
        _chat_redis_publisher,
        profile=await run_in_threadpool(_stored_rubric, body.user_id, resolve_org_scope(x_kb_org_scope)),
    )
    return {"ok": True}
