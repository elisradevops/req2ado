# ingestion/app/leveling/id_tree_builder.py
"""Shared node-construction core for ALL THREE deterministic hierarchy
sources (`app.leveling.id_hierarchy`'s table-row, ID-bearing-heading, and
structural-heading adapters). This module does NO hierarchy or typing
logic of its own -- every `HierarchyRow` it consumes already carries its
resolved `node_type`/`parent_index` from its own adapter (see
`id_hierarchy.HierarchyRow`'s own docstring for why that split exists).
Its only job is construction: `local_id` assignment, folding non-node rows
into their nearest node-producing ancestor's description, both hashes,
`grounding_score`, `title`, `tags`, and (optionally) one batched LLM title/
tag improvement pass.

This is the module that keeps the deterministic path honest against the
concern that got the FIRST version of this feature (an Epic-synthesis
mechanism) reverted: every node built here traces to a REAL row/heading
the document's own author wrote, `grounding_score` is COMPUTED (via the
same `_grounding_score` every other SURVEY node uses), never a hardcoded
constant, and nothing here ever invents a node that has no real source
row backing it."""

from __future__ import annotations

import hashlib
import logging
import re
from collections.abc import Callable
from typing import Protocol

from app.canonical.model import SourceRef, Table
from app.distillation.description import assemble_description
from app.distillation.title import extract_baseline_title
from app.leveling.bounded_chunks import run_chunks_bounded
from app.leveling.customer_id import extract_customer_requirement_code
from app.leveling.document_grammar import derived_marks, invents_obligation

# Previously a second, independent copy of llm_leveling.py's own
# _significant_words/_grounding_score with an ASCII-only word pattern --
# confirmed real bug (NEW-04): it silently emptied the significant-word set
# (and made grounding_score trivially 1.0, "can't judge, assume fine") for
# Hebrew/Arabic/any non-Latin script content, reopening exactly the gap
# _apply_synthesis_pass's own grounding_score line below claims to have
# closed. Extracted to grounding.py instead (Phase 6) -- a leaf module with
# zero intra-package dependencies, so both this module and llm_leveling.py
# (which itself imports THIS module for pipeline plumbing) can import it
# without the circular import a direct cross-import between the two would
# create. Aliased under the original private names so every call site below
# needs no change.
from app.leveling.grounding import grounding_score as _grounding_score
from app.leveling.hierarchy_rules import states_a_requirement
from app.leveling.id_hierarchy import HierarchyRow
from app.leveling.live_context import current_stage_counter
from app.leveling.narration_publisher import LevelingProgress, ProgressCallback
from app.leveling.tree_builder import _hash_description, _table_to_html, strip_repeated_titles
from app.survey.keyed_calls import KeyedEntries, normalize_keyed_result, retry_omitted
from app.workitem.model import (
    IntegrityWarning,
    RequirementTag,
    WarningKind,
    WarningSeverity,
    WorkItemMode,
    WorkItemNode,
    WorkItemType,
    record_prompt,
)

logger = logging.getLogger(__name__)


def _recover_keyed_result(
    raw_result: object,
    chunk_ids: list[str],
    payload: dict,
    call: Callable[[dict], object],
    pass_name: str,
) -> tuple[dict, bool]:
    """One chunk's keyed answer as (result, nothing_matched). `nothing_matched` is True only
    when not a single requested id came back even after the retry -- a systematic failure
    (the call "worked" but the answer carries none of our keys), reported as a failure
    rather than as an "omission".

    A pass migrated to the keyed-result module (app.survey.keyed_calls) hands back a
    `KeyedEntries`, which has already been normalised, retried once for its omitted ids and
    classified -- it is used as it is, so the retry never runs twice. Any other answer gets
    the same normalisation and bounded retry here until its pass is migrated."""
    if isinstance(raw_result, KeyedEntries):
        return raw_result, raw_result.reason == "no_matching_keys"
    result = normalize_keyed_result(raw_result, chunk_ids)
    if any(node_id not in result for node_id in chunk_ids) and not any(
        node_id in result for node_id in chunk_ids
    ):
        # Ids only, never content, each key cut short -- the line that was missing when a prod job
        # returned empty structured answers for every pass and nothing recorded what came back.
        top_level_keys = (
            [str(key)[:40] for key in list(raw_result)[:3]] if isinstance(raw_result, dict) else []
        )
        logger.warning(
            "%s enhancement: response had none of the %d requested ids (type=%s, top-level keys=%d, first keys=%s)",
            pass_name,
            len(chunk_ids),
            type(raw_result).__name__,
            len(raw_result) if isinstance(raw_result, dict) else 0,
            top_level_keys,
        )
    result, _extra_calls = retry_omitted(
        result, chunk_ids, payload, call, f"{pass_name} enhancement"
    )
    return result, not any(node_id in result for node_id in chunk_ids)


