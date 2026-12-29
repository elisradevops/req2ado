from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from typing import Protocol, TypeVar

import httpx

from app.config import settings
from app.job_cancel import reraise_cancel
from app.leveling.bounded_chunks import run_chunks_bounded
from app.leveling.description_text import description_for_model
from app.leveling.live_context import current_stage_counter
from app.leveling.narration_publisher import (
    LevelingProgress,
    Phase,
    ProgressCallback,
    _sample_titles,
)
from app.leveling.score_levels import CATEGORY_STATUSES, overall_from_scores
from app.leveling.sheet_study import holds_words
from app.leveling.stage_units import CheckedCount, listening_for_check_calls, listening_for_checked
from app.quality.criteria_retrieval import CriteriaRetriever
from app.survey.content_filter import kb_blocked_warning, without_kb_when_blocked
from app.workitem.model import (
    SINGLE_VOTE_KEY,
    IntegrityWarning,
    KbCitation,
    QualityCategoryScores,
    QualityCategoryStatus,
    QualityConfidence,
    RequirementQualityIssue,
    WarningKind,
    WorkItemNode,
    record_prompt,
)

logger = logging.getLogger(__name__)


class BatchedScoringClient(Protocol):
    """Interface for whole-document (or whole-branch) SURVEY quality
    scoring — one call judging every node's FINAL formalized description
    against EARS/INCOSE/ISO/IEC/IEEE-29148 criteria, not one call per node.
    Fully optional in build_survey_tree (a None scoring_client, the
    default, means no scoring at all — byte-identical to before this
    capability existed).

    `criteria_context` is optional retrieval-grounded reference material
    (see app.quality.criteria_retrieval.CriteriaRetriever) -- when supplied,
    a real implementation should cite it in the judgment instead of relying
    solely on the model's own parametric knowledge of the public standards.
    `kb_context` is the SAME SharePoint/OneDrive KB context already computed
    for infer_hierarchy/generate_requirements_for_document, threaded through
    for consistency across all three calls. Both grounding params are
    independent and orthogonal -- one grounds against customer content, the
    other against quality-criteria reference material -- and either or both
    may be omitted (None), byte-identical to before either capability
    existed.

    `category_checklist` is a FIXED categoryScores key list extracted once
    at KB ingestion time (see KbVectorStore.get_quality_checklist) -- a
    genuine cross-run determinism guarantee, taking priority over
    `kb_context`'s own live-derive fallback. Optional; omitting it is
    byte-identical to before this capability existed."""

    def score_requirements_for_document(
        self,
        descriptions_by_node_id: dict[str, str],
        criteria_context: str | None = None,
        kb_context: str | None = None,
        category_checklist: list[str] | None = None,
        user_id: str | None = None,
        together: bool = False,
    ) -> dict[str, dict]: ...


def _build_criteria_context(
    criteria_retriever: CriteriaRetriever, nodes: list[WorkItemNode]
) -> str:
    """Retrieves the top-k criteria most relevant to this BRANCH's nodes as a
    whole (one retrieve() call on the concatenated descriptions, not one per
    node -- see CriteriaRetriever's docstring for why), formatted as plain
    reference text the scoring prompt can cite. Empty string if the branch's
    nodes have no description text at all (nothing to retrieve against)."""
    combined_text = " ".join(
        description_for_model(node.description) for node in nodes if node.description
    )
    if not combined_text.strip():
        return ""
    criteria = criteria_retriever.retrieve(combined_text)
    return "\n".join(f"- {c.issue.value}: {c.text}" for c in criteria)


# Scoring batch size. The output-token cap (_MAX_OUTPUT_TOKENS, 20_000; a
# scoring entry runs ~80 tokens/node) would allow ~150 nodes per call, but
# the binding limit is TIME, not tokens: scoring is one blocking, non-streamed
# call, and in prod a 150-node batch sometimes ran past ~300 s, after which the
# upstream returned an empty reply or dropped the connection (two of four
# batches in job 0b9a134f, ~15 minutes lost each once the identical request
# was re-sent). At the ~1 s per node observed, 50 nodes is ~45 s per call --
# far under any gateway ceiling -- and a lost batch costs 50 nodes, not 150.
# It also gives the screen real progress every minute or so.
_SCORING_CHUNK_NODE_COUNT = 50
# What one answer is worth: nodes x categories. 50 nodes x 7 categories (the built-in list) is the size known to finish in
# well under a minute; a list of 21 overlapping categories tripled it and every call of a slow model outlasted the upstream's
# 300 s. The batch therefore shrinks as the list grows (never below _SCORING_CHUNK_NODE_FLOOR).
_SCORING_OUTPUT_BUDGET = 300
_SCORING_CHUNK_NODE_FLOOR = 10


