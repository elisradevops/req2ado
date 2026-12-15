"""Drafts a short business impact for each SURVEY requirement, for the Azure DevOps field the job resolved for it (owner decision 2026-12-15:
Justification in prod, Impact Assessment where a project has that instead; the orchestrator's target profile decides, and passes `framing`).

Who is asked is decided by code: every Requirement of at least three words, except a lead-in whose children are requirements of their own
(the same rule as app.leveling.acceptance_criteria, without its "states no checkable value" condition). The model sees the requirement, its
children and tables, the titles above it, and the job's background, which is context only.

Nothing invented is kept. Code drops an answer when:
- its `basis` (the input's own words the impact rests on) is not found in the requirement's own input;
- the impact states a number, unit, standard or section reference the input does not;
- the impact only restates the requirement.
An empty impact (the input gives no reason) is a valid answer. A dropped or empty answer leaves the item without a draft and is only logged;
a failed call warns.

The draft is appended to the description as a `data-r2a="impact"` section AFTER scoring, like the acceptance criteria, so the scored text and
the hashes are untouched and description_for_model never reads it. The orchestrator lifts it off the description (description-html.ts) and
writes it to the resolved field only when the reviewer accepts it."""

from __future__ import annotations

import html
import logging
import re
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Protocol

from app.config import settings
from app.job_cancel import JobCancelled
from app.leveling.acceptance_criteria import (
    _LEAD_IN,
    _MARKER,
    _MAX_ANCESTORS,
    _MAX_BACKGROUND_CHARS,
    _MAX_CHILD_CHARS,
    _MAX_CHILDREN,
    _MAX_TABLE_CHARS,
    _MAX_TABLES,
    _MIN_WORDS,
    CHUNK_SIZE,
    _ask_all,
    _children_of,
    _clip,
    _Outcome,
    _restates,
)
from app.leveling.criteria_grounding import given_values, ungrounded
from app.leveling.description_text import description_for_model
from app.leveling.grounding import grounding_score, significant_words
from app.leveling.live_context import current_stage_counter
from app.leveling.llm_call_gate import LeaseGate, use_gate
from app.request_identity import user_scope
from app.workitem.model import (
    IntegrityWarning,
    WarningKind,
    WorkItemNode,
    WorkItemType,
    record_prompt,
)

if TYPE_CHECKING:
    from app.leveling.llm_lease_limiter import LeaseLimiter

logger = logging.getLogger(__name__)

# The definition of each Azure DevOps field the draft may go to, from Microsoft's CMMI field references. Written by code and given to the
# model as the prompt's __FRAMING__ marker; the orchestrator sends the key.
FRAMINGS: dict[str, str] = {
    "justification": "Justification -- why this requirement is needed and what value it brings to the product and the customer.",
    "impact_assessment": "Impact Assessment -- the effect on the customer of not implementing this requirement.",
}
SECTION = "impact"
# Most of the basis's own words must be in the requirement's input: a basis the model wrote itself grounds nothing.
_BASIS_OVERLAP = 0.8
_STAGE = "impact"


class BusinessImpactClient(Protocol):
    def draft_business_impact(
        self,
        items_by_id: dict[str, dict],
        framing: str,
        user_id: str | None = None,
        background: str | None = None,
    ) -> dict[str, dict]: ...


def _is_eligible(node: WorkItemNode, plain: str, kids: list[WorkItemNode]) -> bool:
    text = plain.strip() or node.title or ""
    if node.type != WorkItemType.REQUIREMENT or len(re.findall(r"\w+", text)) < _MIN_WORDS:
        return False
    return not (
        kids
        and _LEAD_IN.search(text)
        and all(k.type == WorkItemType.REQUIREMENT and (k.title or k.description) for k in kids)
    )


