from __future__ import annotations

import logging
import time
from typing import Protocol

from pydantic import BaseModel

from app.dedup.embedding_blend import embed_titles_and_texts
from app.dedup.vector_store import ChromaVectorStore
from app.leveling.quantities import compare as compare_quantities

logger = logging.getLogger(__name__)


class DuplicateJudgeClient(Protocol):
    """Optional, narrow LLM capability: verify a >=threshold embedding
    match before trusting it. Real gap closed here: a small, general-purpose
    sentence embedding (the original local default was `all-minilm`) has a real false-positive risk for two
    topically-adjacent but SCOPALLY DISTINCT short phrases (e.g. "UART and
    USB Ports" vs "USB Communication", both about "USB" but different
    requirement scope), which the existing numeric-literal veto
    (now the quantity comparison) does nothing to catch (neither phrase has a value).
    Entirely optional (default None, same opt-in-capability convention as
    every other client in this codebase) -- when omitted, the embedding's
    own is_duplicate verdict (after the numeric veto) is trusted as-is,
    matching pre-existing behavior exactly."""

    def judge_duplicate_pair(
        self,
        candidate_text: str,
        matched_text: str,
        user_id: str | None = None,
        context: dict | None = None,
    ) -> dict: ...



# The judge's verdicts that make a match a duplicate (skipped only once the reviewer approves): "equivalent" (judge v2), "redundant"
# (v1). "related", "contradictory" and "distinct" are kept as new items and reported.
SKIPPABLE_VERDICTS = frozenset({"equivalent", "redundant"})
UNKNOWN = "unknown"


def _normalised(text: str) -> str:
    return " ".join(text.split()).casefold()


# A statement shorter than this is not identity evidence on its own (a short phrase is contained in many texts).
_MIN_CONTENT_CHARS = 25


def _content_match(statement: str, matches) -> tuple[str, str] | None:  # noqa: ANN001
    """The first nearest stored item whose text is the statement, contains it, or is contained in it (normalised), with the relation."""
    own = _normalised(statement)
    if len(own) < _MIN_CONTENT_CHARS:
        return None
    for match in matches:
        stored = _normalised(match.document or "")
        if not stored:
            continue
        if stored == own:
            return match.item_id, "same"
        if own in stored:
            return match.item_id, "contained"
        if len(stored) >= _MIN_CONTENT_CHARS and stored in own:
            return match.item_id, "contains"
    return None


def _different_section_paths(parent_path: list[str] | None, match) -> bool:  # noqa: ANN001
    """Both section paths are known (the stored one as indexed, " > "-joined) and differ, compared without case or spacing."""
    stored = (match.metadata or {}).get("parent_path")
    if not parent_path or not stored:
        return False
    own = " > ".join(parent_path)
    return " ".join(own.split()).casefold() != " ".join(str(stored).split()).casefold()


def _judge_context(title: str, customer_id: str | None, parent_path: list[str] | None, match) -> dict:
    """What the judge reads beside the two statements. The existing item's metadata is what its index entry stored; an entry indexed
    before metadata was kept says "unknown", never a guess."""
    stored = match.metadata or {}
    return {
        "candidate": {
            "title": title or UNKNOWN,
            "customer_id": customer_id or UNKNOWN,
            "section_path": " > ".join(parent_path) if parent_path else UNKNOWN,
        },
        "existing": {
            "title": stored.get("title") or UNKNOWN,
            "customer_id": stored.get("customer_id") or UNKNOWN,
            "section_path": stored.get("parent_path") or UNKNOWN,
        },
    }


class DuplicateCheckResult(BaseModel):
    is_duplicate: bool
    matched_item_id: str | None = None
    similarity: float | None = None
    # Set only when judge_client actually ran (a >=threshold embedding
    # match, numeric veto not already triggered) -- lets a caller/reviewer
    # see WHY a match was kept or downgraded, not just the raw boolean.
    # None means the judge never ran (no client supplied, or the embedding
    # itself said not-duplicate) -- distinct from an empty/absent verdict.
    # "judge_failed" means it ran but raised: the match was never confirmed,
    # so is_duplicate is False (the item is not skipped); a caller/UI should
    # treat this differently from a real "redundant"/"contradictory"/
    # "distinct" verdict.
    judge_verdict: str | None = None
    # The matched item's own text: shown beside the proposed one on the running-job screen (job transparency, B9b) and kept by the
    # orchestrator's decision log (why was this item skipped?). It is the existing item's description, readable by anyone with access
    # to Azure DevOps, and the call is service to service. None when there was no match, or the match has no stored text.
    matched_text: str | None = None
    # How the two texts' stated values compare (app.leveling.quantities): "differ" (a contradiction: never skipped, reported as
    # contradictory without asking the judge), "agree", "incomparable" (no value of the same kind in both: the judge decides), or None
    # when there was nothing to compare (no match at or above the threshold, or the matched item's text was not stored).
    numeric_comparison: str | None = None
    # Both items carry a known Customer ID and they differ: never skipped automatically (not proof of a different meaning, so the match is
    # still reported for the reviewer).
    different_customer_ids: bool = False
    # Both items' section paths are known and differ. Not proof of a different meaning (the same obligation can apply to two parts), so
    # the match stays visible for the reviewer, but an "equivalent" verdict alone never proposes a skip across two known contexts. An
    # unknown path (an entry indexed before paths were stored, or an item with none) is never treated as different.
    different_section_paths: bool = False
    # Why a skippable verdict did not become a proposed skip: "different_customer_ids" or "different_section_paths" (the first that
    # applies), None otherwise. judge_verdict is the model's raw verdict; is_duplicate is the effective decision after these rules, and the
    # only thing that makes an item eligible for a proposed skip (which still needs the reviewer's approval).
    skip_withheld_reason: str | None = None
    # Canonical reading only (a statement was given): an item among the nearest stored ones whose stored text and this statement are the
    # same text, or one contains the other, after normalising whitespace and case. Exact text, never a similarity score: identity evidence
    # for a re-upload by another engine or model. "same", "contained" (this statement is part of that item's text: that item merged it
    # with others) or "contains" (that item's text is part of this statement: it was split). None when no stored text matches.
    content_match_item_id: str | None = None
    content_relation: str | None = None