def scoring_chunk_node_limit(category_count: int | None) -> int:
    """How many requirements one scoring call may carry, given how many categories each is judged against."""
    if not category_count or category_count <= 0:
        return _SCORING_CHUNK_NODE_COUNT
    return max(
        _SCORING_CHUNK_NODE_FLOOR,
        min(_SCORING_CHUNK_NODE_COUNT, _SCORING_OUTPUT_BUDGET // category_count),
    )


# A chunk also closes once its description text would exceed this many
# characters (a lone oversized item still gets its own chunk): a few huge
# descriptions make a call slow regardless of the node count. A typical chunk
# (~140 chars/node in prod) is bounded by the node count (50 nodes ~ 7k chars);
# the budget only cuts description-heavy chunks earlier. 12k closed after every
# one of the few 7k+ char requirements, producing one-to-three-item calls in
# prod (batches of 3 and 1); 20k lets 2-3 of them share a call while input
# size stays far from anything that mattered (batch time tracks output tokens,
# ~1 s per node, not input chars).
_SCORING_CHUNK_CHAR_BUDGET = 20_000

_T = TypeVar("_T")


def _chunk_by_count_and_chars(
    items: Sequence[_T],
    size_of: Callable[[_T], int],
    node_limit: int = _SCORING_CHUNK_NODE_COUNT,
) -> list[list[_T]]:
    """Splits `items` (document order preserved) into chunks of at most
    _SCORING_CHUNK_NODE_COUNT items AND at most _SCORING_CHUNK_CHAR_BUDGET
    total `size_of` characters; an item larger than the budget on its own
    still forms a chunk of one."""
    chunks: list[list[_T]] = []
    current: list[_T] = []
    current_chars = 0
    for item in items:
        item_chars = size_of(item)
        if current and (
            len(current) >= node_limit or current_chars + item_chars > _SCORING_CHUNK_CHAR_BUDGET
        ):
            chunks.append(current)
            current = []
            current_chars = 0
        current.append(item)
        current_chars += item_chars
    if current:
        chunks.append(current)
    return chunks


def _split_in_half(items: list[_T]) -> tuple[list[_T], list[_T]]:
    middle = (len(items) + 1) // 2
    return items[:middle], items[middle:]


# §7 canary/drift probe: one fixed, known-bad sentinel requirement injected
# into every batched scoring call, asserted server-side, and stripped before
# any caller sees it (see _apply_quality_scores' injection/pop pair and
# _check_scoring_canary below).
#
# What this buys: nothing else in this repo can tell the difference between
# "the model judged these requirements to be good" and "the model/config
# drifted and is now scoring everything ~85 regardless of input" -- the same
# class of silent degradation this codebase has already been bitten by twice
# live (a missing `think: False` burning the whole token budget on hidden
# chain-of-thought and returning empty content; an unset numCtx silently
# truncating the tail of a large batch). A single item whose correct score is
# not in dispute converts that from an invisible failure into a log line.
#
# NOT a gate. A failed canary logs and nothing else -- no IntegrityWarning
# (that is a USER-VISIBLE surface and the sentinel must never leak to a
# user, not even as prose about a canary), no chunk_warning, no job failure.
# Same fail-open philosophy as every other path in this module: requirement
# quality scoring is an enhancement on top of an already-built tree, never a
# dependency of its correctness.
#
# The id is deliberately dunder-wrapped so it cannot collide with a real
# WorkItemNode.local_id (those are section/index derived, e.g. "det0_h1",
# "n1"); _apply_quality_scores still guards against a collision rather than
# trusting that.
_CANARY_NODE_ID = "__req2ado_scoring_canary__"
# Deliberately, unambiguously bad on every dimension the prompt judges: no
# subject-modal-predicate shape, two vague terms the prompt names verbatim
# ('user-friendly', 'fast'), compound, passive, untestable, no acceptance
# criteria. Any model scoring this above _CANARY_MAX_SCORE is not applying
# the rubric. Fixed text, never randomized -- a stable sentinel keeps the
# cache key stable and makes the log line comparable run to run.
_CANARY_TEXT = "It should be user-friendly and fast and stuff should be handled appropriately."
# Generous on purpose. This is a drift alarm, not a calibration test: the
# question is "is the rubric being applied at all", and a false alarm on a
# merely-strict model would train readers to ignore the log line. Matches
# LOW_QUALITY_THRESHOLD (50) in diff-summary.ts/diffFlagging.ts -- the same
# number this system already calls "low enough that a human should look".
_CANARY_MAX_SCORE = 50


def _scoring_failed_warning(
    nodes: list[WorkItemNode],
    error: BaseException,
    scope: str,
    message: str,
) -> IntegrityWarning:
    """One SCORING_FAILED warning with enough context to diagnose WHY (the
    job that prompted this had only "timed out" to go on): exception type,
    the timeout in force, chunk size and the chunk's description size."""
    return IntegrityWarning.make(
        WarningKind.SCORING_FAILED,
        message,
        node_ids=[n.local_id for n in nodes],
        detail={
            "scope": scope,
            "chunkSize": len(nodes),
            "chunkChars": sum(len(n.description) for n in nodes),
            "errorType": type(error).__name__,
            "timeoutSeconds": settings.llm_request_timeout_seconds,
        },
    )


def _is_splittable_upstream_failure(error: BaseException) -> bool:
    """A failure for which scoring the same nodes as two smaller calls can succeed: a request timeout, a 5xx from
    the proxy (the orchestrator answers 5xx when the upstream model call hangs, returns an empty completion or drops
    the connection), or a 400. A 400 here is the orchestrator's answer after its own schema-less retry also failed;
    prod saw Claude answer one batch with an instant, body-less 400 while every other batch of the same shape passed,
    so a smaller request is worth one more try (bounded: each half once). Other 4xx (auth, not found) are not."""
    if isinstance(error, httpx.TimeoutException):
        return True
    return isinstance(error, httpx.HTTPStatusError) and (
        error.response.status_code >= 500 or error.response.status_code == 400
    )


def _gradable(nodes: list[WorkItemNode]) -> list[WorkItemNode]:
    """The items whose text can be judged. One whose text is only a number or a code is left ungraded: graded, every check fails for want
    of words, and the item shows a zero that says nothing about it."""
    graded = []
    for node in nodes:
        text = description_for_model(node.statement or node.description)
        if holds_words(text) or not any(c.isdigit() for c in text):
            graded.append(node)
    return graded


def _score_all_requirements(
    nodes: list[WorkItemNode],
    scoring_client: BatchedScoringClient,
    warnings: list[IntegrityWarning],
    criteria_retriever: CriteriaRetriever | None,
    kb_context: str | None,
    kb_citations: list[KbCitation],
    progress_callback: ProgressCallback | None,
    model_name: str | None,
    blocks_total: int,
    branch_count: int,
    category_checklist: list[str] | None = None,
    category_checklist_definitions: dict[str, str] | None = None,
    # How many of this pass's independent chunks may be in flight at once
    # (see app.config.Settings.survey_chunk_concurrency). 1 (the default)
    # is the byte-identical previous behavior.
    chunk_concurrency: int = 1,
    user_id: str | None = None,
    # Each node's parents and children (item_relatives over the whole tree), by local id; None: none sent.
    relatives: dict[str, dict] | None = None,
) -> None:
    """Whole-document quality scoring (§2c redesign): replaces the old
    one-batched-call-per-branch design with one (or, for a very large
    document, a handful of chunked) call(s) over every Requirement-type node
    across the WHOLE document -- fewer, larger LLM calls instead of many
    small ones, the same token-efficiency motivation as this module's other
    batching decisions. `nodes` mutated in place via _apply_quality_scores,
    same as before.

    `criteria_context` is built ONCE here (over every requirement node's
    description, not per chunk) -- see _build_criteria_context's own
    per-call docstring for why a single retrieve() call over the combined
    text is preferred to one per node; doing it once here instead of once
    per chunk is the same principle applied one level up.

    Chunked by _SCORING_CHUNK_NODE_COUNT so a document with hundreds of
    requirement nodes doesn't risk one call's output being truncated by the
    model's output-token cap (see that constant's own docstring). A
    document with <= that many requirement nodes (the common case) makes
    exactly one call, byte-identical in spirit to the old per-branch design
    when there was only one branch.

    Deduplicates by description text BEFORE chunking (confirmed real bug: a
    document that restates the same content twice -- e.g. a body section
    and its appendix duplicate -- produced byte-identical descriptions on
    different nodes that landed in DIFFERENT 150-node chunks and came back
    with wildly different scores, 85 vs 20 observed live, since a chunk's
    score is dominated by its neighboring context, not the item alone at
    temperature=0. Only ONE representative per unique description is ever
    sent to the model; every other node sharing that exact text gets the
    SAME result copied over afterward, making the score a genuine property
    of the text again, not of which chunk it happened to land in.

    `category_checklist_definitions` (see KbVectorStore.
    get_quality_checklist_definitions), when supplied, is passed straight
    through to _apply_quality_scores per chunk to build each node's own
    quality_category_checklist -- see _match_category_checklist's own
    docstring for the matching heuristic.

    Chunks may run concurrently, bounded by `chunk_concurrency` (see
    app.config.Settings.survey_chunk_concurrency). Determinism is preserved
    structurally: the client call is the only work off the calling thread,
    outcomes come back by chunk INDEX rather than completion order, and
    every mutation, warning append, and narration event happens in the
    fixed-order merge loop -- so scores, warning order, and the narration
    stream are byte-identical to a serial run. Per-chunk fail-soft is
    unchanged."""
    if not nodes:
        return
    warnings_before = len(
        warnings
    )  # this pass's own warnings: an earlier stage's must not hide a drift found here
    criteria_context = (
        _build_criteria_context(criteria_retriever, nodes)
        if criteria_retriever is not None
        else None
    )
    kb_citations_raw = [
        {"source_file": c.source_file, "similarity": c.similarity} for c in kb_citations
    ]
    nodes_by_description: dict[str, list[WorkItemNode]] = {}
    for node in _gradable(nodes):
        nodes_by_description.setdefault(node.description, []).append(node)
    representative_nodes = [group[0] for group in nodes_by_description.values()]
    # Known upfront -- unlike figure/table totals (not known until parsing
    # finishes walking the document), every representative node to score is
    # already in hand before this loop starts, so chunk_index/chunk_count
    # and nodes_done/nodes_total below are real progress, not a guess.
    total_nodes = len(representative_nodes)
    chunks = _chunk_by_count_and_chars(
        representative_nodes,
        lambda node: len(node.description),
        node_limit=scoring_chunk_node_limit(
            len(category_checklist) if category_checklist else None
        ),
    )
    total_chunks = len(chunks)
    # Chunks are no longer a fixed node count, so cumulative progress is the
    # running sum of earlier chunk sizes rather than index * chunk size.
    chunk_start_offsets = [sum(len(c) for c in chunks[:i]) for i in range(len(chunks))]

    def _fire(
        phase: Phase,
        chunk: list[WorkItemNode],
        nodes_done: int,
        chunk_index: int,
        issues_found: int | None = None,
        check_call: tuple[int, int, float] | None = None,
    ) -> None:
        if progress_callback is None:
            return
        progress_callback(
            LevelingProgress(
                # branch_index=None + the document's REAL branch_count (not
                # hardcoded 1) -- SectionStepList's rendering (ProgressBanner.tsx)
                # derives its section-count display from the latest event's
                # own branchCount, so hardcoding 1 here would visibly shrink
                # the section list to 1 for the duration of scoring.
                phase=phase,
                branch_index=None,
                branch_count=branch_count,
                # Real cumulative node-scoring progress -- previously always
                # blocks_done=blocks_total (fabricated 100%), confirmed live
                # as actively misleading (the UI showed a "done" chip while
                # scoring was still running). nodes_done/total_nodes IS a
                # real, known-upfront count now.
                blocks_done=nodes_done,
                blocks_total=total_nodes,
                kb_grounded=bool(kb_context),
                kb_citations=kb_citations_raw,
                model=model_name,
                draft_count=len(chunk),
                issues_found=issues_found,
                # Real titles for (a prefix of) this chunk -- previously only
                # a bare count ("150 drafted requirement(s)") with no way to
                # tell which actual items were being scored.
                sample_titles=_sample_titles([n.title for n in chunk]),
                chunk_index=chunk_index,
                chunk_count=total_chunks,
                check_call=check_call,
            )
        )

    # PHASE 1 -- chunk construction on the calling thread, in document
    # order. The per-chunk PRE-dispatch narration event is NOT fired here:
    # it fires from the merge loop below, immediately before that chunk's
    # outcome is pulled (run_chunks_bounded is lazy, so pulling is what
    # performs the call at chunk_concurrency=1). Firing every chunk's event
    # here instead would emit them all back-to-back before the first call
    # even started -- and the frontend derives its "batch N of M" chip and
    # its percentage from the LAST narration event it received, so that
    # reads as an instant jump to ~100% followed by a multi-minute freeze,
    # not as progress. Narration stays on the calling thread either way
    # (never inside a worker), which is what keeps it in document order
    # with no lock -- the same reasoning
    # llm_leveling._map_figures_tables_to_nodes' _fire_map_scope already
    # documents for its own concurrent batches.
    # PHASE 2 -- the worker. _apply_quality_scores both appends warnings and
    # fires progress_callback of its own (SCORING_MISSING,
    # SCORING_INCONSISTENT_CATEGORIES), so it is given a per-chunk LOCAL
    # warnings list and a COLLECTING callback here; the merge loop below
    # replays both into the shared list / real callback in chunk order. This
    # is what keeps the warning order and narration order byte-identical to
    # a serial run without changing _apply_quality_scores' own signature.
    #
    # The worker DOES mutate nodes -- _apply_quality_scores writes
    # `quality_score`/`quality_issues`/`quality_category_scores` on the
    # nodes it is given. That is safe only because each chunk is a DISJOINT
    # slice of `representative_nodes`, so no two workers can ever touch the
    # same node. The duplicate-scoring fan-out below reads and writes nodes
    # OUTSIDE the chunk (every other node sharing a representative's
    # description) and must therefore stay in the merge loop -- moving it
    # into the worker would make concurrent chunks write overlapping node
    # sets.
    counter = current_stage_counter()
    checked = (
        CheckedCount(lambda done: counter.checked(done, total_nodes)) if counter is not None else None
    )

    def _score_one_chunk(
        chunk: list[WorkItemNode],
    ) -> tuple[list[IntegrityWarning], list[LevelingProgress]]:
        chunk_warnings: list[IntegrityWarning] = []
        chunk_events: list[LevelingProgress] = []

        def _score(nodes_to_score: list[WorkItemNode], canary: bool = chunk is chunks[0]) -> None:
            _apply_quality_scores(
                nodes_to_score,
                scoring_client,
                chunk_warnings,
                "",
                criteria_context,
                kb_context,
                category_checklist,
                category_checklist_definitions,
                progress_callback=chunk_events.append,
                user_id=user_id,
                relatives=relatives,
                canary=canary,
            )

        listener = (
            checked.watch(
                {
                    node.local_id: {node.local_id}
                    | ({proposal_id(node.local_id)} if node.statement and _is_rewrite(node.statement, node.description) else set())
                    for node in chunk
                }
            )
            if checked is not None
            else lambda _ids: None
        )
        def _call_done(done: int, total: int, seconds: float) -> None:
            # Published at once, not held for the merge loop: this is what shows a long batch is moving.
            index = next(i for i, candidate in enumerate(chunks) if candidate is chunk)
            _fire("score_requirements", chunk, chunk_start_offsets[index], index, check_call=(done, total, seconds))

        try:
            with listening_for_checked(listener), listening_for_check_calls(_call_done):
                _score(chunk)
        except Exception as error:  # noqa: BLE001 -- narrowed just below; anything else is re-raised
            if not _is_splittable_upstream_failure(error) or len(chunk) < 2:
                raise
            # A full chunk timed out or hit a 5xx. Retry each half ONCE
            # (never recursively -- bounded cost) so a slow model loses at
            # most a half-chunk instead of the whole chunk. Halves run one
            # after the other on this worker, so node mutation stays
            # confined to this chunk's own nodes. The first call raised
            # before parsing any response, so no node was partly written.
            logger.warning(
                "Requirement scoring chunk of %d failed (%s) -- retrying as two halves",
                len(chunk),
                error,
            )
            for half in _split_in_half(chunk):
                try:
                    with listening_for_checked(listener):
                        _score(half)
                except Exception as half_error:  # noqa: BLE001 -- same fail-soft contract as a whole-chunk failure
                    reraise_cancel(half_error)
                    message = (
                        f"Requirement quality scoring failed for {len(half)} node(s): {half_error}"
                    )
                    logger.warning(message)
                    chunk_warnings.append(
                        _scoring_failed_warning(half, half_error, "requirement", message)
                    )
        return chunk_warnings, chunk_events

    outcomes = run_chunks_bounded(chunks, _score_one_chunk, chunk_concurrency)

    # PHASE 3 -- merge in fixed CHUNK order on the calling thread.
    for kickoff_index in range(len(chunks)):
        # Narrate immediately BEFORE pulling this chunk's outcome -- see
        # PHASE 1 for why this is not hoisted above the dispatch.
        _fire(
            "score_requirements",
            chunks[kickoff_index],
            nodes_done=chunk_start_offsets[kickoff_index],
            chunk_index=kickoff_index,
        )
        outcome = next(outcomes)
        chunk = chunks[outcome.chunk_index]
        chunk_index = outcome.chunk_index
        if outcome.error is not None:
            reraise_cancel(outcome.error)  # a cancelled run stops here: no more batches, warnings or calls
            # One chunk's transient failure (confirmed live: a real job lost
            # 45+ minutes of prior parse/tree-build/title-tag/synthesis work
            # to a single 500 from the LLM backend here) must never discard
            # the rest of an already-mostly-complete SURVEY job. Requirement
            # quality scoring is an enhancement on top of the already-built
            # tree, never a dependency of its correctness -- same "must never
            # fail a SURVEY job" philosophy.
            message = (
                f"Requirement quality scoring failed for {len(chunk)} node(s): {outcome.error}"
            )
            logger.warning(message)
            warnings.append(_scoring_failed_warning(chunk, outcome.error, "requirement", message))
            if progress_callback is not None:
                progress_callback(
                    LevelingProgress(
                        phase="chunk_warning",
                        branch_index=None,
                        branch_count=branch_count,
                        blocks_done=0,
                        blocks_total=blocks_total,
                        kb_grounded=False,
                        kb_citations=[],
                        warning_message=message,
                    )
                )
            continue
        chunk_warnings, chunk_events = outcome.value
        warnings.extend(chunk_warnings)
        if progress_callback is not None:
            for event in chunk_events:
                progress_callback(event)
        # Fan each representative's real result out to every OTHER node
        # sharing that same description text -- see this function's own
        # docstring for why deduplication happens before chunking at all.
        for representative in chunk:
            for duplicate in nodes_by_description[representative.description][1:]:
                duplicate.quality_score = representative.quality_score
                duplicate.quality_issues = representative.quality_issues
                duplicate.quality_category_scores = representative.quality_category_scores
                duplicate.quality_category_checklist = representative.quality_category_checklist
                duplicate.quality_confidence = representative.quality_confidence
        issues_found = sum(len(node.quality_issues) for node in chunk)
        nodes_done = chunk_start_offsets[chunk_index] + len(chunk)
        _fire(
            "score_requirements_done",
            chunk,
            nodes_done=nodes_done,
            chunk_index=chunk_index,
            issues_found=issues_found,
        )

    # Across the whole job: each chunk can be consistent while the chunks differ from one another (names derived live per call).
    # Nothing compared them before. Skipped when a chunk's own warning already reports the difference.
    job_key_sets = {_categories_of(node) for node in nodes if node.quality_category_scores}
    if len(job_key_sets) > 1 and not any(
        w.kind == WarningKind.SCORING_INCONSISTENT_CATEGORIES for w in warnings[warnings_before:]
    ):
        message = (
            f"Quality scoring used {len(job_key_sets)} different sets of category names across the document -- the chunks did "
            "not agree, so quality breakdowns may not line up for comparison."
        )
        logger.warning(message)
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SCORING_INCONSISTENT_CATEGORIES,
                message,
                detail={"scope": "job", "distinctKeySetCount": len(job_key_sets)},
            )
        )