def eligible_pairs(nodes: list[WorkItemNode]) -> list[tuple[WorkItemNode, str]]:
    """The eligible nodes not yet drafted, with their plain text (computed once)."""
    children = _children_of(nodes)
    pairs = []
    for n in nodes:
        if f'{_MARKER}="{SECTION}"' in n.description:
            continue
        plain = description_for_model(n.description)
        if _is_eligible(n, plain, children.get(n.local_id, [])):
            pairs.append((n, plain))
    return pairs


def _context(
    node: WorkItemNode,
    plain: str,
    by_id: dict[str, WorkItemNode],
    children: dict[str, list[WorkItemNode]],
    table_text: Callable[[str], str | None],
) -> dict:
    ancestors: list[str] = []
    parent = by_id.get(node.parent_local_id) if node.parent_local_id else None
    while parent is not None and len(ancestors) < _MAX_ANCESTORS:
        ancestors.insert(0, parent.title)
        parent = by_id.get(parent.parent_local_id) if parent.parent_local_id else None
    tables = [
        _clip(text, _MAX_TABLE_CHARS)
        for text in (table_text(t) for t in node.table_ids[:_MAX_TABLES])
        if text
    ]
    return {
        "text": plain,
        "ancestors": ancestors,
        "children": [
            _clip(c.title or c.description, _MAX_CHILD_CHARS)
            for c in children.get(node.local_id, [])[:_MAX_CHILDREN]
        ],
        "tables": tables,
    }


def _own_input(item: dict) -> str:
    """Everything that may ground an answer: the requirement's own text, children and tables (never the ancestors or the background)."""
    return "\n".join([item["text"], *item["children"], *item["tables"]])


def kept_impact(answer: object, item: dict) -> str | None:
    """The impact to keep from `answer` for `item`, or None when it is empty or fails a check (see the module docstring)."""
    if not isinstance(answer, dict):
        return None
    impact = answer.get("impact")
    basis = answer.get("basis")
    if not isinstance(impact, str) or not impact.strip() or not isinstance(basis, str) or not basis.strip():
        return None
    impact = " ".join(impact.split())
    own = _own_input(item)
    if not significant_words(basis) or grounding_score(basis, own) < _BASIS_OVERLAP:
        return None
    if ungrounded(impact, given_values([own])):
        return None
    if _restates(impact, item["text"]):
        return None
    return impact


def section_html(impact: str) -> str:
    """The flat section the orchestrator lifts off the description (description-html.ts pins the same shape)."""
    return f'<div {_MARKER}="{SECTION}"><p>{html.escape(impact)}</p></div>'


def skip_impact_stage() -> None:
    counter = current_stage_counter()
    if counter is not None:
        counter.set_total(_STAGE, 0)