def _chunk_failure_warning(
    warnings: list[IntegrityWarning],
    progress_callback: ProgressCallback | None,
    message: str,
    node_ids: list[str],
    pass_name: str,
    reason: str,
) -> None:
    """The shared "this chunk produced nothing usable" record: an
    ENHANCEMENT_CALL_FAILED (pipeline_issue, not the auto_fixed of an
    omission) plus a `chunk_warning` narration event."""
    warnings.append(
        IntegrityWarning.make(
            WarningKind.ENHANCEMENT_CALL_FAILED,
            message,
            node_ids=node_ids,
            detail={"pass": pass_name, "reason": reason},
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


def _count_done(stage: str, count: int) -> None:
    """Job transparency: tells the job's exact-count tracker that a chunk of this
    pass has finished (its call returned, or failed). A no-op unless live
    progress is on."""
    counter = current_stage_counter()
    if counter is not None:
        counter.advance(stage, count)


def _hash_identity_for_row(description: str, source_ref: SourceRef, id_text: str) -> str:
    """Table-row variant of tree_builder._hash_identity -- every row from
    ONE Table shares that Table's single source_ref (see SourceRef's own
    docstring), so two byte-identical leaf texts at different requirement
    IDs would otherwise hash-collide and wrongly collapse into one work
    item on first ingest. Folding in the row's own dotted id_text (a real,
    stable, document-derived disambiguator) fixes this without touching
    tree_builder._hash_identity itself, which BASELINE's golden fidelity
    tests pin. Only used when HierarchyRow.id_disambiguator_needed is True
    (table rows) -- heading-sourced rows already get a real, unique
    per-block source_ref and use the existing _hash_identity unchanged.

    `description` is accepted for call-site-shape symmetry but NOT hashed
    (see tree_builder._hash_identity's own docstring for why) -- id_text is
    already the real, stable, document-derived disambiguator this needs;
    description here is `row.label`, verbatim source text, so dropping it
    changes nothing about stability, only removes a redundant input."""
    return hashlib.sha256(
        f"{source_ref.document_path}\x00{source_ref.start_offset}\x00{source_ref.end_offset}\x00{id_text}".encode()
    ).hexdigest()


def _hash_identity(description: str, source_ref: SourceRef) -> str:
    """`description` is accepted for call-site-shape symmetry with
    _hash_identity_for_row but NOT hashed -- see
    tree_builder._hash_identity's own docstring. Every call site in this
    module already gives each node its own distinct source_ref."""
    return hashlib.sha256(
        f"{source_ref.document_path}\x00{source_ref.start_offset}\x00{source_ref.end_offset}".encode()
    ).hexdigest()


class TitleTagClient(Protocol):
    """Optional, narrow LLM capability: given every deterministic leaf's
    own id -> text, return a short scannable title and a tag list per id.
    Omitting this entirely (the default) is byte-identical to the pure-
    deterministic path -- structure, typing and description NEVER depend
    on this call succeeding. One batched call per document (not per row),
    matching this codebase's own repeatedly-stated principle that a one-
    call-per-node design is both slower and worse than one call per whole
    unit of work (see SectionAnalysisClient's own docstring history)."""

    def title_and_tags_for_rows(
        self,
        texts_by_row_id: dict[str, str],
        user_id: str | None = None,
    ) -> dict[str, dict]: ...


_TITLE_TAG_CHUNK_SIZE = 150
_VALID_TAGS = {t.value for t in RequirementTag}


def _coerce_tags(raw_tags: list) -> list[RequirementTag]:
    """The valid tags in a model's list. Compared case-insensitively and trimmed: structured
    outputs do not guarantee the capitalisation of enum values (Anthropic documents that a value
    can come back differing only in case), and a tag the model got right except for its casing
    should not be silently dropped. Unknown tags and non-strings are still ignored."""
    tags: list[RequirementTag] = []
    for raw in raw_tags:
        if isinstance(raw, str) and raw.strip().lower() in _VALID_TAGS:
            tags.append(RequirementTag(raw.strip().lower()))
    return tags


def title_tag_updates(entry: dict) -> dict:
    """What one title/tag response entry changes on its node: only the keys
    that carry a usable value (`title`, `tags`). Shared by the pipeline's
    `_apply_title_tag_pass` and the post-hoc retry endpoint (POST
    /enhance-items) so a retried item is judged by exactly the same rules as
    one enhanced on the first run -- two hand-copied versions would drift.
    Tags are not type-gated here, matching this pass's original behaviour."""
    updates: dict = {}
    raw_title = entry.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        updates["title"] = extract_baseline_title(raw_title)
    raw_tags = entry.get("tags")
    if isinstance(raw_tags, list):
        updates["tags"] = _coerce_tags(raw_tags)
    return updates


def synthesis_updates(entry: dict, original_text: str, node_type: WorkItemType) -> dict:
    """What one synthesis response entry changes on its node. `description`
    always arrives with `fidelity_hash` and `grounding_score` (recomputed
    against the ORIGINAL verbatim text, not the new one -- a self-comparison
    would always read 1.0). Shared with POST /enhance-items; see
    `title_tag_updates`."""
    updates: dict = {}
    raw_text = entry.get("text")
    # A rewrite that turns a statement with no obligation into a requirement ("None." -> "The system shall ...") is invented: the source
    # wording stays (app.leveling.document_grammar.invents_obligation).
    if isinstance(raw_text, str) and invents_obligation(raw_text, original_text):
        raw_text = None
    if isinstance(raw_text, str) and raw_text.strip():
        description = raw_text.strip()
        updates["description"] = description
        updates["fidelity_hash"] = _hash_description(description)
        updates["grounding_score"] = _grounding_score(description, original_text)
    raw_title = entry.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        updates["title"] = extract_baseline_title(raw_title)
    raw_tags = entry.get("tags")
    # Requirement-only -- gated explicitly at assignment time, not merely via
    # the pass's needs_synthesis-scoped caller: _repair_requirement_hierarchy
    # can re-type a synthesized leaf to FEATURE AFTER this pass runs, so a
    # check anywhere upstream of that repair wouldn't reflect the node's
    # final type.
    if isinstance(raw_tags, list) and node_type == WorkItemType.REQUIREMENT:
        updates["tags"] = _coerce_tags(raw_tags)
    return updates


def _apply_title_tag_pass(
    nodes: list[WorkItemNode],
    leaf_node_ids: list[str],
    title_tag_client: TitleTagClient,
    warnings: list[IntegrityWarning],
    progress_callback: ProgressCallback | None = None,
    subtree_index: int | None = None,
    subtree_count: int | None = None,
    subtree_label_prefix: str | None = None,
    # How many of this pass's independent chunks may be in flight at once
    # (see app.config.Settings.survey_chunk_concurrency). 1 (the default)
    # is the byte-identical previous behavior: one chunk at a time, on the
    # calling thread, with no ThreadPoolExecutor constructed at all.
    chunk_concurrency: int = 1,
    user_id: str | None = None,
) -> None:
    """Fail-open: any exception leaves every node's deterministic title
    and empty tags exactly as constructed -- the batched call is a pure
    enhancement, never a dependency. Chunked so a large document (e.g.
    hundreds of AirPro-style leaves) doesn't risk the same bounded-
    response-size problems this codebase's own schema module documents
    for large single calls.

    Real gap this closes (confirmed live, AirPro document): a subtree with
    enough leaves to need >1 chunk (or even just ONE genuinely slow chunk on
    a big model) previously had no narration between chunks at all --
    _detect_deterministic_subtrees's own kickoff event fires once per
    SUBTREE, before this loop even starts, and stays frozen for however long
    every chunk inside it takes. Firing here, per chunk, closes that.

    Chunks may run concurrently, bounded by `chunk_concurrency` (see
    app.config.Settings.survey_chunk_concurrency). Determinism is preserved
    structurally, not by luck: the client call is the ONLY work that leaves
    the calling thread, results come back by chunk INDEX (never completion
    order), and every mutation/warning/narration happens in the fixed-order
    merge loop below -- so the node list, the warnings list, and the
    narration stream are byte-identical to a serial run. Fail-soft per
    chunk is unchanged: one chunk's exception still yields exactly its own
    ENHANCEMENT_CALL_FAILED warning plus a `chunk_warning` event, and every
    other chunk still applies."""
    if not leaf_node_ids:
        return
    by_id = {n.local_id: n for n in nodes}
    total_chunks = -(
        -len(leaf_node_ids) // _TITLE_TAG_CHUNK_SIZE
    )  # ceil division, no float rounding
    # PHASE 1 -- chunk construction, on the calling thread, in document
    # order. Narration is NOT fired here: see _fire_chunk_kickoff below.
    chunk_payloads: list[dict[str, str]] = []
    chunk_id_lists: list[list[str]] = []
    for start in range(0, len(leaf_node_ids), _TITLE_TAG_CHUNK_SIZE):
        chunk_ids = leaf_node_ids[start : start + _TITLE_TAG_CHUNK_SIZE]
        chunk_id_lists.append(chunk_ids)
        chunk_payloads.append({node_id: by_id[node_id].description for node_id in chunk_ids})

    def _fire_chunk_kickoff(index: int) -> None:
        """One chunk's pre-dispatch narration event, fired from the merge
        loop immediately BEFORE that chunk's outcome is pulled -- never
        up-front for every chunk. `run_chunks_bounded` is lazy, so pulling
        an outcome is what performs the call at chunk_concurrency=1: this
        keeps the narrate -> call -> narrate -> call interleave the serial
        code had, instead of emitting every chunk's event back-to-back
        before any call starts (which would drive the frontend's progress
        bar straight to ~94% and freeze it there for the whole pass).
        Firing here on the calling thread rather than from inside a worker
        is what keeps narration in document order and needs no lock: the
        same reasoning llm_leveling._map_figures_tables_to_nodes'
        _fire_map_scope already documents for its own concurrent batches."""
        if progress_callback is None:
            return
        chunk_ids = chunk_id_lists[index]
        start = index * _TITLE_TAG_CHUNK_SIZE
        chunk_num = index + 1
        label_prefix = f"{subtree_label_prefix} -- " if subtree_label_prefix else ""
        progress_callback(
            LevelingProgress(
                phase="deterministic_subtree",
                branch_index=None,
                branch_count=0,
                # blocks_done/blocks_total (not 0/0) -- chunk_num/total_chunks
                # were already being computed for the narration TEXT below;
                # feeding the same real fraction into these fields lets
                # ProgressBanner.tsx's existing blocksTotal>0 percentage
                # calculation render a real "~N% of this section" instead
                # of always falling through to "no progress estimate for
                # this step yet" for the whole duration of a multi-chunk
                # pass (confirmed live: 2+ minutes with zero numeric signal
                # on a real 682-block document).
                blocks_done=start,
                blocks_total=len(leaf_node_ids),
                kb_grounded=False,
                kb_citations=[],
                subtree_index=subtree_index,
                subtree_count=subtree_count,
                subtree_label=(
                    f"{label_prefix}enhancing titles/tags for {len(chunk_ids)} node(s) "
                    f"(chunk {chunk_num} of {total_chunks})"
                ),
                subtree_part=("improve", chunk_num, total_chunks, len(chunk_ids)),
            )
        )

    # PHASE 2 -- the ONLY thing that runs off the calling thread: the client
    # call. No mutation, no warning append, no narration inside the worker.
    outcomes = run_chunks_bounded(
        chunk_payloads,
        lambda texts_by_id: title_tag_client.title_and_tags_for_rows(texts_by_id, user_id=user_id),
        chunk_concurrency,
    )

    # PHASE 3 -- merge in fixed CHUNK order on the calling thread. Every
    # `warnings.append`, every `progress_callback`, and every node mutation
    # happens here, so the resulting warning list and narration stream are
    # byte-identical to a serial run regardless of completion order.
    for kickoff_index in range(len(chunk_id_lists)):
        _fire_chunk_kickoff(kickoff_index)
        outcome = next(outcomes)
        chunk_ids = chunk_id_lists[outcome.chunk_index]
        _count_done("improve", len(chunk_ids))
        if outcome.error is not None:
            message = (
                f"Title/tag enhancement call failed for {len(chunk_ids)} deterministic "
                f"leaf node(s) -- kept their deterministic titles and empty tags: {outcome.error}"
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_CALL_FAILED,
                    message,
                    node_ids=chunk_ids,
                    detail={"pass": "title_tag"},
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
            continue
        result, nothing_matched = _recover_keyed_result(
            outcome.value,
            chunk_ids,
            chunk_payloads[outcome.chunk_index],
            lambda payload: title_tag_client.title_and_tags_for_rows(payload, user_id=user_id),
            "title_tag",
        )
        if nothing_matched:
            _chunk_failure_warning(
                warnings,
                progress_callback,
                f"Title/tag enhancement returned no entries for any of the {len(chunk_ids)} requested node(s), even after a "
                "retry -- they kept their original text.",
                chunk_ids,
                "title_tag",
                "no_matching_keys",
            )
            continue

        missing = [node_id for node_id in chunk_ids if node_id not in result]
        if missing:
            message = (
                f"Title/tag enhancement response omitted {len(missing)} of {len(chunk_ids)} "
                "requested node(s) -- those kept their deterministic titles and empty tags."
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_RESPONSE_INCOMPLETE,
                    message,
                    node_ids=missing,
                    detail={"pass": "title_tag"},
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
        for node_id in chunk_ids:
            entry = result.get(node_id)
            if not entry:
                continue
            node = by_id[node_id]
            updates = title_tag_updates(entry)
            if "title" in updates:
                node.title = updates["title"]
            if "tags" in updates:
                node.tags = updates["tags"]
            if updates:
                record_prompt(node, entry)


class ParentSummaryClient(Protocol):
    """Optional, narrow LLM capability for Epic/Feature (container) nodes --
    distinct from TitleTagClient above, which only ever touches Requirement
    leaves. Without this, an Epic/Feature's title AND description are both
    `extract_baseline_title(heading_text)` -- a VERBATIM copy of the
    source document's own section heading, identical to each other
    (confirmed real gap, live: "Controls:", "Over 28V VDC input" read as
    section titles, not ADO's own Epic/Feature framing -- a portfolio-level
    strategic goal / a capability delivering direct user value,
    respectively). Given every id -> {title, requirement_titles,
    requirement_descriptions} (see _apply_parent_summary_pass's own
    docstring for what those two lists actually contain -- NOT just direct
    children), returns a distinct, synthesized {title, description} per
    id. One batched call for every Epic/Feature in the document at once
    (not per node), same "one call per whole unit of work" principle as
    TitleTagClient."""

    def summarize_parent_nodes(
        self,
        nodes_by_id: dict[str, dict],
        user_id: str | None = None,
    ) -> dict[str, dict]: ...


_PARENT_SUMMARY_CHUNK_SIZE = 150
# Same rough estimate this codebase already uses for its other token-budget
# gates (llm_leveling.py's own _CHARS_PER_TOKEN_ESTIMATE) -- kept as an
# independent constant here rather than imported, since llm_leveling.py
# imports FROM this module (id_tree_builder.py sits lower in the
# dependency graph); importing back would be circular.
_CHARS_PER_TOKEN_ESTIMATE = 4
# Real gap this closes: a parent's rollup payload (see
# _collect_descendant_requirement_texts) grows with its SUBTREE size, not
# a fixed per-item size like TitleTagClient/SynthesisClient's inputs --
# _PARENT_SUMMARY_CHUNK_SIZE alone (a plain node-COUNT cap) does nothing
# to bound that. Confirmed on a real 554-node AirPro job: 126 Epic/Feature
# nodes fit in one node-count chunk, but their combined rollup payload was
# ~184KB (~46K estimated tokens) -- a single call that size is a real
# latency/reliability risk (this codebase's own coverage_budget_tokens
# fix exists for the identical class of problem on the analyze_section
# path). Deliberately conservative for a local model's real context
# window, same order of magnitude as llm_leveling.py's own per-call
# budgets.
_PARENT_SUMMARY_TOKEN_BUDGET = 6_000


def _estimate_parent_payload_tokens(payload: dict) -> int:
    text = (
        payload["title"]
        + "".join(payload["requirement_titles"])
        + "".join(payload["requirement_descriptions"])
    )
    return len(text) // _CHARS_PER_TOKEN_ESTIMATE


def _collect_descendant_requirement_texts(
    node_id: str,
    children_by_parent: dict[str, list[str]],
    by_id: dict[str, WorkItemNode],
) -> list[tuple[str, str]]:
    """Walks EVERY descendant of `node_id` (not just direct children) and
    returns (title, description) for each REQUIREMENT-type leaf found,
    document order. Real gap this closes: the spec's own hierarchy rule
    allows arbitrary nesting at every tier ("a Requirement MAY be a child
    of a Requirement (sub-Req)... an Epic child of an Epic (sub-Epic)",
    see id_hierarchy.classify_by_nesting's own docstring) -- an Epic whose
    direct child is a Requirement that ITSELF has nested sub-Requirement
    children would otherwise only ever see that one direct child's own
    text, never the grandchildren buried underneath it. Recursing through
    every descendant regardless of type (Epic/Feature/Requirement) and
    collecting only the REQUIREMENT leaves' real text is both correct
    (nothing nested is invisible) and gives every Epic/Feature a
    consistent payload built from raw leaf content, not from a sibling
    parent's own (possibly not-yet-summarized) title -- which is what
    lets every Epic/Feature in the whole document be summarized in ONE
    unordered pass, with no Feature-before-Epic (or nested-Epic depth)
    ordering dependency at all.

    `seen` guards against a cycle -- same defensive pattern as this
    module's own _nearest_producing_ancestor/_parent_chain_context,
    though build_hierarchy_subtree's construction never produces one."""
    results: list[tuple[str, str]] = []
    seen: set[str] = set()

    def _walk(current_id: str) -> None:
        if current_id in seen:
            return
        seen.add(current_id)
        for child_id in children_by_parent.get(current_id, []):
            child = by_id[child_id]
            if child.type == WorkItemType.REQUIREMENT:
                results.append((child.title, child.description))
            _walk(child_id)

    _walk(node_id)
    return results


def _normalize_title(title: str) -> str:
    """Casefolded, punctuation-stripped, whitespace-collapsed form used only
    to decide whether two titles are "the same" -- never written back."""
    return " ".join(re.sub(r"[^\w\s]", " ", title.casefold()).split())


def _colliding_child_title(
    title: str, requirement_titles: list[str], child_titles: list[str]
) -> str | None:
    """The first descendant-requirement or direct-child title that `title`
    equals after normalisation, else None. An empty normalised title never
    collides (nothing meaningful to compare)."""
    normalized = _normalize_title(title)
    if not normalized:
        return None
    for candidate in (*requirement_titles, *child_titles):
        if _normalize_title(candidate) == normalized:
            return candidate
    return None


def resolve_parent_title(
    new_title: str,
    current_title: str,
    requirement_titles: list[str],
    child_titles: list[str],
) -> dict:
    """The model's proposed title for an Epic/Feature, checked against the titles under it.
    Returns {"title": new_title} when it is distinct, else {"collision": {...}} -- the pass
    then keeps the node's current (verbatim heading) title. One rule shared by the
    deterministic pass and the post-hoc `/enhance-items` retry, so a retried parent gets the
    same distinct-title guarantee as one written during the run."""
    collided_with = _colliding_child_title(new_title, requirement_titles, child_titles)
    if collided_with is None:
        return {"title": new_title}
    return {
        "collision": {
            "rejectedTitle": new_title,
            "fallbackTitle": current_title,
            "collidesWith": collided_with,
            "headingAlsoCollides": _colliding_child_title(
                current_title, requirement_titles, child_titles
            )
            is not None,
        }
    }


def parent_collision_warning(node_id: str, collision: dict) -> IntegrityWarning:
    """The PARENT_TITLE_COLLISION warning for a `resolve_parent_title` collision."""
    if collision["headingAlsoCollides"]:
        message = (
            f'The title "{collision["fallbackTitle"]}" is the same as the title of one of the requirements under '
            "it, even after keeping the original heading -- rename one of them."
        )
    else:
        message = (
            f'"{collision["rejectedTitle"]}" was proposed as the title of a parent item but matches the title of '
            f'one of the requirements under it -- kept the original heading "{collision["fallbackTitle"]}" instead.'
        )
    return IntegrityWarning.make(
        WarningKind.PARENT_TITLE_COLLISION,
        message,
        node_ids=[node_id],
        detail={"pass": "parent_summary", **collision},
        # The original heading was kept, so nothing is left for a reviewer unless it collides too.
        severity=None if collision["headingAlsoCollides"] else WarningSeverity.AUTO_FIXED,
    )


def keep_heading_statement(description: str, heading: str) -> str:
    """A summarized Epic/Feature description that still carries its heading's own statement. A heading that states a
    requirement but has sub-sections becomes a container (hierarchy_rules.type_headings_by_shape), and the parent
    summary is written only from the requirements UNDER it -- so without this, the heading's own requirement vanished
    from the tree with no warning. The verbatim heading leads the description; any other description is unchanged."""
    if not states_a_requirement(heading) or heading in description:
        return description
    return assemble_description(heading, description)


def parent_summary_updates(
    entry: dict,
    current_title: str,
    requirement_titles: list[str],
    requirement_descriptions: list[str],
    child_titles: list[str],
) -> dict:
    """One Epic/Feature's parent-summary answer as updates: `title` (only when it is
    distinct from the titles under it), `collision` (when it was not and the heading was
    kept), `description` and its `grounding_score` against the descendants' text. Empty when
    the entry carries nothing usable. Used by the retry route; the deterministic pass applies
    the same pieces itself because it also re-embeds folded tables into the description."""
    updates: dict = {}
    raw_title = entry.get("title")
    if isinstance(raw_title, str) and raw_title.strip():
        updates.update(
            resolve_parent_title(raw_title.strip(), current_title, requirement_titles, child_titles)
        )
    raw_description = entry.get("description")
    if isinstance(raw_description, str) and raw_description.strip():
        description = raw_description.strip()
        updates["description"] = keep_heading_statement(description, current_title)
        updates["grounding_score"] = _grounding_score(
            description, "\n\n".join(requirement_descriptions)
        )
    return updates


def _apply_parent_summary_pass(
    nodes: list[WorkItemNode],
    parent_node_ids: list[str],
    client: ParentSummaryClient,
    warnings: list[IntegrityWarning],
    token_budget: int = _PARENT_SUMMARY_TOKEN_BUDGET,
    progress_callback: ProgressCallback | None = None,
    tables_by_id: dict[str, Table] | None = None,
    # How many of this pass's independent chunks may be in flight at once
    # (see app.config.Settings.survey_chunk_concurrency). 1 (the default)
    # is the byte-identical previous behavior: one chunk at a time, on the
    # calling thread, with no ThreadPoolExecutor constructed at all.
    chunk_concurrency: int = 1,
    user_id: str | None = None,
) -> None:
    """Fail-open, same convention as `_apply_title_tag_pass`/
    `_apply_synthesis_pass`: any exception or missing/malformed response
    entry leaves that node's existing (verbatim heading) title/description
    exactly as constructed -- this is a pure enhancement, never a
    dependency of the deterministic path's own correctness.

    `parent_node_ids` (every Epic/Feature in the document, any order --
    see _collect_descendant_requirement_texts for why order doesn't
    matter here) gets `requirement_titles`/`requirement_descriptions`
    built from EVERY descendant Requirement leaf, however deeply nested,
    not just direct children -- correct for both real nesting shapes the
    spec allows: a Requirement with its own nested sub-Requirements
    (grandchildren an Epic would otherwise never see), and an Epic nested
    under another Epic (each gets its own full descendant rollup
    independently, so there is no dependency on a sibling/ancestor
    Epic/Feature having already been summarized).

    Chunked GREEDILY by running estimated token total against
    `token_budget` (default `_PARENT_SUMMARY_TOKEN_BUDGET`, a fixed
    conservative constant -- the caller may instead pass a real per-model
    derived budget, see llm_leveling._apply_det_parent_summary), not a
    fixed node-count slice -- a parent with a large subtree rollup can
    alone approach or exceed the budget; it still goes out whole, alone
    in its own chunk (never split, never truncated -- completeness over
    cost here), it just doesn't get to share a call with any other
    parent. Every parent is still sent exactly once; this only changes
    how many calls that takes, never what's covered.
    _PARENT_SUMMARY_CHUNK_SIZE (item count) still applies as a secondary
    ceiling, same "safety net regardless of token footprint" relationship
    _bound_branch_size has to coverage_budget_tokens's own budget-merge.

    Chunks may run concurrently, bounded by `chunk_concurrency` (see
    _apply_title_tag_pass's own identical treatment). No hoist was needed
    here: `payload_by_id` is already built for every parent up-front, above
    the chunk loop, so no chunk's input can ever depend on another chunk's
    output. Greedy token-budget chunking, the fail-open contract, and this
    pass's total absence of pre-dispatch narration are all unchanged."""
    if not parent_node_ids:
        return
    by_id = {n.local_id: n for n in nodes}
    children_by_parent: dict[str, list[str]] = {}
    for n in nodes:
        if n.parent_local_id is not None:
            children_by_parent.setdefault(n.parent_local_id, []).append(n.local_id)

    payload_by_id: dict[str, dict] = {}
    for node_id in parent_node_ids:
        requirement_texts = _collect_descendant_requirement_texts(
            node_id, children_by_parent, by_id
        )
        payload_by_id[node_id] = {
            "title": by_id[node_id].title,
            "requirement_titles": [title for title, _ in requirement_texts],
            "requirement_descriptions": [description for _, description in requirement_texts],
        }

    chunks: list[list[str]] = []
    current: list[str] = []
    current_tokens = 0
    for node_id in parent_node_ids:
        node_tokens = _estimate_parent_payload_tokens(payload_by_id[node_id])
        would_exceed_budget = current and current_tokens + node_tokens > token_budget
        would_exceed_count = len(current) >= _PARENT_SUMMARY_CHUNK_SIZE
        if current and (would_exceed_budget or would_exceed_count):
            chunks.append(current)
            current = []
            current_tokens = 0
        current.append(node_id)
        current_tokens += node_tokens
    if current:
        chunks.append(current)

    # PHASE 1 -- payloads. This pass fires NO pre-dispatch narration event
    # (it never did), so the chunk-constructing work is only the payload
    # projection; `chunks` itself was already built above.
    chunk_payloads = [
        {node_id: payload_by_id[node_id] for node_id in chunk_ids} for chunk_ids in chunks
    ]

    # PHASE 2 -- only the client call leaves the calling thread.
    outcomes = run_chunks_bounded(
        chunk_payloads,
        lambda nodes_by_id_payload: client.summarize_parent_nodes(
            nodes_by_id_payload, user_id=user_id
        ),
        chunk_concurrency,
    )

    # PHASE 3 -- merge in fixed CHUNK order on the calling thread: every
    # mutation, every warning, every narration event.
    for outcome in outcomes:
        chunk_ids = chunks[outcome.chunk_index]
        _count_done("summarize", len(chunk_ids))
        if outcome.error is not None:
            message = (
                f"Parent title/description enhancement call failed for {len(chunk_ids)} "
                f"deterministic Epic/Feature node(s) -- kept their verbatim heading title "
                f"and description: {outcome.error}"
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_CALL_FAILED,
                    message,
                    node_ids=chunk_ids,
                    detail={"pass": "parent_summary"},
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
            continue
        result, nothing_matched = _recover_keyed_result(
            outcome.value,
            chunk_ids,
            chunk_payloads[outcome.chunk_index],
            lambda payload: client.summarize_parent_nodes(payload, user_id=user_id),
            "parent_summary",
        )
        if nothing_matched:
            _chunk_failure_warning(
                warnings,
                progress_callback,
                f"Parent title/description enhancement returned no entries for any of the {len(chunk_ids)} requested node(s), even after a "
                "retry -- they kept their original text.",
                chunk_ids,
                "parent_summary",
                "no_matching_keys",
            )
            continue

        missing = [node_id for node_id in chunk_ids if node_id not in result]
        if missing:
            message = (
                f"Parent title/description enhancement response omitted {len(missing)} of "
                f"{len(chunk_ids)} requested node(s) -- those kept their verbatim heading "
                "title and description."
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_RESPONSE_INCOMPLETE,
                    message,
                    node_ids=missing,
                    detail={"pass": "parent_summary"},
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
        for node_id in chunk_ids:
            entry = result.get(node_id)
            if not entry:
                continue
            node = by_id[node_id]
            heading = node.source_title or node.title
            raw_title = entry.get("title")
            raw_description = entry.get("description")
            if isinstance(raw_title, str) and raw_title.strip():
                resolved = resolve_parent_title(
                    raw_title.strip(),
                    node.title,
                    payload_by_id[node_id]["requirement_titles"],
                    [by_id[child_id].title for child_id in children_by_parent.get(node_id, [])],
                )
                if "title" in resolved:
                    node.title = resolved["title"]
                    record_prompt(node, entry)
                else:
                    # Keep the verbatim heading title (still on the node -- this pass hasn't
                    # touched it) instead of the model's. A Feature with one Requirement child
                    # was being given exactly its child's title (the prompt only forbids a
                    # title/DESCRIPTION restatement), which reads as the same item twice in
                    # the diff tree and in ADO.
                    warnings.append(parent_collision_warning(node_id, resolved["collision"]))
            if isinstance(raw_description, str) and raw_description.strip():
                description = raw_description.strip()
                # Captured BEFORE the table-embed loop below -- scoring must
                # compare the model's own summary prose against descendant
                # text, not the summary plus a re-embedded table's raw HTML
                # (that table's cell vocabulary was folded into THIS node's
                # own span, never any descendant leaf's, so it cannot
                # legitimately overlap with payload_by_id's descendant
                # requirement_descriptions -- scoring against it after the
                # embed systematically deflates the score for every
                # table-bearing parent). Mirrors _apply_synthesis_pass's own
                # pre-embed scoring (that function scores the raw LLM text
                # before any later mutation too).
                summary_text = description
                description = keep_heading_statement(description, heading)
                # This pass replaces the whole description with a fresh
                # synthesized summary -- but any table already folded into
                # this node's span (see _detect_deterministic_subtrees'
                # heading-span-claiming loop, which runs BEFORE this pass)
                # embedded its real content into the OLD description via
                # assemble_description. Overwriting wholesale would silently
                # discard that content while node.table_ids (set by that
                # same earlier pass, untouched here) keeps pointing at it --
                # exactly the "chip with zero content" invariant violation
                # this codebase already fixed once for the LLM-authored path
                # (see _author_branch_content's own table_ids/html pairing).
                # Re-embed the same tables here so the invariant holds for
                # this path too. Figures need no equivalent re-embed: a
                # figure caption is never folded into description text in
                # the first place (see _detect_deterministic_subtrees'
                # identical figure-handling fix) -- node.figure_ids alone
                # drives the Figures UI section, independent of this text.
                for table_id in node.table_ids:
                    table = (tables_by_id or {}).get(table_id)
                    if table is None:
                        continue
                    table_html = _table_to_html(table)
                    if table_html:
                        description = assemble_description(description, table_html)
                node.description = description
                node.fidelity_hash = _hash_description(node.description)
                record_prompt(node, entry)
                # Recompute against the real descendant requirement text
                # (already collected into payload_by_id above), not a
                # self-comparison -- mirrors _apply_synthesis_pass's own
                # identical fix for the sibling LLM-authored-parent path
                # (see that function's docstring for the original
                # diagnosis: grounding_score is always 1.0 by construction
                # if never recomputed against independent source text).
                # Scored against summary_text (captured above, pre-table-
                # embed), NOT node.description -- see this block's own
                # summary_text comment for why post-embed scoring would be
                # wrong.
                node.grounding_score = _grounding_score(
                    summary_text, "\n\n".join(payload_by_id[node_id]["requirement_descriptions"])
                )


class SynthesisClient(Protocol):
    """Optional, narrow LLM capability for the per-root-subtree fragment
    gate (see id_hierarchy.HierarchyRow.needs_synthesis's own docstring):
    given each flagged leaf's own verbatim source text plus its parent
    chain's labels as context, return a synthesized, properly-formed
    requirement statement -- e.g. "Size: 3U 1\"" under a "Power Supply"
    parent chain becomes "The COTS power supply shall have a 3U, 1-inch
    form factor." Omitting this entirely (the default) is byte-identical
    to before this capability existed: a flagged leaf keeps its raw,
    verbatim source text exactly as constructed."""

    def synthesize_leaf_requirements(
        self,
        items_by_id: dict[str, dict],
        user_id: str | None = None,
    ) -> dict[str, dict]: ...


_SYNTHESIS_CHUNK_SIZE = 150


def _apply_synthesis_pass(
    nodes: list[WorkItemNode],
    leaf_node_ids: list[str],
    synthesis_client: SynthesisClient,
    warnings: list[IntegrityWarning],
    progress_callback: ProgressCallback | None = None,
    subtree_index: int | None = None,
    subtree_count: int | None = None,
    subtree_label_prefix: str | None = None,
    # How many of this pass's independent chunks may be in flight at once
    # (see app.config.Settings.survey_chunk_concurrency). 1 (the default)
    # is the byte-identical previous behavior: one chunk at a time, on the
    # calling thread, with no ThreadPoolExecutor constructed at all.
    chunk_concurrency: int = 1,
    user_id: str | None = None,
) -> None:
    """Fail-open, same convention as `_apply_title_tag_pass`: any exception
    or malformed/partial response leaves a flagged node's verbatim
    deterministic text exactly as constructed -- this is a pure quality
    enhancement, never a dependency of the deterministic path's own
    correctness.

    Each item sent to `synthesis_client` carries the node's own verbatim
    text plus a `context` string built from its CURRENT parent chain
    (root-to-immediate-parent titles, informational only -- not itself
    load-bearing for the tree's real structure, which stays exactly as
    already built regardless of what this pass does).

    `grounding_score` is recomputed against the ORIGINAL verbatim text
    (captured before this pass overwrites `description`), not a
    self-comparison -- fixes a real pre-existing gap where this field was
    always 1.0 by construction (`_grounding_score(description,
    description)`) and carried no information for these nodes.

    Chunks may run concurrently, bounded by `chunk_concurrency` (see
    _apply_title_tag_pass's own identical treatment). One behavior change
    came with it, deliberately: each item's `context` payload is now built
    ONCE above the chunk loop, so it always reflects ancestors' pre-pass
    titles. Previously it was built per chunk, inside the loop, and this
    pass mutates `node.title` -- so a flagged node nested under ANOTHER
    flagged node received its ancestor's freshly-synthesized title as
    context or its original one purely depending on which chunk the
    ancestor landed in. The hoisted form is chunk-independent and applies
    identically at chunk_concurrency=1."""
    if not leaf_node_ids:
        return
    by_id = {n.local_id: n for n in nodes}
    original_text_by_id = {node_id: by_id[node_id].description for node_id in leaf_node_ids}

    def _parent_chain_context(node: WorkItemNode) -> str:
        labels: list[str] = []
        current = node.parent_local_id
        seen: set[str] = set()
        while current and current not in seen:
            seen.add(current)
            ancestor = by_id.get(current)
            if ancestor is None:
                break
            labels.append(ancestor.title)
            current = ancestor.parent_local_id
        return " > ".join(reversed(labels))

    total_chunks = -(
        -len(leaf_node_ids) // _SYNTHESIS_CHUNK_SIZE
    )  # ceil division, no float rounding
    # Payloads built HERE, above the chunk loop -- not inside it as before.
    # `context` reads ancestors' node.title, which this pass itself mutates
    # below, so building per chunk inside the loop made a node's context
    # depend on which chunk its ancestor happened to land in. Hoisting makes
    # every context come from pre-pass titles, on a single code path (this
    # applies at chunk_concurrency=1 too -- no divergent serial/concurrent
    # behavior). Deliberate, strictly-more-deterministic change; pinned by
    # test_apply_synthesis_pass_context_is_built_from_pre_pass_titles_not_a_prior_chunks_output.
    payload_by_id = {
        node_id: {
            "text": original_text_by_id[node_id],
            "context": _parent_chain_context(by_id[node_id]),
        }
        for node_id in leaf_node_ids
    }

    # PHASE 1 -- chunk construction, on the calling thread, in document
    # order (see _apply_title_tag_pass's own identical structure).
    # Narration is NOT fired here: see _fire_chunk_kickoff below.
    chunk_payloads: list[dict[str, dict]] = []
    chunk_id_lists: list[list[str]] = []
    for start in range(0, len(leaf_node_ids), _SYNTHESIS_CHUNK_SIZE):
        chunk_ids = leaf_node_ids[start : start + _SYNTHESIS_CHUNK_SIZE]
        chunk_id_lists.append(chunk_ids)
        chunk_payloads.append({node_id: payload_by_id[node_id] for node_id in chunk_ids})

    def _fire_chunk_kickoff(index: int) -> None:
        """One chunk's pre-dispatch narration event, fired from the merge
        loop immediately BEFORE that chunk's outcome is pulled -- see
        _apply_title_tag_pass's own _fire_chunk_kickoff for why the
        interleave (not just the final order) matters, and why this stays
        on the calling thread rather than moving into a worker."""
        if progress_callback is None:
            return
        chunk_ids = chunk_id_lists[index]
        start = index * _SYNTHESIS_CHUNK_SIZE
        chunk_num = index + 1
        label_prefix = f"{subtree_label_prefix} -- " if subtree_label_prefix else ""
        progress_callback(
            LevelingProgress(
                phase="deterministic_subtree",
                branch_index=None,
                branch_count=0,
                # See _apply_title_tag_pass's identical comment above --
                # same fix, same reasoning.
                blocks_done=start,
                blocks_total=len(leaf_node_ids),
                kb_grounded=False,
                kb_citations=[],
                subtree_index=subtree_index,
                subtree_count=subtree_count,
                subtree_label=(
                    f"{label_prefix}synthesizing requirement text for {len(chunk_ids)} node(s) "
                    f"(chunk {chunk_num} of {total_chunks})"
                ),
                subtree_part=("draft", chunk_num, total_chunks, len(chunk_ids)),
            )
        )

    # PHASE 2 -- only the client call leaves the calling thread.
    outcomes = run_chunks_bounded(
        chunk_payloads,
        lambda items_by_id: synthesis_client.synthesize_leaf_requirements(
            items_by_id, user_id=user_id
        ),
        chunk_concurrency,
    )

    # PHASE 3 -- merge in fixed CHUNK order on the calling thread.
    for kickoff_index in range(len(chunk_id_lists)):
        _fire_chunk_kickoff(kickoff_index)
        outcome = next(outcomes)
        chunk_ids = chunk_id_lists[outcome.chunk_index]
        _count_done("draft", len(chunk_ids))
        if outcome.error is not None:
            message = (
                f"Requirement-text synthesis call failed for {len(chunk_ids)} flagged fragment "
                f"leaf node(s) -- kept their verbatim source text exactly as extracted: {outcome.error}"
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_CALL_FAILED,
                    message,
                    node_ids=chunk_ids,
                    detail={"pass": "synthesis"},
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
            continue
        result, nothing_matched = _recover_keyed_result(
            outcome.value,
            chunk_ids,
            chunk_payloads[outcome.chunk_index],
            lambda payload: synthesis_client.synthesize_leaf_requirements(payload, user_id=user_id),
            "synthesis",
        )
        if nothing_matched:
            _chunk_failure_warning(
                warnings,
                progress_callback,
                f"Requirement-text synthesis returned no entries for any of the {len(chunk_ids)} requested node(s), even after a "
                "retry -- they kept their original text.",
                chunk_ids,
                "synthesis",
                "no_matching_keys",
            )
            continue

        missing = [node_id for node_id in chunk_ids if node_id not in result]
        if missing:
            message = (
                f"Requirement-text synthesis response omitted {len(missing)} of {len(chunk_ids)} "
                "requested node(s) -- those kept their verbatim source text exactly as extracted."
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.ENHANCEMENT_RESPONSE_INCOMPLETE,
                    message,
                    node_ids=missing,
                    detail={"pass": "synthesis"},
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
        for node_id in chunk_ids:
            entry = result.get(node_id)
            if not entry:
                continue
            node = by_id[node_id]
            updates = synthesis_updates(entry, original_text_by_id[node_id], node.type)
            if updates:
                record_prompt(node, entry)
            if "description" in updates:
                node.description = updates["description"]
                node.fidelity_hash = updates["fidelity_hash"]
                node.grounding_score = updates["grounding_score"]
            if "title" in updates:
                node.title = updates["title"]
            if "tags" in updates:
                node.tags = updates["tags"]


def build_hierarchy_subtree(
    rows: list[HierarchyRow],
    node_id_prefix: str,
    title_tag_client: TitleTagClient | None = None,
    synthesis_client: SynthesisClient | None = None,
    progress_callback: ProgressCallback | None = None,
    subtree_index: int | None = None,
    subtree_count: int | None = None,
    subtree_label: str | None = None,
    # Prepended, root-most, to every node's own section_path in this
    # subtree -- used ONLY by the table-row convention's caller
    # (llm_leveling._detect_deterministic_subtrees), which seeds it with the
    # table's own identity (`table.caption or f"Table {table.id}"`), since a
    # table-row subtree's rows have no heading ancestor of their own to walk
    # via parent_index alone -- the table itself IS the top of that
    # hierarchy. None (the default) is correct for the heading conventions
    # (2/3): a heading's own row.parent_index chain already reaches all the
    # way to a true document root with nothing else to prepend.
    section_path_root: str | None = None,
    # False when the caller folds more text into these nodes afterwards and
    # strips (strip_repeated_titles) itself once done, so identity stays stable.
    strip_titles: bool = True,
    # Forwarded unchanged to _apply_synthesis_pass/_apply_title_tag_pass
    # below -- see app.config.Settings.survey_chunk_concurrency. 1 (the
    # default) is the byte-identical previous behavior.
    chunk_concurrency: int = 1,
    user_id: str | None = None,
    mode: WorkItemMode = WorkItemMode.SURVEY,
) -> tuple[list[WorkItemNode], list[IntegrityWarning]]:
    """Constructs real WorkItemNodes from an already-hierarchy-resolved
    `rows` list (see `id_hierarchy.HierarchyRow`'s own docstring -- every
    row's `node_type`/`parent_index` is already decided by its own
    adapter; this function does no hierarchy or typing logic of its own).

    A row with `node_type is None` FOLDS into the nearest node-producing
    ancestor's description (walking `parent_index` chains through any
    other fold rows in between) via `assemble_description`, recomputing
    BOTH hashes -- the exact pattern `build_baseline_tree` already uses
    for a depth-None block/table. A `warnings` entry fires when a fold row
    has no node-producing ancestor at all (its own root chain is entirely
    fold rows) -- content is never silently dropped.

    `local_id` = f"{prefix}{id_text with dots->underscores}" -- stable
    across re-runs, traceable back to the source row/heading, and
    structurally distinct from the LLM path's `br{N}_`/bare temp ids.

    Epic->Feature demotion: an EPIC-typed row with at least one direct
    `has_shall` REQUIREMENT-typed child node gets re-typed FEATURE here --
    a CMMI-validity invariant (never letting a Requirement sit directly
    under an Epic), applied in the CORE rather than per-adapter policy,
    since it keeps this deterministic path from ever needing
    `_repair_requirement_hierarchy`'s `ensure_bridge_feature` fallback,
    which fabricates a node in the same class the reverted Epic-synthesis
    mechanism was rejected for. Convention 3's own nesting ladder is
    already CMMI-valid by construction, so this is a no-op there -- stated
    rather than hidden."""
    warnings: list[IntegrityWarning] = []
    # First pass: construct every node-producing row's WorkItemNode, and
    # separately track, for every row (producing or not), which
    # node-producing row it should eventually attach to.
    node_index_by_row: dict[int, str] = {}  # row index -> local_id, producing rows only
    fold_target_by_row: dict[int, int | None] = {}  # row index -> nearest producing ancestor
    ancestor_labels_by_row: dict[int, list[str]] = {}  # row index -> root-first ancestor labels

    def _ancestor_labels(i: int) -> list[str]:
        """Root-first chain of row `i`'s own ANCESTOR labels (never
        including row `i`'s own label) -- becomes each producing row's
        node.source_ref.section_path (see SourceRef's own docstring for the
        `["3 Power", "3.2 Backplane"]`-shaped contract this must match).
        Walks the SAME `row.parent_index` chain `_nearest_producing_ancestor`
        walks above, but does NOT skip fold rows the way that function
        does: a fold row's own label is still real, human-authored section
        text (it just isn't node-worthy on its own), and belongs in a
        descendant's path exactly like a real heading would. Memoized the
        same way and for the same reason: a deeply-nested document would
        otherwise re-walk the same shared prefix chain once per descendant
        row, O(rows * depth) instead of O(rows)."""
        if i in ancestor_labels_by_row:
            return ancestor_labels_by_row[i]
        row = rows[i]
        if row.parent_index is None:
            result: list[str] = []
        else:
            result = _ancestor_labels(row.parent_index) + [rows[row.parent_index].label]
        ancestor_labels_by_row[i] = result
        return result

    def _nearest_producing_ancestor(i: int) -> int | None:
        if i in fold_target_by_row:
            return fold_target_by_row[i]
        row = rows[i]
        if row.node_type is not None:
            fold_target_by_row[i] = i
            return i
        result = (
            _nearest_producing_ancestor(row.parent_index) if row.parent_index is not None else None
        )
        fold_target_by_row[i] = result
        return result

    nodes: list[WorkItemNode] = []
    for i, row in enumerate(rows):
        if row.node_type is None:
            continue
        local_id = f"{node_id_prefix}{row.id_text.replace('.', '_')}"
        description = row.label
        title = extract_baseline_title(row.stated_title or description)
        if row.label_is_title:
            # A sheet's section: the label is its name only, and it has no text of its own (owner decision 3: never the title repeated).
            description = ""
        identity_hash = (
            _hash_identity_for_row(description, row.source_ref, row.id_text)
            if row.id_disambiguator_needed
            else _hash_identity(description, row.source_ref)
        )
        # `.model_copy(update=...)`, never an in-place mutation of
        # `row.source_ref` -- pydantic v2 doesn't copy a nested BaseModel on
        # plain assignment, so `source_ref=row.source_ref` followed by a
        # later `node.source_ref.section_path = ...` would corrupt the
        # SAME SourceRef object `row` itself still holds (and that every
        # OTHER row derived from the same source might also reference).
        section_path = ([section_path_root] if section_path_root else []) + _ancestor_labels(i)
        node_type_enum = WorkItemType(row.node_type)
        # Customer ID is a per-Requirement, document-derived attribute --
        # never a job-level value applied uniformly (see WorkItemNode.
        # customer_id's own docstring). Only Requirement nodes ever carry
        # one, and only when this row's own source convention has a REAL id
        # concept to begin with (id_text_is_authored -- conventions 1/2
        # only; see HierarchyRow's own docstring). Convention 3 has no id
        # concept at all (see rows_from_heading_structure's own docstring:
        # "no id text at all") -- scanning its leaf text for anything
        # code-shaped risks matching an unrelated industry-standard
        # citation or cited component part number just as readily as a
        # genuine customer-assigned code, so it must stay gated out
        # entirely (see docs/handoff-heading-tier-detector-and-customer-id-fixes.md
        # for the confirmed live false-positive rate). A customer-assigned
        # code anywhere in this row's own text wins first when the
        # convention DOES have one; falls back to the real document-
        # authored numeric identifier (never convention 3's fabricated
        # running counter -- id_text_is_authored gates that too);
        # otherwise None, flagged by main.py's /level exit enforcement
        # pass, never invented.
        customer_id = (
            (row.stated_customer_id or extract_customer_requirement_code(row.label) or row.id_text)
            if node_type_enum == WorkItemType.REQUIREMENT and row.id_text_is_authored
            else None
        )
        node = WorkItemNode(
            local_id=local_id,
            type=node_type_enum,
            parent_local_id=None,  # resolved in the second pass, once every row has a local_id
            title=title,
            source_title=title,
            description=description,
            customer_id=customer_id,
            source_ref=row.source_ref.model_copy(update={"section_path": section_path}),
            fidelity_hash=_hash_description(description),
            identity_hash=identity_hash,
            tags=[],
            mode=mode,
            grounding_score=_grounding_score(description, description),
            needs_synthesis=row.needs_synthesis,
            derived_marks=derived_marks(description.split("\n\n", 1)[0])
            if row.verbatim_statement and node_type_enum == WorkItemType.REQUIREMENT
            else [],
            # The file's own text, word for word (a sheet row): no model pass rewrites it, and the short-title pass names it.
            verbatim=row.verbatim_statement and node_type_enum == WorkItemType.REQUIREMENT,
        )
        nodes.append(node)
        node_index_by_row[i] = local_id

    # Second pass: resolve parent_local_id for every producing row by
    # walking to the nearest producing ANCESTOR (which may itself require
    # walking through one or more fold rows).
    by_local_id = {n.local_id: n for n in nodes}
    for i, row in enumerate(rows):
        if row.node_type is None or row.parent_index is None:
            continue
        ancestor_row_index = _nearest_producing_ancestor(row.parent_index)
        if ancestor_row_index is not None:
            node = by_local_id[node_index_by_row[i]]
            node.parent_local_id = node_index_by_row[ancestor_row_index]

    # Third pass: fold every non-producing row into its nearest producing
    # ancestor's description, recomputing both hashes -- or warn if none
    # exists anywhere in its own chain.
    for i, row in enumerate(rows):
        if row.node_type is not None:
            continue
        ancestor_row_index = _nearest_producing_ancestor(i)
        if ancestor_row_index is None:
            message = (
                f"Row '{row.id_text}' ('{row.label[:60]}') had no node-producing ancestor to fold "
                "into -- its content is not represented anywhere in the proposed tree."
            )
            warnings.append(
                IntegrityWarning.make(
                    WarningKind.DROPPED_ROW,
                    message,
                    detail={"rowIdText": row.id_text, "rowLabel": row.label[:60]},
                )
            )
            continue
        target = by_local_id[node_index_by_row[ancestor_row_index]]
        target.description = assemble_description(target.description, row.label)
        target.fidelity_hash = _hash_description(target.description)
        ancestor_row = rows[ancestor_row_index]
        target.identity_hash = (
            _hash_identity_for_row(target.description, target.source_ref, ancestor_row.id_text)
            if ancestor_row.id_disambiguator_needed
            else _hash_identity(target.description, target.source_ref)
        )

    # NOTE: an Epic-with-a-direct-Requirement-child invariant violation is
    # NOT fixed here. An earlier version of this function demoted any EPIC
    # node with a direct has_shall Requirement child straight to FEATURE --
    # confirmed live (real job, real screenshot) that this is WRONG when
    # the same node ALSO has an Epic/Feature-typed child from elsewhere in
    # its own subtree (a mixed-children case, e.g. a heading whose
    # sub-items include both a deep sub-domain AND a short direct
    # requirement): blindly demoting the parent to FEATURE then leaves
    # that Epic child parented under a Feature -- a WORSE CMMI violation
    # than the one being fixed. The caller (llm_leveling._detect_deterministic_subtrees)
    # runs the same `_repair_requirement_hierarchy` post-hoc repair already
    # proven correct for the LLM-analysis path over these nodes too --
    # it re-parents the specific offending Requirement to the nearest real
    # Feature ancestor (walking up, or the branch's first Feature, or a
    # synthesized bridge as an absolute last resort) instead of changing
    # any other node's own type, which is safe regardless of how many
    # other child types a node has.

    # child_type is deliberately NOT computed here -- it depends on the
    # FINAL parent/child structure, which isn't settled until the caller
    # runs `_repair_requirement_hierarchy` afterward (see the NOTE above:
    # that repair can re-parent a node, which changes both its old and new
    # parent's real children). Call `recompute_child_types(nodes)` after
    # that repair runs -- see this module's own function for why.

    requirement_leaf_ids = [
        node_index_by_row[i]
        for i, row in enumerate(rows)
        if row.node_type == "Requirement" and i in node_index_by_row
    ]
    # Synthesis runs BEFORE the title/tag pass, and title/tag skips every
    # already-synthesized node -- synthesize_leaf_requirements returns its
    # OWN title/tags alongside the corrected text (see SynthesisClient's
    # own docstring), so re-running the generic title/tag enhancement on
    # top would just redo the same work and risk overwriting a synthesized
    # title with a lower-quality one derived from the (now-improved, but
    # still generically re-processed) text.
    synthesized_ids: set[str] = set()
    if synthesis_client is not None:
        synthesis_leaf_ids = [
            node_index_by_row[i]
            for i, row in enumerate(rows)
            if row.needs_synthesis and i in node_index_by_row
        ]
        _apply_synthesis_pass(
            nodes,
            synthesis_leaf_ids,
            synthesis_client,
            warnings,
            progress_callback=progress_callback,
            subtree_index=subtree_index,
            subtree_count=subtree_count,
            subtree_label_prefix=subtree_label,
            chunk_concurrency=chunk_concurrency,
            user_id=user_id,
        )
        synthesized_ids = set(synthesis_leaf_ids)

    if title_tag_client is not None:
        leaf_node_ids = [
            node_id for node_id in requirement_leaf_ids if node_id not in synthesized_ids
        ]
        _apply_title_tag_pass(
            nodes,
            leaf_node_ids,
            title_tag_client,
            warnings,
            progress_callback=progress_callback,
            subtree_index=subtree_index,
            subtree_count=subtree_count,
            subtree_label_prefix=subtree_label,
            chunk_concurrency=chunk_concurrency,
            user_id=user_id,
        )

    # parent_summary_client (Epic/Feature title+description enhancement) is
    # deliberately NOT run here -- the caller's own _repair_requirement_hierarchy
    # (run AFTER this function returns, per its own call-site comment) can
    # still re-parent a node, which would leave a parent's summary based on
    # a child set that's about to change. See _detect_deterministic_subtrees,
    # which runs _apply_parent_summary_pass once, after every subtree's own
    # repair has already settled the FINAL parent/child structure.

    # Runs after the synthesis/title passes so they still see the full text. A
    # caller that folds more text in afterwards passes strip_titles=False and
    # calls strip_repeated_titles itself once it is done.
    if strip_titles:
        strip_repeated_titles(nodes)

    return nodes, warnings


def recompute_child_types(nodes: list[WorkItemNode]) -> None:
    """`child_type` (the type a NEW manual child entry under this node
    should default to) is deterministically known once the tree's real
    parent/child structure is FINAL -- call this after any post-hoc
    structural repair (e.g. `llm_leveling._repair_requirement_hierarchy`,
    which can re-parent a node onto a different Feature ancestor,
    changing both its old and new parent's real children) has already run
    on `nodes`, not before. Mutates `nodes` in place.

    For a REQUIREMENT-typed node, child_type is always REQUIREMENT
    (matching `autodetect.compute_child_type`'s own convention). For an
    EPIC/FEATURE-typed node, it's the single uniform type of its real
    children when they all agree, else the natural next tier down from
    the node's own (possibly repair-adjusted) type."""
    children_by_parent: dict[str, list[WorkItemNode]] = {}
    for node in nodes:
        if node.parent_local_id:
            children_by_parent.setdefault(node.parent_local_id, []).append(node)

    for node in nodes:
        if node.type == WorkItemType.REQUIREMENT:
            node.child_type = WorkItemType.REQUIREMENT
            continue
        children = children_by_parent.get(node.local_id, [])
        child_types = {c.type for c in children}
        if len(child_types) == 1:
            node.child_type = next(iter(child_types))
        else:
            node.child_type = (
                WorkItemType.FEATURE if node.type == WorkItemType.EPIC else WorkItemType.REQUIREMENT
            )