def _categories_of(node: WorkItemNode) -> frozenset[str]:
    """Every category the node was judged on: the scored ones, and those with a status instead of a score (none of its questions
    applies, or too little to decide). Comparing scored ones alone reads such a category as the model renaming it."""
    return frozenset(node.quality_category_scores or {}) | frozenset(node.quality_category_status or {})


class ScoredText(tuple):
    """One text's scoring result: (score, issues, category_scores, confidence, category_status), unpacked as five values everywhere, plus
    what grading by the rubric's checks adds (app.leveling.checks.grading): `checks`, one result per check, and `failed_categories`, the
    categories with an unmet condition (a check-graded text's score is the plain average of its graded categories). Both None when the text was not graded by checks. `weights`:
    legacy, never produced by check grading any more."""

    checks: list[dict] | None
    weights: dict[str, float] | None
    failed_categories: list[str] | None

    def __new__(  # noqa: ANN204
        cls,
        values: tuple,
        checks: list[dict] | None = None,
        weights: dict[str, float] | None = None,
        failed_categories: list[str] | None = None,
    ):
        scored = super().__new__(cls, values)
        scored.checks = checks
        scored.weights = weights
        scored.failed_categories = failed_categories
        return scored


def item_relatives(nodes: Sequence[WorkItemNode]) -> dict[str, dict[str, list[dict[str, str]]]]:
    """Every node's place in the tree, as the checks call sends it with the node (owner rule, 2026-12-16: the model grades each item from
    the item and its parents/children): {"parents": its ancestors, nearest first, "children": the nodes directly under it}, each as
    {type, title, text} with the text the model reads (description_for_model)."""
    by_id = {node.local_id: node for node in nodes}

    def view(node: WorkItemNode) -> dict[str, str]:
        return {"type": node.type.value, "title": node.title, "text": description_for_model(node.description)}

    children: dict[str, list[dict[str, str]]] = {}
    for node in nodes:
        if node.parent_local_id:
            children.setdefault(node.parent_local_id, []).append(view(node))
    out: dict[str, dict[str, list[dict[str, str]]]] = {}
    for node in nodes:
        parents: list[dict[str, str]] = []
        seen = {node.local_id}
        parent = by_id.get(node.parent_local_id or "")
        while parent is not None and parent.local_id not in seen:
            seen.add(parent.local_id)
            parents.append(view(parent))
            parent = by_id.get(parent.parent_local_id or "")
        out[node.local_id] = {"parents": parents, "children": children.get(node.local_id, [])}
    return out