def check_for_duplicates(
    text: str,
    title: str,
    item_id: str,
    area_path: str,
    embed_client,
    vector_store: ChromaVectorStore,
    threshold: float = 0.90,
    judge_client: DuplicateJudgeClient | None = None,
    user_id: str | None = None,
    # Out-parameter, filled with embed_ms / query_ms / judge_ms (milliseconds; judge_ms only when the judge ran): lets the caller say
    # where the time of a slow check went. Observation only.
    timings: dict[str, int] | None = None,
    # What the proposed item is compared against: items of the same kind (Epic / Feature / Requirement; None = any kind), in the
    # area path and the ones under it ("area_path") or anywhere in the project ("project").
    type_category: str | None = None,
    scope: str = "area_path",
    # How many of the closest stored items to look at, and how many of those (all at or above the threshold) may cost a judge call.
    top_k: int = 5,
    max_judged: int = 3,
    # The canonical reading (app.structure), when the item has one: its verbatim statement (trace references are kept apart, so they
    # never reach a comparison), its printed Customer ID and the titles of its enclosing sections. Absent: the legacy text as before.
    statement: str | None = None,
    customer_id: str | None = None,
    parent_path: list[str] | None = None,
) -> DuplicateCheckResult:
    """Embeds `title`+`text` (blended, see below) and checks the blend
    against the Area-Path-scoped vector store for a near-duplicate.
    Threshold is inclusive (similarity >= threshold means duplicate).
    Historically fixed at 0.90 (confirmed product requirement at the time);
    now live-editable via the orchestrator's Settings window (NEW-07) --
    `/dedup/check` passes an explicit `threshold` when the caller has one,
    otherwise this default governs, so 0.90 remains the behavior for any
    caller that never opts in. Does NOT upsert `item_id`/its embedding into
    the store — this function only answers the question, a caller decides
    separately whether to add a confirmed-non-duplicate item.

    Title/description blend (confirmed real gap, fixed here): embedding
    `text` (description) alone cannot separate "same requirement, reworded"
    from "different requirement, same topic" for this corpus -- measured
    live, a genuine duplicate scored 0.755 against its nearest false
    neighbor's 0.747, a 0.008 margin, indistinguishable at any threshold.
    Blending the title's embedding 50/50 with the description's embedding
    (`blend_embeddings`, weight_a=0.5) was the lowest title weight that got
    every measured true-duplicate pair to clear the fixed 0.90 threshold,
    with real margin (measured min 0.9416) -- distinct requirements have
    distinct titles, which pushes their embeddings apart rather than
    inflating false positives. `text` alone (unblended) is still what gets
    compared for the numeric-literal guard below and stored as `document`
    -- only the embedding VECTOR computation changes.

    Quantity comparison (C5, replacing the X7 numeric-token veto): the
    values the two texts state are compared with app.leveling.quantities
    (units converted where exact; bare identifiers are not values). Values
    of the same kind that differ ("at least 87%" vs "at least 93%") are a
    contradiction: never a skip, reported as `contradictory`, no judge
    call. Values that cannot be compared (one side states none, or of a
    different kind) are left to the judge. Only runs when the matched
    item's text was stored; an older entry with no stored text fails open,
    as every other dedup safety mechanism here does.

    LLM verification (judge_client, optional): only invoked when the
    embedding+numeric-veto pipeline above ALREADY says `is_duplicate` --
    bounds the added LLM cost to the (small) subset of genuinely close
    matches, not every dedup check. A 'distinct' verdict downgrades
    is_duplicate to False (genuinely different requirements that only
    happened to embed as similar -- the "USB Ports" vs "USB Communication"
    failure mode); Only 'redundant' counts as a
    duplicate HERE. 'contradictory' means similar wording with DIFFERENT
    content, so skipping it would silently drop a requirement that disagrees
    with an existing one; it is kept, with the verdict and the matched item
    reported so a reviewer can compare the two (the within-job conflict
    judge, conflict_detection.py, is a separate concern).
    A match whose own text was never stored (an item indexed before texts were kept) cannot be judged either: with a judge configured it
    is not skipped and judge_verdict is "unverified"; with no judge configured it stands, as before.
    A judge exception means the match was never confirmed, and a skip on an
    unconfirmed match is the unsafe direction: confirm() skips 'create' for
    a dedup_skip match, so a real requirement would silently never reach
    ADO. The requirement is therefore NOT skipped (is_duplicate=False): a
    duplicate that gets created is visible and fixable, one that is never
    created is not. judge_verdict is "judge_failed" (distinct from None,
    which means the judge never ran at all) and the failure is logged, and
    the similarity and matched item are still reported."""
    started = time.monotonic()
    # An item with no text (an Epic or Feature the file gives none) is embedded by its title: an empty text is refused by /llm/embed.
    # The canonical statement when there is one: trace references are kept apart from it, so they never reach the similarity either.
    compared_text = statement or text
    [embedding] = embed_titles_and_texts(lambda texts: embed_client.embed(texts, user_id=user_id), [(title, compared_text)])
    embedded = time.monotonic()
    matches = vector_store.query_nearest_many(embedding, area_path, scope=scope, type_category=type_category, top_k=top_k)
    if timings is not None:
        timings["embed_ms"] = round((embedded - started) * 1000)
        timings["query_ms"] = round((time.monotonic() - embedded) * 1000)
    if not matches:
        return DuplicateCheckResult(is_duplicate=False)

    # Only matches at or above the threshold are candidates. Their stated values are compared with the existing quantity comparison
    # (app.leveling.quantities, units converted where exact): values of the same kind that differ are a contradiction, never a skip;
    # values that cannot be compared (no quantity of the same kind in both, or bare identifiers) leave the decision to the judge. An
    # older entry with no stored text cannot be compared and stays a candidate (fails open, as before).
    candidates = [m for m in matches if m.similarity >= threshold]
    content = _content_match(statement, matches) if statement else None
    numeric = {m.item_id: compare_quantities(compared_text, m.document).status for m in candidates if m.document is not None}

    def result_for(match, duplicate: bool, verdict: str | None) -> DuplicateCheckResult:
        known = customer_id and (match.metadata or {}).get("customer_id")
        different_ids = bool(known and known != customer_id)
        different_paths = _different_section_paths(parent_path, match)
        withheld = "different_customer_ids" if different_ids else "different_section_paths" if different_paths else None
        return DuplicateCheckResult(
            # Two different known Customer IDs, or two different known section paths: never suppressed automatically, whatever the
            # similarity or the judge said. The match is still reported (skip_withheld_reason) for the reviewer.
            is_duplicate=duplicate and withheld is None,
            different_section_paths=different_paths,
            skip_withheld_reason=withheld if duplicate else None,
            judge_verdict=verdict,
            matched_item_id=match.item_id,
            similarity=match.similarity,
            matched_text=match.document,
            numeric_comparison=numeric.get(match.item_id),
            different_customer_ids=different_ids,
            content_match_item_id=content[0] if content else None,
            content_relation=content[1] if content else None,
        )

    if not candidates:
        if content:
            # Not similar enough to be a duplicate candidate, but its text is there: report the item the text belongs to.
            holder = next(m for m in matches if m.item_id == content[0])
            return result_for(holder, False, None)
        return result_for(matches[0], False, None)

    first_considered = candidates[0]
    first_verdict: str | None = None
    judged = 0
    for candidate in candidates:
        if numeric.get(candidate.item_id) == "differ":
            # Values of the same kind that differ: a contradiction, settled by code. Never a skip; reported for the reviewer.
            if candidate is first_considered:
                first_verdict = "contradictory"
            continue
        if judge_client is None:
            return result_for(candidate, True, None)  # no judge is configured: the similarity stands
        if candidate.document is None:
            # A judge is configured but this item's text was never stored, so the match cannot be confirmed, and skipping on an
            # unconfirmed match is the unsafe direction (see the judge-failure case below).
            return result_for(candidate, False, "unverified")
        if judged >= max_judged:
            break
        judged += 1
        judge_started = time.monotonic()
        try:
            verdict = judge_client.judge_duplicate_pair(
                compared_text,
                candidate.document,
                user_id=user_id,
                context=_judge_context(title, customer_id, parent_path, candidate),
            ).get("verdict")
        except Exception as exc:  # noqa: BLE001 - see this function's own docstring
            logger.warning(
                "Dedup judge call failed, so the embedding match was never confirmed and the item is not skipped: %s",
                exc,
            )
            return result_for(candidate, False, "judge_failed")
        finally:
            if timings is not None:
                timings["judge_ms"] = timings.get("judge_ms", 0) + round((time.monotonic() - judge_started) * 1000)
        if candidate is first_considered:
            first_verdict = verdict
        if verdict in SKIPPABLE_VERDICTS:
            return result_for(candidate, True, verdict)
    return result_for(first_considered, False, first_verdict)