def draft_business_impact(
    nodes: list[WorkItemNode],
    framing_key: str | None,
    client: BusinessImpactClient | None,
    warnings: list[IntegrityWarning],
    table_text: Callable[[str], str | None],
    user_id: str | None = None,
    background: str | None = None,
    limiter: LeaseLimiter | None = None,
    model: str | None = None,
) -> None:
    """Appends a kept draft to each eligible requirement. Does nothing (the stage is planned at zero) when the step is switched off, no client
    is given, or the job names no field (`framing_key` None or unknown): with nowhere to write it, nothing is drafted."""
    framing = FRAMINGS.get(framing_key or "")
    pending = eligible_pairs(nodes) if framing and client is not None and settings.survey_business_impact_enabled else []
    if not pending:
        skip_impact_stage()
        return
    by_id = {n.local_id: n for n in nodes}
    children = _children_of(nodes)
    background = _clip(background, _MAX_BACKGROUND_CHARS) if background else None
    tables_seen: dict[str, str | None] = {}

    def cached_table_text(table_id: str) -> str | None:
        if table_id not in tables_seen:
            tables_seen[table_id] = table_text(table_id)
        return tables_seen[table_id]

    chunks = [pending[start : start + CHUNK_SIZE] for start in range(0, len(pending), CHUNK_SIZE)]
    shared_limiter = limiter if user_id else None
    scope = user_scope(user_id) if user_id else ""
    gate = LeaseGate(
        shared_limiter,
        model,
        scope,
        time.monotonic() + settings.survey_business_impact_stage_budget_seconds,
        settings.survey_criteria_lease_max_wait_seconds,
    )
    ceiling = max(1, settings.survey_study_user_slots - 1) if shared_limiter is not None else 2
    workers = max(1, min(settings.survey_criteria_concurrency, ceiling, len(chunks)))
    counter = current_stage_counter()
    if counter is not None:
        counter.set_total(_STAGE, len(pending))

    def ask_with(chosen: LeaseGate) -> Callable[[dict[str, dict]], dict[str, dict]]:
        def ask(items: dict[str, dict]) -> dict[str, dict]:
            extra = {"background": background} if background else {}
            with use_gate(chosen):
                answers = client.draft_business_impact(items, framing, user_id=user_id, **extra)
            if counter is not None:
                counter.advance(_STAGE, len(items))
            return answers

        return ask

    outcomes: list[_Outcome] = [_Outcome("failed")] * len(chunks)
    chunk_items: dict[int, dict[str, dict]] = {}
    for index, pairs in enumerate(chunks):
        try:
            chunk_items[index] = {
                n.local_id: _context(n, plain, by_id, children, cached_table_text) for n, plain in pairs
            }
        except JobCancelled:
            raise
        except Exception as error:  # noqa: BLE001 -- a draft is an extra: a chunk that cannot be built is reported, never fatal
            outcomes[index] = _Outcome("failed", error)
    asked = list(chunk_items)
    for index, outcome in zip(asked, _ask_all([chunk_items[i] for i in asked], ask_with(gate), workers) if asked else []):
        outcomes[index] = outcome
    failed_chunks = [i for i in asked if outcomes[i].kind == "failed"]
    if failed_chunks:  # one more try, waiting for a slot for a short while only
        retry_gate = LeaseGate(
            shared_limiter,
            model,
            scope,
            min(gate.deadline, time.monotonic() + 300.0),
            settings.survey_criteria_lease_max_wait_seconds,
        )
        for index, outcome in zip(
            failed_chunks, _ask_all([chunk_items[i] for i in failed_chunks], ask_with(retry_gate), workers)
        ):
            outcomes[index] = outcome
    if counter is not None:
        counter.complete(_STAGE)

    not_drafted: list[str] = []
    kept = dropped = 0
    for index, (pairs, (kind, value)) in enumerate(zip(chunks, outcomes)):
        chunk = [n for n, _ in pairs]
        if kind != "ok":
            not_drafted.extend(n.local_id for n in chunk)
            if kind == "failed":
                logger.warning("Business-impact draft failed for %d item(s): %s", len(chunk), type(value).__name__)
            continue
        answers = value if isinstance(value, dict) else {}
        for node in chunk:
            answer = answers.get(node.local_id)
            impact = kept_impact(answer, chunk_items[index][node.local_id])
            if impact is None:
                if isinstance(answer, dict) and str(answer.get("impact") or "").strip():
                    dropped += 1
                continue
            node.description = f"{node.description}\n{section_html(impact)}" if node.description else section_html(impact)
            record_prompt(node, answer)
            kept += 1
    if not_drafted:
        warnings.append(
            IntegrityWarning.make(
                WarningKind.ENHANCEMENT_CALL_FAILED,
                f"A business impact could not be drafted for {len(not_drafted)} item(s); they were left without one.",
                node_ids=not_drafted,
                detail={"pass": "business_impact"},
            )
        )
    logger.info(
        "Business impact: eligible=%d chunks=%d workers=%d kept=%d dropped_ungrounded=%d not_drafted=%d",
        len(pending),
        len(chunks),
        workers,
        kept,
        dropped,
        len(not_drafted),
    )