def score_texts_together(
    texts: dict[str, str],
    scoring_client: BatchedScoringClient,
    criteria_retriever: CriteriaRetriever | None,
    kb_context: str | None,
    category_checklist: list[str] | None,
    user_id: str | None = None,
    relatives: dict | None = None,
) -> dict[
    str,
    tuple[
        int | None,
        list[str],
        QualityCategoryScores | None,
        QualityConfidence | None,
        QualityCategoryStatus | None,
    ]
    | None,
]:
    """Scores several texts in ONE model call, so they are judged in the same frame and against the same rubric (`None` for a
    text the model gave no usable entry for). Used for a single rescore (one text) and for before/after of a rewrite (two): the
    scores of the two are then comparable, which two separate calls never were. The criteria context is retrieved for the FIRST
    text and shared by all of them. A fixed `category_checklist` is enforced on the answer like everywhere else: the score is
    computed from the categories kept, and a required category the answer left out withholds it (there is no repair here). `relatives`
    (the item's parents and children, {"parents": [...], "children": [...]}) goes with every text: they are versions of one item."""
    # Several texts go to the model as text_1, text_2, ... and their answers are mapped back to the caller's ids. Seen live (2026-12-13): a
    # rewrite's original and proposal both start with the same customer ID, and under the ids "before"/"after" a local model answered once,
    # keyed by that customer ID, in 9 runs of 9 (also under "original_text"/"proposed_text" and "c_before"/"c_after"); under
    # "text_1"/"text_2" it answered both, 9 of 9. One text keeps its own id: a single answer under another key is read anyway
    # (app.survey.keyed_calls.normalize_keyed_result).
    model_ids = {text_id: f"text_{position}" for position, text_id in enumerate(texts, 1)} if len(texts) > 1 else {t: t for t in texts}
    criteria_context = None
    first = description_for_model(next(iter(texts.values()), ""))
    if criteria_retriever is not None and first.strip():
        criteria = criteria_retriever.retrieve(first)
        criteria_context = "\n".join(f"- {c.issue.value}: {c.text}" for c in criteria)
    scores_by_id = scoring_client.score_requirements_for_document(
        {model_ids[text_id]: description_for_model(text) for text_id, text in texts.items()},
        criteria_context,
        kb_context,
        category_checklist,
        user_id=user_id,
        together=True,  # the texts are compared: every vote reads all of them, so their scores stay comparable
        **({"item_relatives": {model_ids[t]: relatives for t in texts}} if relatives else {}),
    )
    valid_issue_values = {i.value for i in RequirementQualityIssue}
    out: dict = {}
    for text_id in texts:
        entry = scores_by_id.get(model_ids[text_id])
        if not isinstance(entry, dict):
            out[text_id] = None
            continue
        raw_score = entry.get("score")
        score = (
            raw_score
            if isinstance(raw_score, int)
            and not isinstance(raw_score, bool)
            and 0 <= raw_score <= 100
            else None
        )
        issues = sorted({issue for issue in entry.get("issues", []) if issue in valid_issue_values})
        category_scores = _parse_category_scores(entry.get("categoryScores"))
        category_status = _parse_category_status(entry.get("categoryStatus"))
        left_out: list[str] = []
        if category_checklist:
            category_scores, category_status, left_out = _conform_assessment(
                category_scores, category_status, category_checklist
            )
        # A check-graded text's overall is the client's plain average of its graded categories (never re-weighted here); a text that left
        # out a required category has none on either path.
        if entry.get("checks"):
            score = None if left_out else score
        else:
            score = _score_from_breakdown(score, category_scores, left_out, entry.get("categoryWeights"))
        out[text_id] = ScoredText(
            (
                score,
                issues,
                category_scores,
                _reconcile_confidence(_parse_confidence(entry.get("confidence")), issues),
                category_status,
            ),
            [c for c in entry.get("checks") or [] if isinstance(c, dict)] or None,
            _parse_weights(entry.get("categoryWeights")),
            _parse_failed_categories(entry),
        )
    return out


def score_single_requirement_text(
    description: str,
    scoring_client: BatchedScoringClient,
    criteria_retriever: CriteriaRetriever | None,
    kb_context: str | None,
    category_checklist: list[str] | None,
    user_id: str | None = None,
    relatives: dict | None = None,
) -> tuple[
    int | None,
    list[str],
    QualityCategoryScores | None,
    QualityConfidence | None,
    QualityCategoryStatus | None,
]:
    """CR-7d rescore: the single ad-hoc-string counterpart to
    _apply_quality_scores below, for re-judging ONE already-formalized
    requirement's current title+description after a manual/AI-chat edit --
    reuses the exact same call/prompt/tolerant-parsing rules instead of a
    second, drifting implementation, just with no WorkItemNode/tree to
    mutate in place (returns the parsed result instead).

    `category_checklist`, when supplied (the item's OWN previously-scored
    categoryScores keys), forces the rescore to judge the SAME rubric as the
    original scoring pass -- see score_requirements_for_document's own
    docstring for why this is a genuine determinism guarantee, not just a
    hint. Passing None (e.g. the item was never successfully scored before)
    falls back to that method's own kb_context-derived/fixed-5-dimension
    behavior, same as a first-time scoring pass would.

    Returns (score, issues, category_scores, confidence, category_status) -- the 4th element
    is SWEEP.md section 7's abstain channel (see QualityConfidence,
    app.workitem.model), parsed with the same tolerance as everything else
    here: a missing/malformed value is None, never a crash. The 5th is the
    categories assessed without a score (QualityCategoryStatus), or None. `relatives`: the item's parents and children, sent with it
    so the model judges it in context as the job did."""
    scored = score_texts_together(
        {"adhoc": description},
        scoring_client,
        criteria_retriever,
        kb_context,
        category_checklist,
        user_id=user_id,
        relatives=relatives,
    )["adhoc"]
    if scored is None:
        return None, [], None, None, None
    return scored


def _parse_failed_categories(entry: dict) -> list[str] | None:
    """The categories with an unmet condition a check-graded entry names ("failedCategories"), or None when it was not graded by checks."""
    if not entry.get("checks"):
        return None
    raw = entry.get("failedCategories")
    return [name for name in raw if isinstance(name, str) and name.strip()] if isinstance(raw, list) else []


def _parse_category_scores(raw: object) -> QualityCategoryScores | None:
    """Tolerant of a missing/malformed/wrongly-shaped categoryScores entry --
    same all-or-nothing philosophy as quality_score itself: any single
    dimension being absent, non-int, or out of 0-100 range discards the
    WHOLE breakdown for this node (a partial breakdown would be misleading
    -- e.g. showing clarity but silently omitting testability reads as
    "testability wasn't judged" rather than "the model's response was
    malformed"), falling back to quality_category_scores=None, never
    crashing the batch.

    Dynamic keys (not the old fixed clarity/testability/atomicity/style/
    rationale 5-tuple) -- see QualityCategoryScores' own docstring (app.
    workitem.model) for why: an org's ingested KB checklist can define its
    own category names. Still requires at least one entry and every value
    to be a genuine 0-100 int -- an empty object or one malformed value
    still discards the whole thing, same tolerance as before."""
    if not isinstance(raw, dict) or not raw:
        return None
    values: dict[str, int] = {}
    for key, value in raw.items():
        if not isinstance(value, int) or isinstance(value, bool) or not (0 <= value <= 100):
            return None
        values[key] = value
    return values


def _parse_category_status(raw: object) -> QualityCategoryStatus | None:
    """The categories assessed without a score ({name: "not_applicable" | "insufficient_evidence"}), or None when there are none.
    Same all-or-nothing tolerance as _parse_category_scores: one malformed value discards the map."""
    if not isinstance(raw, dict) or not raw:
        return None
    status: dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or value not in CATEGORY_STATUSES:
            return None
        status[key] = value
    return status


def _score_from_breakdown(
    score: int | None,
    category_scores: QualityCategoryScores | None,
    left_out: list[str],
    weights: object = None,
) -> int | None:
    """The score an item shows: computed from exactly the category scores its breakdown shows (app.leveling.score_levels.
    overall_from_scores), so it can always be recomputed from what is on screen. None while a required category is not assessed at
    all: a score over part of the required list would be presented as the whole. An answer with no breakdown keeps its own score."""
    if left_out:
        return None
    if category_scores:
        return overall_from_scores(category_scores, _parse_weights(weights))
    return score


def _parse_weights(raw: object) -> dict[str, float] | None:
    """The rubric's stated weights an entry carries ("categoryWeights", app.leveling.checks.grading.stated_weights), or None."""
    if not isinstance(raw, dict) or not raw:
        return None
    weights = {k: float(v) for k, v in raw.items() if isinstance(k, str) and isinstance(v, int | float) and not isinstance(v, bool) and v > 0}
    return weights if len(weights) == len(raw) else None


_COMPLETENESS_KEY = "completeness_as_requirement"

# C10: the id a proposed rewrite is scored under, beside its node's own id, in the same scoring call.
_PROPOSAL_SUFFIX = "::proposed"


def proposal_id(local_id: str) -> str:
    return f"{local_id}{_PROPOSAL_SUFFIX}"


def _is_rewrite(statement: str, description: str) -> bool:
    """Whether enrichment changed the wording (whitespace and markup aside): only then is there a proposal to score."""
    return " ".join(description_for_model(statement).split()) != " ".join(description_for_model(description).split())


def _conform_category_scores(
    scores: dict[str, int] | None, category_checklist: list[str]
) -> tuple[dict[str, int] | None, list[str]]:
    """Holds one node's category scores to the fixed list. Names are matched without regard to case or surrounding spaces and
    returned in the list's own spelling and order; names outside the list (the built-in completeness check apart) are dropped;
    a category the model left out is reported, never invented. `(None, [])` when nothing was scored."""
    kept, _status, left_out = _conform_assessment(scores, None, category_checklist)
    return kept, left_out


def _conform_assessment(
    scores: dict[str, int] | None,
    status: QualityCategoryStatus | None,
    category_checklist: list[str],
) -> tuple[dict[str, int] | None, QualityCategoryStatus | None, list[str]]:
    """_conform_category_scores for the scores and the statuses together: both are held to the fixed list (in its spelling and
    order, names outside it dropped, a score winning over a status for the same name), and a required category is left out only
    when it is in neither. `(None, None, [])` when nothing was scored."""
    if scores is None:
        return None, None, []
    required = list(category_checklist)
    if not any(name.strip().casefold() == _COMPLETENESS_KEY for name in required):
        required.append(_COMPLETENESS_KEY)
    by_key = {name.strip().casefold(): name for name in required}

    def held(values: dict[str, object] | None) -> dict:
        kept: dict = {}
        for key, value in (values or {}).items():
            canonical = by_key.get(key.strip().casefold())
            if canonical is not None and canonical not in kept:
                kept[canonical] = value
        return kept

    kept_scores = held(scores)
    kept_status = {name: value for name, value in held(status).items() if name not in kept_scores}
    ordered = {name: kept_scores[name] for name in required if name in kept_scores}
    ordered_status = {name: kept_status[name] for name in required if name in kept_status}
    left_out = [name for name in required if name not in ordered and name not in ordered_status]
    return ordered, ordered_status or None, left_out


# Flags that say the candidate is not a well-formed requirement. A model that
# raises one of these cannot also be "high" confident in the item as a
# requirement, so the pair would contradict itself on screen.
_STRUCTURAL_ISSUES = frozenset(
    {
        RequirementQualityIssue.FRAGMENT.value,
        RequirementQualityIssue.PLACEHOLDER.value,
        RequirementQualityIssue.NOT_A_REQUIREMENT.value,
    }
)


def _reconcile_confidence(
    confidence: QualityConfidence | None,
    issues: Sequence[str],
) -> QualityConfidence | None:
    """Caps HIGH at MEDIUM when a structural flag is present. Only ever
    lowers; None (no usable answer) stays None, LOW and MEDIUM are kept."""
    if confidence is QualityConfidence.HIGH and _STRUCTURAL_ISSUES.intersection(issues):
        return QualityConfidence.MEDIUM
    return confidence


def _parse_confidence(raw: object) -> QualityConfidence | None:
    """Tolerant of a missing, non-string, or off-vocabulary 'confidence'
    value -- returns None, never raises, same closed-vocabulary philosophy
    as the `issues` filter and the same "one malformed field never crashes
    the batch" rule as _parse_category_scores above.

    None means "the model said nothing usable about its confidence", which
    is deliberately NOT the same as HIGH and deliberately NOT treated as a
    review signal: `responseSchema` is best-effort in this system (an
    Ollama version that rejects response_format degrades to a schema-less
    retry, see _response_schemas.py's header), so a missing value is far
    more likely a transport/degradation artifact than a real judgment, and
    flagging every item on a degraded run would drown the real signal."""
    if not isinstance(raw, str):
        return None
    try:
        return QualityConfidence(raw)
    except ValueError:
        return None


def _check_scoring_canary(entry: object) -> None:
    """Asserts the injected sentinel (see _CANARY_TEXT) came back scored
    below _CANARY_MAX_SCORE. Log-only on every failure path -- see the
    canary constants' own comment for why this is never a gate and never an
    IntegrityWarning.

    A missing or malformed entry counts as a failure too, and for the same
    reason a too-high score does: the prompt demands an entry for EVERY
    input key, so the sentinel being absent means either the model stopped
    honoring that instruction or the response was truncated -- both are
    exactly the drift this probe exists to surface. Distinct messages per
    case so a log reader can tell 'the rubric moved' from 'the response
    didn't come back whole'."""
    if not isinstance(entry, dict):
        logger.warning(
            "Scoring drift probe: the known-bad canary item got no usable entry back (%r) -- the model "
            "either stopped returning one entry per input key, returned an empty object, or the response was truncated. Quality "
            "scores in this batch may not be trustworthy.",
            entry,
        )
        return
    raw_score = entry.get("score")
    if not isinstance(raw_score, int) or isinstance(raw_score, bool) or not (0 <= raw_score <= 100):
        logger.warning(
            "Scoring drift probe: the known-bad canary item came back with a non-usable score (%r). "
            "Quality scores in this batch may not be trustworthy.",
            raw_score,
        )
        return
    if raw_score > _CANARY_MAX_SCORE:
        logger.warning(
            "Scoring drift probe FAILED: a deliberately known-bad requirement scored %d (expected <= %d). "
            "The scoring model or its configuration has likely drifted -- every quality score in this "
            "batch should be treated as suspect until this is investigated.",
            raw_score,
            _CANARY_MAX_SCORE,
        )


def _match_category_checklist(
    category_scores: QualityCategoryScores | None,
    category_checklist_definitions: dict[str, str] | None,
) -> dict[str, str] | None:
    """Builds this node's quality_category_checklist -- the source for
    QualityGauge's "Per your organization's document" citation on the
    frontend -- by matching each of THIS node's own scored category keys
    against the org's ingested checklist's stated definitions.

    Matching heuristic: when `category_checklist_definitions` is supplied
    at all, its keys are, by construction, the SAME FIXED name strings
    `category_checklist` (see score_requirements_for_document's own
    docstring) instructs the scoring model to use VERBATIM as its
    categoryScores keys -- so a case-insensitive, whitespace-normalized
    EXACT lookup is enough for the overwhelming majority of real matches.
    No fuzzy/substring matching is attempted here (deliberately -- see
    known limitations below); this is a lookup, not a search.

    Known limitations: (1) a model that still drifts and renames/retypes a
    key despite the "use EXACTLY these" instruction produces no match for
    that key, even though a human would recognize it as the same category
    -- falls back to QualityGauge's generic description, same as if no KB
    checklist existed at all. (2) the always-injected
    'completeness_as_requirement' key (added in every category_instruction
    branch regardless of checklist source, see score_requirements_for_
    document) never has a checklist definition -- it's req2ado's own
    structural check, not part of any org's document, so it correctly never
    matches. (3) a category whose document lists only a bare name with no
    stated definition (common -- org checklists vary widely in how much
    they write per category) has no entry in category_checklist_definitions
    at all, indistinguishable here from case (1) -- both fall back the same
    way, which is the intended, honest behavior (there is genuinely nothing
    real to cite in either case).

    Returns None (not {}) when nothing matched at all -- same "absent, not
    empty" convention as quality_category_checklist's own docstring
    (app.workitem.model), letting a partial match (some categories cited,
    others not) still populate real entries rather than being discarded
    wholesale like quality_category_scores' own all-or-nothing parsing."""
    if not category_scores or not category_checklist_definitions:
        return None
    normalized = {
        name.strip().lower(): definition
        for name, definition in category_checklist_definitions.items()
    }
    matched = {
        key: normalized[key.strip().lower()]
        for key in category_scores
        if key.strip().lower() in normalized
    }
    return matched or None


_MAX_REPAIR_CALLS = 3  # distinct sets of missing categories repaired per scoring call; a rarer gap keeps its warning


def _repair_missing_categories(
    nodes: list[WorkItemNode],
    missing_by_node: dict[str, list[str]],
    scoring_client: BatchedScoringClient,
    criteria_context: str | None,
    kb_context: str | None,
    category_checklist: list[str],
    user_id: str | None,
) -> dict[str, list[str]]:
    """Completes the breakdowns that lack required categories with ONE small follow-up call per distinct set of missing names (at most
    _MAX_REPAIR_CALLS), asking only for those names, in the same frame (same context). Only the missing categories are taken from the
    answer: the item's issues and the categories it already has are never touched, and a value that is not an integer 0-100 (or a
    status, see QualityCategoryStatus) is ignored. The caller recomputes the score from the completed breakdown. Returns what is still
    missing afterwards; a failing call leaves its items as they were."""
    required = list(category_checklist)
    if not any(name.strip().casefold() == _COMPLETENESS_KEY for name in required):
        required.append(_COMPLETENESS_KEY)
    by_id = {node.local_id: node for node in nodes}
    groups: dict[tuple[str, ...], list[str]] = {}
    for node_id, missing in missing_by_node.items():
        groups.setdefault(tuple(missing), []).append(node_id)
    still_missing = dict(missing_by_node)
    # The groups that cover the most items first; ties by their names, so the choice never depends on dict order.
    for missing, node_ids in sorted(groups.items(), key=lambda g: (-len(g[1]), g[0]))[
        :_MAX_REPAIR_CALLS
    ]:
        wanted = {name.strip().casefold(): name for name in missing}
        try:
            answer = scoring_client.score_requirements_for_document(
                {
                    # The same text the item was scored on: its original statement when it has one (C10).
                    node_id: description_for_model(by_id[node_id].statement or by_id[node_id].description)
                    for node_id in node_ids
                },
                criteria_context,
                kb_context,
                list(missing),
                user_id=user_id,
            )
        except Exception as exc:  # noqa: BLE001 -- a repair only completes a breakdown; the scores already stand
            reraise_cancel(exc)
            logger.warning(
                "Completing %d item(s) with a missing category failed: %s", len(node_ids), exc
            )
            continue
        for node_id in node_ids:
            entry = answer.get(node_id) if isinstance(answer, dict) else None
            parsed = (
                _parse_category_scores(entry.get("categoryScores"))
                if isinstance(entry, dict)
                else None
            )
            parsed_status = (
                _parse_category_status(entry.get("categoryStatus"))
                if isinstance(entry, dict)
                else None
            )
            if not parsed and not parsed_status:
                continue
            found = {
                wanted[k.strip().casefold()]: v
                for k, v in (parsed or {}).items()
                if k.strip().casefold() in wanted
            }
            found_status = {
                wanted[k.strip().casefold()]: v
                for k, v in (parsed_status or {}).items()
                if k.strip().casefold() in wanted and wanted[k.strip().casefold()] not in found
            }
            node = by_id[node_id]
            merged = {**(node.quality_category_scores or {}), **found}
            node.quality_category_scores = {
                name: merged[name] for name in required if name in merged
            }
            merged_status = {**(node.quality_category_status or {}), **found_status}
            node.quality_category_status = {
                name: merged_status[name] for name in required if name in merged_status and name not in merged
            } or None
            still_missing[node_id] = [
                name for name in missing_by_node[node_id] if name not in found and name not in found_status
            ]
    return {node_id: names for node_id, names in still_missing.items() if names}


def _apply_quality_scores(
    nodes: list[WorkItemNode],
    scoring_client: BatchedScoringClient,
    warnings: list[IntegrityWarning],
    node_id_prefix: str,
    criteria_context: str | None = None,
    kb_context: str | None = None,
    category_checklist: list[str] | None = None,
    category_checklist_definitions: dict[str, str] | None = None,
    progress_callback: ProgressCallback | None = None,
    user_id: str | None = None,
    relatives: dict[str, dict] | None = None,
    # False for every batch of a job but the first: one drift probe says as much as one per batch, and it is checked like any item.
    canary: bool = True,
) -> None:
    """Judges every node's FINAL formalized description in ONE batched call
    (mutates `nodes` in place -- WorkItemNode is a plain, mutable pydantic
    model). Tolerant of a missing, malformed (non-int, out of 0-100 range),
    or wrongly-shaped scoring entry for one node_id -- falls back to
    quality_score=None/quality_issues=[] for that node only, never crashes
    the batch or affects sibling nodes, same philosophy as every other
    LLM-response-parsing path in this module.

    `criteria_context` is a PRECOMPUTED reference-criteria string (see
    _build_criteria_context) -- built ONCE by the caller over the whole
    document's requirement nodes, not per chunk, so a document scored across
    several chunks (see _score_all_requirements) doesn't re-run retrieval
    once per chunk. `kb_context` is the same SharePoint/OneDrive KB context
    computed once for the whole document, threaded through for consistency.
    `category_checklist` (see KbVectorStore.get_quality_checklist), when
    supplied, is the FIXED categoryScores key list extracted once at KB
    ingestion time for the grounding document -- takes priority over
    `kb_context`'s own live-derive fallback (see score_requirements_for_
    document's own docstring for the determinism guarantee this provides).
    `category_checklist_definitions` (see KbVectorStore.
    get_quality_checklist_definitions) is category_checklist's own
    companion -- name -> the org's own stated definition text, when one
    exists -- used ONLY to populate each node's quality_category_checklist
    below (see _match_category_checklist's own docstring); never sent to
    the LLM, which has no need to be told back the definitions of names it
    was itself instructed to use. All four are independent/optional;
    omitting them is byte-identical to before any of these capabilities
    existed.

    A fixed, known-bad canary requirement (see _CANARY_TEXT) is injected
    into the batch sent to the model and its result popped off the response
    immediately, before anything else here reads it -- a cheap model/config
    drift probe (§7). It is log-only and never reaches `nodes`, `warnings`,
    the progress callback, or any caller; see _check_scoring_canary and the
    canary constants' own comments for why it is not a gate. Gated on
    settings.survey_scoring_canary_enabled (default True, preserving prior
    behavior) -- see that setting's own comment in config.py for why an
    operator kill switch exists."""
    # What the model reads is the text form of a description (tables as CSV), not the HTML it is stored as.
    # C10: a node of the canonical reading is scored on its original statement; when enrichment rewrote its description, the rewrite is
    # judged in the same call as a separate entry, so the proposal's score sits beside the original's and never replaces it.
    descriptions_by_node_id = {
        node.local_id: description_for_model(node.statement or node.description) for node in nodes
    }
    proposals = {
        node.local_id: description_for_model(node.description)
        for node in nodes
        if node.statement and _is_rewrite(node.statement, node.description)
    }
    descriptions_by_node_id.update({proposal_id(local_id): text for local_id, text in proposals.items()})
    # §7 canary: injected here (the one place the real batch is built) and
    # popped on the very next line after the call, so nothing else in this
    # function -- and no caller -- can observe it. Skipped when the
    # survey_scoring_canary_enabled kill switch is off, or (independently)
    # in the vanishingly-unlikely event a real node already owns this id,
    # since overwriting a real node's text to run a probe would be strictly
    # worse than not running the probe.
    canary_enabled = settings.survey_scoring_canary_enabled and canary
    inject_canary = canary_enabled and _CANARY_NODE_ID not in descriptions_by_node_id
    if inject_canary:
        descriptions_by_node_id[_CANARY_NODE_ID] = _CANARY_TEXT
    elif canary_enabled:
        logger.warning(
            "Scoring drift probe skipped: a real node already uses the reserved canary id %r.",
            _CANARY_NODE_ID,
        )
    # Each item's parents and children (item_relatives), sent with it so the model grades it in context (owner rule, 2026-12-16); only a
    # client grading by checks takes them, so every other client is called exactly as before. A proposal is the same item.
    facts = (
        {
            key: (relatives or {}).get(node.local_id) or {"parents": [], "children": []}
            for node in nodes
            for key in (node.local_id, proposal_id(node.local_id))
        }
        if getattr(scoring_client, "category_checks", None)
        else None
    )
    scores_by_node_id, kb_left_out = without_kb_when_blocked(
        lambda kb: scoring_client.score_requirements_for_document(
            descriptions_by_node_id,
            criteria_context,
            kb,
            category_checklist,
            user_id=user_id,
            **({"item_relatives": facts} if facts is not None else {}),
        ),
        kb_context,
        "score_requirements_for_document",
    )
    if kb_left_out:
        warnings.append(
            kb_blocked_warning("scoring", "quality scoring", [node.local_id for node in nodes])
        )
        # The category repair below asks in the same frame as the scores it completes.
        kb_context = None
    if inject_canary:
        _check_scoring_canary(scores_by_node_id.pop(_CANARY_NODE_ID, None))
    valid_issue_values = {i.value for i in RequirementQualityIssue}
    nodes_missing_categories: dict[str, list[str]] = {}
    for node in nodes:
        proposal = scores_by_node_id.pop(proposal_id(node.local_id), None)
        if node.local_id in proposals and isinstance(proposal, dict):
            node.proposed_quality_category_scores = _parse_category_scores(proposal.get("categoryScores"))
            raw = proposal.get("score")
            raw = raw if isinstance(raw, int) and not isinstance(raw, bool) and 0 <= raw <= 100 else None
            node.proposed_quality_score = (
                raw  # check-graded: the client's plain average of the graded categories, as for the original statement
                if proposal.get("checks")
                else _score_from_breakdown(raw, node.proposed_quality_category_scores, [], proposal.get("categoryWeights"))
            )
            node.proposed_quality_checks = [c for c in proposal.get("checks") or [] if isinstance(c, dict)] or None
            node.proposed_quality_failed_categories = _parse_failed_categories(proposal)

    for node in nodes:
        entry = scores_by_node_id.get(node.local_id)
        if not isinstance(entry, dict):
            continue
        raw_score = entry.get("score")
        if isinstance(raw_score, int) and not isinstance(raw_score, bool) and 0 <= raw_score <= 100:
            node.quality_score = raw_score
        else:
            raw_score = None
        record_prompt(node, entry)
        node.quality_issues = sorted(
            {
                RequirementQualityIssue(issue)
                for issue in entry.get("issues", [])
                if issue in valid_issue_values
            },
            key=lambda i: i.value,
        )
        node.quality_category_scores = _parse_category_scores(entry.get("categoryScores"))
        node.quality_category_status = _parse_category_status(entry.get("categoryStatus"))
        # Graded by the rubric's fixed checks (app.leveling.checks.grading): each check's result and the weights the total used.
        node.quality_checks = [c for c in entry.get("checks") or [] if isinstance(c, dict)] or None
        node.quality_failed_categories = _parse_failed_categories(entry)
        node.quality_category_weights = _parse_weights(entry.get("categoryWeights"))
        if category_checklist:
            # A fixed list is enforced in code: the prompt asks for it and the schema only checks the shape.
            node.quality_category_scores, node.quality_category_status, left_out = _conform_assessment(
                node.quality_category_scores, node.quality_category_status, category_checklist
            )
            if left_out:
                nodes_missing_categories[node.local_id] = left_out
        if raw_score is not None and node.quality_checks is None:
            # The score is the one its breakdown gives; one still missing a required category is settled after the repair below. A
            # check-graded item keeps the client's plain average of its graded categories.
            node.quality_score = _score_from_breakdown(
                raw_score, node.quality_category_scores, [], entry.get("categoryWeights")
            )
        node.quality_category_checklist = _match_category_checklist(
            node.quality_category_scores,
            category_checklist_definitions,
        )
        node.quality_confidence = _reconcile_confidence(
            _parse_confidence(entry.get("confidence")),
            [i.value for i in node.quality_issues],
        )

    # Items that needed a second vote and lost it to an upstream failure: their scores stand, on one vote. The reason is the failure's own
    # summary (status and the orchestrator's error text), kept so the failure can be investigated from the job alone.
    single_vote = {
        node.local_id: entry[SINGLE_VOTE_KEY]
        for node in nodes
        if isinstance(entry := scores_by_node_id.get(node.local_id), dict) and entry.get(SINGLE_VOTE_KEY)
    }
    if single_vote:
        from app.survey.orchestrator_llm_client import LEFT_OUT_OF_VOTE

        # The cause as it was: an answer that left the items out is not a failed call.
        cause = (
            "the second vote's answer left them out"
            if all(reason == LEFT_OUT_OF_VOTE for reason in single_vote.values())
            else "the second vote failed"
        )
        message = f"Quality scores of {len(single_vote)} item(s) rest on one vote: {cause}."
        logger.warning("%s (%s)", message, next(iter(single_vote.values())))
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SCORING_SINGLE_VOTE,
                message,
                node_ids=list(single_vote),
                detail={"branch": node_id_prefix or "(root)", "error": next(iter(single_vote.values()))},
            )
        )

    # A check-graded item with no graded category has no overall number (its categories carry statuses): it is graded, not missing.
    missing_nodes = [node for node in nodes if node.quality_score is None and node.quality_checks is None]
    missing_or_invalid = [node.local_id for node in missing_nodes]
    if missing_or_invalid:
        preview = ", ".join(f'"{n.title}"' for n in missing_nodes[:5])
        if len(missing_nodes) > 5:
            preview += f", and {len(missing_nodes) - 5} more"
        message = f"Quality scoring returned no valid score for {len(missing_or_invalid)} item(s): {preview}."
        logger.warning(message)
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SCORING_MISSING,
                message,
                node_ids=missing_or_invalid,
                detail={
                    "branch": node_id_prefix or "(root)",
                    # "no_matching_keys": not one requested item got a score
                    # (a systematic fault -- the answer carried none of our
                    # keys), as opposed to "partial": some were scored and
                    # these were skipped or invalid.
                    "reason": "no_matching_keys" if len(missing_nodes) == len(nodes) else "partial",
                },
            )
        )
        if progress_callback is not None:
            progress_callback(
                LevelingProgress(
                    phase="chunk_warning",
                    branch_index=None,
                    branch_count=0,
                    blocks_done=0,
                    blocks_total=0,
                    kb_grounded=False,
                    kb_citations=[],
                    warning_message=message,
                )
            )

    if nodes_missing_categories and category_checklist:
        repaired_ids = set(nodes_missing_categories)
        nodes_missing_categories = _repair_missing_categories(
            nodes,
            nodes_missing_categories,
            scoring_client,
            criteria_context,
            kb_context,
            category_checklist,
            user_id,
        )
        # The score is recomputed from the completed breakdown; an item still missing a required category has none (below).
        for node in nodes:
            if node.local_id in repaired_ids and node.quality_score is not None and node.quality_checks is None:
                node.quality_score = _score_from_breakdown(
                    node.quality_score,
                    node.quality_category_scores,
                    nodes_missing_categories.get(node.local_id, []),
                    node.quality_category_weights,
                )
    if nodes_missing_categories:
        left_out_names = sorted(
            {name for names in nodes_missing_categories.values() for name in names}
        )
        for node in nodes:
            if node.local_id in nodes_missing_categories:
                node.quality_score = None  # a score over part of the required list is never shown as the whole
        # Counts only: the names are the company's own material and stay in the warning's detail, not in the log or the narration.
        message = (
            f"Quality scoring left out {len(left_out_names)} required category(ies) for "
            f"{len(nodes_missing_categories)} item(s); their breakdowns are incomplete, so they have no quality score."
        )
        logger.warning(message)
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SCORING_INCONSISTENT_CATEGORIES,
                message,
                node_ids=list(nodes_missing_categories),
                detail={"branch": node_id_prefix or "(root)", "missingCategories": left_out_names},
            )
        )
        if progress_callback is not None:
            progress_callback(
                LevelingProgress(
                    phase="chunk_warning",
                    branch_index=None,
                    branch_count=0,
                    blocks_done=0,
                    blocks_total=0,
                    kb_grounded=False,
                    kb_citations=[],
                    warning_message=message,
                )
            )

    # Determinism guard (user-reported concern): categoryScores keys are now
    # dynamic (see QualityCategoryScores' own docstring) -- the model is
    # instructed to fix its category names ONCE from the KB material and
    # reuse the SAME set for every node in this call, but nothing besides
    # the prompt enforces that. A model that drifts to a different key set
    # partway through the SAME batched response is a real correctness
    # signal worth surfacing to a reviewer (inconsistent categories would
    # render as different gauge dimensions per node in the UI) -- not a
    # crash, since each node's own breakdown is still independently valid.
    scored_key_sets = {_categories_of(node) for node in nodes if node.quality_category_scores}
    # With a fixed list a difference can only be a missing category, which is reported (with its names) above.
    if len(scored_key_sets) > 1 and not nodes_missing_categories:
        message = (
            f"Quality scoring used {len(scored_key_sets)} different sets of category names across items in "
            "the same batch -- the model did not stay consistent, so quality breakdowns may not line up "
            "for comparison."
        )
        logger.warning(message)
        warnings.append(
            IntegrityWarning.make(
                WarningKind.SCORING_INCONSISTENT_CATEGORIES,
                message,
                detail={
                    "branch": node_id_prefix or "(root)",
                    "distinctKeySetCount": len(scored_key_sets),
                },
            )
        )
        if progress_callback is not None:
            progress_callback(
                LevelingProgress(
                    phase="chunk_warning",
                    branch_index=None,
                    branch_count=0,
                    blocks_done=0,
                    blocks_total=0,
                    kb_grounded=False,
                    kb_citations=[],
                    warning_message=message,
                )
            )
