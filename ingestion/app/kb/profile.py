"""The KB profile: what a user's whole knowledge base says about how work items are defined, written and judged.

Before this, the KB reached a job as the top few chunks of whichever documents ranked first, the scoring categories came
from the single best-matching document (a prod KB of three documents scored by one), and each document's checklist was
read from the first 12,000 characters only. The profile is built from EVERY document:

  map     per document: a relevance verdict (is it about creating requirements and the Epic/Feature/Requirement hierarchy at
          all?), then the document is read in overlapping windows and its categories with pass conditions, work-item type
          definitions, mandatory writing rules and glossary terms are extracted;
  reduce  one deterministic merge: duplicates collapse (case, spacing and punctuation variants), every entry keeps the files
          that support it, two documents that define the same thing differently are kept as a visible conflict (never
          silently resolved), and the result is capped with a stable ranking;
  store   one profile per user, rebuilt only when a document's text, the set of documents or the building model changes.

The profile accounts for every document (`docs`): contributed, judged not relevant (with the model's reason), nothing
extractable, or failed. Nothing is dropped without a record. The merge is a pure function of the per-document results and
does not depend on the order documents arrive in."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from datetime import UTC, datetime
from typing import Literal, Protocol

from pydantic import BaseModel, Field

from app.config import settings
from app.kb.condition_model import Condition, UngradedStatement
from app.kb.conditions import (
    STATEMENT_RUNS,
    find_statements,
    learn_conditions,
    statements_cache_file,
    ungraded,
)
from app.language_policy import OBLIGATION_FORMS_MAX
from app.leveling.bounded_chunks import run_chunks_bounded
from app.leveling.checks.grading import CategoryCheckSet
from app.leveling.checks.model import (
    CheckSpec,
    checks_for_conditions,
    effective_checks,
    normalise_checks,
    valid_weight,
)
from app.leveling.score_levels import STANDARD_REQUIREMENTS
from app.prompts import load_prompt
from app.request_identity import redact_identity

logger = logging.getLogger(__name__)

SCHEMA_VERSION = "kb-profile-7"
WINDOW_CHARS = 10_000
WINDOW_OVERLAP = 500
RELEVANCE_EXCERPT_CHARS = 1_500
# The relevance excerpt is the document's start plus this many evenly spaced parts of the rest (owner finding 2026-12-15: a Hebrew deck about
# requirement classification was judged on its title and agenda slides alone, and dropped).
RELEVANCE_SAMPLES = 4
_SAMPLE_GAP = "\n[…]\n"
MAX_CATEGORIES = 40
# The model decides which categories exist (it merges the ones that judge the same quality); this is only a safety ceiling for a
# list that would make scoring answers too large. Scoring batches already shrink as the list grows (scoring_chunk_node_limit).
MAX_SCORING_CATEGORIES = 16
# The merge is asked this many times and only what most runs agree on is kept: Claude and GPT-5.x are forced to temperature 1 by the
# proxy, so one answer is a sample, while the agreement of three is stable.
CONSOLIDATION_RUNS = 3
# Each window of a document is read this many times (the extraction is a temperature-1 sample). Every wording is a candidate; a quality
# is kept only when most of the runs produced it in the same document, and the wording most runs gave names it.
EXTRACTION_RUNS = 3
MAX_RULES = 60
MAX_GLOSSARY = 80
# Per category: the good and bad examples the documents give, verbatim (they make a check question concrete).
MAX_EXAMPLES = 3
MAX_EXAMPLE_CHARS = 300

ItemType = Literal["epic", "feature", "requirement"]
DocStatus = Literal["contributed", "not_relevant", "extracted_nothing", "failed"]


class Variant(BaseModel):
    text: str
    sources: list[str]


class Category(BaseModel):
    name: str
    pass_condition: str | None = None
    sources: list[str]
    # The document categories this entry stands for, as the documents wrote them (it is one of them). Lets a rebuild keep
    # the groups it made; absent (empty) on profiles stored before it existed.
    merged_from: list[str] = Field(default_factory=list)
    # Per source document, the extraction runs (0-based) that produced this category (pooled over the wordings merged into it). Used to keep
    # only what most runs agree on; empty on profiles stored before it existed (then nothing is dropped for lack of support).
    seen_in: dict[str, list[int]] = Field(default_factory=dict)
    # How to improve an item that misses this category (the built-in rubric states it; a knowledge-base category usually does not).
    guidance: str | None = None
    # What the documents show as a requirement that meets (good) or misses (bad) this category, verbatim; at most MAX_EXAMPLES each.
    good_examples: list[str] = Field(default_factory=list)
    bad_examples: list[str] = Field(default_factory=list)
    # Its weight in the total, only when a document states one (never invented); None = not stated.
    weight: float | None = None
    # The fixed checks it is judged by (app.leveling.checks.model), drafted once per build; empty = judged by its pass condition.
    checks: list[CheckSpec] = Field(default_factory=list)
    # What the knowledge base states this category requires, learned from every document by content (app.kb.conditions); empty = none
    # found (or a profile stored before it existed): judged by its pass condition.
    conditions: list[Condition] = Field(default_factory=list)
    # What the conditions were learned from (app.kb.conditions.condition_basis): a rebuild with the same basis reuses them.
    condition_basis: str | None = None
    # The KB sentences about this category that the model placed under none of its conditions, with its reason: listed as not graded
    # on the KB page (never made a condition by themselves), and reused with the conditions.
    unplaced: list[UngradedStatement] = Field(default_factory=list)
    # How the conditions were learned (app.kb.conditions.condition_method): a rebuild by the same method carries every sentence's place
    # over and converges only new sentences; None on profiles stored before it existed (then the category converges again).
    condition_method: str | None = None


class TypeDefinition(BaseModel):
    item_type: ItemType
    text: str
    sources: list[str]


class Rule(BaseModel):
    text: str
    sources: list[str]


class StandardRequirement(BaseModel):
    # app.leveling.score_levels.STANDARD_REQUIREMENTS: "active_voice" or "rationale".
    name: str
    # The words of the organization's rule or criterion that require it, verbatim.
    quote: str


class GlossaryTerm(BaseModel):
    term: str
    definition: str
    sources: list[str]


class Conflict(BaseModel):
    # `contradiction`: two conditions of one category that the knowledge base states differently (an admin decides).
    kind: Literal["category", "type_definition", "contradiction"]
    key: str
    variants: list[Variant]


class DocumentStatus(BaseModel):
    file: str
    status: DocStatus
    reason: str | None = None
    categories: int = 0
    rules: int = 0
    type_definitions: int = 0
    glossary: int = 0
    # A user chose to use it although it was judged not relevant ("Use it anyway"): it was read without the relevance judgment.
    used_anyway: bool = False


class KbProfile(BaseModel):
    version: str
    built_with: str
    # `kb`: derived from the user's knowledge-base documents; `default`: the built-in rubric (app.kb.default_rubric).
    source: Literal["kb", "default"] = "kb"
    docs: list[DocumentStatus] = Field(default_factory=list)
    categories: list[Category] = Field(default_factory=list)
    type_definitions: list[TypeDefinition] = Field(default_factory=list)
    rules: list[Rule] = Field(default_factory=list)
    glossary: list[GlossaryTerm] = Field(default_factory=list)
    # How the organization's standard says a requirement states an obligation (its modal word, or its rule for phrasing one), verbatim from
    # the knowledge base. The output-language policy (app.language_policy) reads it; nothing in the code knows any obligation word itself.
    obligation_forms: list[Rule] = Field(default_factory=list)
    # What the standard requires beyond the built-in scoring categories (find_standard_requires): only these are judged and raise an
    # issue. Empty on a profile stored before it existed; such a profile is stale anyway (build_version), so the next job rebuilds it.
    standard_requires: list[StandardRequirement] = Field(default_factory=list)
    conflicts: list[Conflict] = Field(default_factory=list)
    # What the knowledge base states as normative but about no graded category, with the reason (app.kb.conditions): shown, never dropped.
    ungraded: list[UngradedStatement] = Field(default_factory=list)
    truncated: bool = False
    # When it was built (UTC, ISO). Informational only: never part of `version`, absent on profiles stored before it existed.
    built_at: str | None = None
    # True when the build could not be done properly (a document failed in whole or part, a relevance judgement failed, the merge pass got
    # no answer). Never persisted: such a profile is used for the job at hand but not stored as current, so the next job rebuilds.
    degraded: bool = Field(default=False, exclude=True)

    @property
    def docs_in_kb(self) -> int:
        return len(self.docs)

    @property
    def docs_contributing(self) -> int:
        return sum(1 for d in self.docs if d.status == "contributed")


class KbProfileClient(Protocol):
    def judge_kb_document_relevance(
        self, name: str, excerpt: str, user_id: str | None = None
    ) -> dict: ...

    def extract_kb_document_profile(
        self, name: str, window_text: str, user_id: str | None = None
    ) -> dict: ...

    # Optional: consolidate_kb_categories(categories, max_categories, user_id=None, preferred_names=None)
    #   -> [{name, pass_condition, merged_from}].
    # A client without it, or one that fails, leaves the deterministic list (capped).
    # Optional: find_standard_requirements(rules, categories, user_id=None) -> {name: quote}. A client without it requires nothing.
    # Optional: draft_category_checks(categories, user_id=None) -> [{name, checks: [{kind, question, covers}]}]. A client
    #   without it leaves every category judged by its pass condition (app.leveling.checks.model.effective_checks).


class ProfileStore(Protocol):
    def get(self, user_id: str) -> KbProfile | None: ...

    def put(self, user_id: str, profile: KbProfile) -> None: ...


class DocumentCache(Protocol):
    """One user's stored extractions, one per KB document: the document's relevance verdict and what was extracted from it, valid for
    the exact text, model and extraction (prompts, windows) it was made with."""

    def get(self, file: str, fingerprint: str) -> dict | None: ...

    def put(self, file: str, fingerprint: str, result: dict) -> None: ...

    def files(self) -> list[str]: ...

    def keep_only(self, files: set[str]) -> None: ...


def extraction_version() -> str:
    """Identifies how a document is read: change a prompt, the window size or the schema and stored extractions no longer apply."""
    parts = [
        SCHEMA_VERSION,
        load_prompt("kb_document_relevance"),
        load_prompt("extract_kb_document_profile"),
        WINDOW_CHARS,
        WINDOW_OVERLAP,
        RELEVANCE_EXCERPT_CHARS,
        RELEVANCE_SAMPLES,
        EXTRACTION_RUNS,
    ]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def relevance_excerpt(text: str, budget: int = RELEVANCE_EXCERPT_CHARS, samples: int = RELEVANCE_SAMPLES) -> str:
    """What the relevance judgment reads: the whole text when it fits `budget`, else its start (half the budget) and `samples` evenly spaced
    parts of the rest, separated by a gap marker, within the same budget. Deterministic: a pure function of the text."""
    if len(text) <= budget:
        return text
    head = budget // 2
    piece = max(1, (budget - head - samples * len(_SAMPLE_GAP)) // samples)
    span = len(text) - head - piece
    parts = [text[:head]]
    for i in range(samples):
        start = head + span * (i + 1) // samples
        parts.append(text[start : start + piece])
    return _SAMPLE_GAP.join(parts)


def _fingerprint(text: str, model: str) -> str:
    return hashlib.sha256(json.dumps([extraction_version(), model, text]).encode()).hexdigest()


class _MemoryDocumentCache:
    def __init__(self, entries: dict[str, tuple[str, dict]]) -> None:
        self._entries = entries

    def get(self, file: str, fingerprint: str) -> dict | None:
        found = self._entries.get(file)
        return found[1] if found and found[0] == fingerprint else None

    def put(self, file: str, fingerprint: str, result: dict) -> None:
        self._entries[file] = (fingerprint, result)

    def files(self) -> list[str]:
        return sorted(self._entries)

    def keep_only(self, files: set[str]) -> None:
        for gone in [f for f in self._entries if f not in files]:
            del self._entries[gone]


class InMemoryProfileStore:
    def __init__(self) -> None:
        self._profiles: dict[str, str] = {}
        self._documents: dict[str, dict[str, tuple[str, dict]]] = {}
        self._overrides: dict[str, str] = {}
        self._relevance: dict[str, frozenset[str]] = {}

    def document_cache(self, user_id: str) -> DocumentCache:
        return _MemoryDocumentCache(self._documents.setdefault(user_id, {}))

    def get_relevance_overrides(self, user_id: str) -> frozenset[str]:
        return self._relevance.get(user_id, frozenset())

    def put_relevance_overrides(self, user_id: str, files: frozenset[str]) -> None:
        self._relevance[user_id] = frozenset(files)

    def get_overrides(self, user_id: str):
        from app.kb.rubric import RubricOverrides

        raw = self._overrides.get(user_id)
        return RubricOverrides.model_validate_json(raw) if raw else RubricOverrides()

    def put_overrides(self, user_id: str, overrides) -> None:
        self._overrides[user_id] = overrides.model_dump_json()

    def get(self, user_id: str) -> KbProfile | None:
        raw = self._profiles.get(user_id)
        return KbProfile.model_validate_json(raw) if raw else None

    def put(self, user_id: str, profile: KbProfile) -> None:
        self._profiles[user_id] = profile.model_dump_json()


def _key(text: str) -> str:
    return " ".join(re.findall(r"\w+", text.casefold()))


def windows_of(text: str, size: int = WINDOW_CHARS, overlap: int = WINDOW_OVERLAP) -> list[str]:
    """The text in overlapping windows, so a line shorter than the overlap is whole in at least one of them."""
    if len(text) <= size:
        return [text]
    windows, start = [], 0
    while start < len(text):
        windows.append(text[start : start + size])
        if start + size >= len(text):
            break
        start += size - overlap
    return windows


def build_version() -> str:
    """How a profile is built: the extraction (prompts, windows, runs, schema) and the merge (its prompt, runs, ceiling). A change to any
    of them makes a stored profile stale, so an improvement reaches jobs by itself instead of waiting for a document to change."""
    parts = [
        extraction_version(),
        load_prompt("consolidate_kb_categories"),
        load_prompt("find_standard_requirements"),
        load_prompt("draft_category_checks"),
        load_prompt("classify_kb_statements"),
        load_prompt("synthesize_category_conditions"),
        load_prompt("verify_category_conditions"),
        STATEMENT_RUNS,
        CONSOLIDATION_RUNS,
        MAX_SCORING_CATEGORIES,
    ]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def profile_version(documents: dict[str, str], model: str, use_anyway: frozenset[str] = frozenset()) -> str:
    """Changes with any document's text, the set of documents, the building model, how a profile is built (build_version), or the files
    a user chose to use anyway (only those still in the knowledge base); nothing else."""
    parts = [
        SCHEMA_VERSION,
        build_version(),
        model,
        sorted(
            (name, hashlib.sha256(text.encode()).hexdigest()) for name, text in documents.items()
        ),
        sorted(use_anyway & set(documents)),
    ]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def _empty() -> dict:
    return {
        "categories": [],
        "type_definitions": [],
        "rules": [],
        "glossary": [],
        "obligation_forms": [],
    }


def _examples(*lists: object) -> list[str]:
    """Examples pooled from several lists, in order, first spelling wins, duplicates (case, spacing) dropped, at most MAX_EXAMPLES."""
    out: list[str] = []
    seen: set[str] = set()
    for items in lists:
        for item in items if isinstance(items, list) else []:
            text = " ".join(str(item).split()) if isinstance(item, str) else ""
            if text and len(text) <= MAX_EXAMPLE_CHARS and _key(text) not in seen:
                seen.add(_key(text))
                out.append(text)
    return out[:MAX_EXAMPLES]


def _ranked_examples(counts: dict[str, int]) -> list[str]:
    """The examples most runs or documents gave (ties alphabetical): independent of the order they came in."""
    return _examples(sorted(counts, key=lambda t: (-counts[t], t)))


def _union(into: dict, extracted: dict) -> None:
    """Adds one window's answer to a document's, first spelling wins, duplicates dropped."""
    seen = {
        "categories": {_key(c.get("name", "")) for c in into["categories"]},
        "rules": {_key(r) for r in into["rules"]},
        "obligation_forms": {_key(f) for f in into["obligation_forms"]},
        "glossary": {_key(g.get("term", "")) for g in into["glossary"]},
        "type_definitions": {
            (d.get("item_type"), _key(d.get("text", ""))) for d in into["type_definitions"]
        },
    }
    for c in extracted.get("categories") or []:
        if not (isinstance(c, dict) and str(c.get("name", "")).strip()):
            continue
        if _key(c["name"]) in seen["categories"]:
            # The same category in a later window: its examples and stated weight still count.
            earlier = next(e for e in into["categories"] if _key(e["name"]) == _key(c["name"]))
            for side in ("good_examples", "bad_examples"):
                earlier[side] = _examples(earlier.get(side), c.get(side))
            if earlier.get("weight") is None:
                earlier["weight"] = valid_weight(c.get("weight"))
            continue
        seen["categories"].add(_key(c["name"]))
        into["categories"].append(
            {
                "name": " ".join(c["name"].split()),
                "pass_condition": " ".join(str(c.get("pass_condition") or "").split()) or None,
                "good_examples": _examples(c.get("good_examples")),
                "bad_examples": _examples(c.get("bad_examples")),
                "weight": valid_weight(c.get("weight")),
            }
        )
    for r in extracted.get("rules") or []:
        if isinstance(r, str) and r.strip() and _key(r) not in seen["rules"]:
            seen["rules"].add(_key(r))
            into["rules"].append(" ".join(r.split()).rstrip("."))
    for f in extracted.get("obligation_forms") or []:
        if isinstance(f, str) and f.strip() and _key(f) not in seen["obligation_forms"]:
            seen["obligation_forms"].add(_key(f))
            into["obligation_forms"].append(" ".join(f.split()))
    for g in extracted.get("glossary") or []:
        if (
            isinstance(g, dict)
            and str(g.get("term", "")).strip()
            and _key(g["term"]) not in seen["glossary"]
        ):
            seen["glossary"].add(_key(g["term"]))
            into["glossary"].append(
                {
                    "term": " ".join(g["term"].split()),
                    "definition": " ".join(str(g.get("definition", "")).split()),
                }
            )
    for d in extracted.get("type_definitions") or []:
        kind = str(d.get("item_type", "")).casefold() if isinstance(d, dict) else ""
        text = " ".join(str(d.get("text", "")).split()) if isinstance(d, dict) else ""
        if (
            kind in ("epic", "feature", "requirement")
            and text
            and (kind, _key(text)) not in seen["type_definitions"]
        ):
            seen["type_definitions"].add((kind, _key(text)))
            into["type_definitions"].append({"item_type": kind, "text": text})


def _combine_runs(run_results: list[dict]) -> dict:
    """One document's extraction from its runs. Every wording of a category is kept as its own candidate, with the runs that produced
    it; its pass condition is the most common one and its spelling the most common (ties alphabetical), so the result does not depend
    on the order the runs are in. Examples are those most runs gave; a weight is kept only when more than half of the runs that produced
    the category stated that same weight. Rules, glossary terms and type definitions are pooled across the runs."""
    combined = _empty()
    cats: dict[str, dict] = {}
    for run, result in enumerate(run_results):
        for category in result["categories"]:
            entry = cats.setdefault(
                _key(category["name"]),
                {
                    "spellings": {},
                    "conditions": {},
                    "runs": [],
                    "first": len(cats),
                    "good_examples": {},
                    "bad_examples": {},
                    "weights": {},
                },
            )
            entry["runs"].append(run)
            for side in ("good_examples", "bad_examples"):
                for example in _examples(category.get(side)):
                    entry[side][example] = entry[side].get(example, 0) + 1
            if (weight := valid_weight(category.get("weight"))) is not None:
                entry["weights"][weight] = entry["weights"].get(weight, 0) + 1
            entry["spellings"][category["name"]] = entry["spellings"].get(category["name"], 0) + 1
            condition = category.get("pass_condition")
            if condition:
                entry["conditions"][condition] = entry["conditions"].get(condition, 0) + 1
        _union(combined, {**result, "categories": []})
    for entry in sorted(cats.values(), key=lambda e: (-len(e["runs"]), e["first"])):
        spelling = min(entry["spellings"], key=lambda t: (-entry["spellings"][t], t))
        conditions = entry["conditions"]
        weights = entry["weights"]
        weight = min(weights, key=lambda w: (-weights[w], w)) if weights else None
        combined["categories"].append(
            {
                "name": spelling,
                "pass_condition": min(conditions, key=lambda t: (-conditions[t], t))
                if conditions
                else None,
                "good_examples": _ranked_examples(entry["good_examples"]),
                "bad_examples": _ranked_examples(entry["bad_examples"]),
                "weight": weight
                if weight is not None and weights[weight] * 2 > len(entry["runs"])
                else None,
                "runs": entry["runs"],
            }
        )
    return combined


def _cache_get(cache: DocumentCache, file: str, fingerprint: str) -> dict | None:
    """The cache only saves work: a store error is a miss, never a failed build (the model calls were already paid for)."""
    try:
        return cache.get(file, fingerprint)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "KB extraction cache read failed (extracting again): %s",
            redact_identity(" ".join(str(exc).split()))[:200],
        )
        return None


def _cache_put(cache: DocumentCache, file: str, fingerprint: str, result: dict) -> None:
    try:
        cache.put(file, fingerprint, result)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "KB extraction cache write failed (not stored): %s",
            redact_identity(" ".join(str(exc).split()))[:200],
        )


def _cache_keep_only(cache: DocumentCache, files: set[str]) -> None:
    try:
        cache.keep_only(files)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "KB extraction cache cleanup failed: %s",
            redact_identity(" ".join(str(exc).split()))[:200],
        )


def build_profile(
    documents: dict[str, str],
    client: KbProfileClient,
    *,
    model: str,
    user_id: str | None = None,
    previous: KbProfile | None = None,
    cache: DocumentCache | None = None,
    read_cache: bool = True,
    use_anyway: frozenset[str] = frozenset(),
) -> KbProfile:
    """Maps every document, then merges. Never raises for a document: each ends with a recorded status. `previous` (the profile
    this one replaces) only lends its category names and groups to the merge. `cache` holds each document's earlier extraction: a
    document whose text, the model and the extraction are unchanged is not read again (`read_cache=False` re-reads everything and
    replaces what was stored), so a rebuild keeps what its unchanged documents said. Only complete results are stored."""
    started = time.monotonic()
    version = profile_version(documents, model, use_anyway)
    extracted: dict[str, dict] = {}
    statuses: list[DocumentStatus] = []
    cached_documents = 0
    degraded = False
    for name in sorted(documents):
        text = documents[name]
        fingerprint = _fingerprint(text, model) if cache is not None else ""
        remembered = (
            _cache_get(cache, name, fingerprint) if cache is not None and read_cache else None
        )
        forced = name in use_anyway
        if remembered is not None and (
            (forced and remembered.get("status") == "not_relevant")
            or (not forced and remembered.get("forced"))
        ):
            # The user chose to use it: read it, whatever it was judged before. Or they took that back: what was read only because of
            # their choice was never judged, so it is judged now.
            remembered = None
        if remembered is not None:
            cached_documents += 1
            if remembered.get("status") == "not_relevant":
                statuses.append(
                    DocumentStatus(
                        file=name,
                        status="not_relevant",
                        reason=remembered.get("reason") or "judged not relevant",
                    )
                )
            else:
                counts = {k: len(v) for k, v in remembered["extracted"].items()}
                extracted[name] = remembered["extracted"]
                statuses.append(
                    DocumentStatus(
                        file=name,
                        status="contributed",
                        categories=counts["categories"],
                        rules=counts["rules"],
                        type_definitions=counts["type_definitions"],
                        glossary=counts["glossary"],
                    )
                )
            continue
        verdict_ok = True
        if forced:
            relevant, reason = True, ""  # "Use it anyway": no judgment to make
        else:
            try:
                verdict = client.judge_kb_document_relevance(
                    name, relevance_excerpt(text), user_id=user_id
                )
                relevant = bool(verdict.get("relevant", True)) if isinstance(verdict, dict) else True
                reason = str(verdict.get("reason") or "")[:300] if isinstance(verdict, dict) else ""
            except Exception as exc:  # noqa: BLE001 -- relevant unless clearly not: a failed judgement never drops a document
                logger.warning("KB relevance judgement failed for %s: %s", name, exc)
                relevant, reason, verdict_ok = True, "", False
                degraded = True
        if not relevant:
            statuses.append(
                DocumentStatus(
                    file=name, status="not_relevant", reason=reason or "judged not relevant"
                )
            )
            if cache is not None and verdict_ok:
                _cache_put(cache, name, fingerprint, {"status": "not_relevant", "reason": reason})
            continue
        windows = windows_of(text)
        run_results, errors = [_empty() for _ in range(EXTRACTION_RUNS)], []
        # The calls overlap (the proxy holds some of them for a minute); outcomes come back in call order (run by run, window by
        # window), so what is merged, and in which order, is what the sequential loop gave.
        calls_in_order = [(run, window) for run in range(EXTRACTION_RUNS) for window in windows]
        outcomes = run_chunks_bounded(
            calls_in_order,
            lambda call: client.extract_kb_document_profile(name, call[1], user_id=user_id),
            settings.kb_profile_concurrency,
        )
        for (run, _window), outcome in zip(calls_in_order, outcomes):
            if outcome.error is None:
                _union(run_results[run], outcome.value)
            else:
                errors.append(redact_identity(" ".join(str(outcome.error).split()))[:200])
        combined = _combine_runs(run_results)
        calls = len(windows) * EXTRACTION_RUNS
        counts = {k: len(v) for k, v in combined.items()}
        degraded = degraded or bool(errors)
        if errors and len(errors) == calls:
            statuses.append(DocumentStatus(file=name, status="failed", reason=errors[0]))
        elif sum(counts.values()) == 0:
            statuses.append(
                DocumentStatus(
                    file=name,
                    status="extracted_nothing",
                    reason="no categories, definitions, rules or terms found",
                )
            )
        else:
            extracted[name] = combined
            statuses.append(
                DocumentStatus(
                    file=name,
                    status="contributed",
                    reason=f"{len(errors)} of {calls} extraction calls failed" if errors else None,
                    categories=counts["categories"],
                    rules=counts["rules"],
                    type_definitions=counts["type_definitions"],
                    glossary=counts["glossary"],
                )
            )
            if cache is not None and verdict_ok and not errors:
                _cache_put(
                    cache,
                    name,
                    fingerprint,
                    {"status": "contributed", "extracted": combined, **({"forced": True} if forced else {})},
                )
    if cache is not None:
        _cache_keep_only(cache, set(documents) | {statements_cache_file(n) for n in documents})
    statuses = [
        s.model_copy(update={"used_anyway": True}) if s.file in use_anyway else s for s in statuses
    ]
    profile = merge_document_profiles(extracted, model, version, statuses)
    stats: dict = {}
    profile.categories, cut = consolidate_categories(
        profile.categories, client, user_id, previous, stats
    )
    profile.truncated = profile.truncated or cut
    statements, statements_ok = find_statements(
        {n: documents[n] for n in extracted},
        [
            {
                "name": c.name,
                "also_called": [m for m in c.merged_from if _key(m) != _key(c.name)],
                "pass_condition": c.pass_condition or "",
            }
            for c in profile.categories
        ],
        client,
        model=model,
        user_id=user_id,
        cache=cache,
    )
    profile.categories, contradictions, conditions_ok = learn_conditions(
        profile.categories, statements, client, user_id, previous
    )
    profile.conflicts = sorted([*profile.conflicts, *contradictions], key=lambda c: (c.kind, c.key))
    profile.ungraded = [*ungraded(statements), *(u for c in profile.categories for u in c.unplaced)]
    profile.standard_requires, requires_ok = find_standard_requires(profile, client, user_id)
    profile.categories, checks_ok = draft_category_checks(
        profile.categories, client, user_id, previous
    )
    # A build that could not read every document, or whose merge pass got no answer at all, is used but never stored as current.
    profile.degraded = (
        degraded
        or not requires_ok
        or not checks_ok
        or not statements_ok
        or not conditions_ok
        or (stats.get("runs_asked", 0) > 0 and stats.get("runs_answered", 0) == 0)
    )
    # Counts only: category names are the company's own material.
    logger.info(
        "KB profile built: documents=%d contributing=%d cached_documents=%d categories=%d rules=%d conflicts=%d runs=%s/%s "
        "contested_pairs=%s duration=%.1fs model=%s",
        profile.docs_in_kb,
        profile.docs_contributing,
        cached_documents,
        len(profile.categories),
        len(profile.rules),
        len(profile.conflicts),
        stats.get("runs_answered", "-"),
        stats.get("runs_asked", "-"),
        stats.get("contested_pairs", "-"),
        time.monotonic() - started,
        model,
    )
    return profile


def _squashed(text: str) -> str:
    return " ".join((text or "").split()).casefold()


def find_standard_requires(
    profile: KbProfile, client: object, user_id: str | None = None
) -> tuple[list[StandardRequirement], bool]:
    """What the organization's standard requires beyond the built-in scoring categories (app.leveling.score_levels
    .STANDARD_REQUIREMENTS), asked once per build over its rules and quality criteria. An answer counts only with a quote the
    material really contains, so the model must point at the rule that says so. Returns the requirements and whether the question was
    answered: a profile with no rules or criteria requires nothing (answered); a failed call requires nothing for now (not answered)."""
    find = getattr(client, "find_standard_requirements", None)
    rules = [r.text for r in profile.rules]
    categories = [{"name": c.name, "pass_condition": c.pass_condition or ""} for c in profile.categories]
    if find is None or not (rules or categories):
        return [], True
    try:
        answer = find(rules, categories, user_id=user_id)
    except Exception:  # noqa: BLE001 -- best effort: the build goes on, but is not stored as current (degraded)
        logger.warning("KB profile: the standard-requirements question failed", exc_info=True)
        return [], False
    material = _squashed("\n".join([*rules, *(f"{c['name']} {c['pass_condition']}" for c in categories)]))
    found = [
        StandardRequirement(name=name, quote=quote)
        for name, quote in sorted(answer.items())
        if name in STANDARD_REQUIREMENTS and _squashed(quote) in material
    ]
    return found, True


def standard_requires(profile: KbProfile | None) -> frozenset[str]:
    """The names of what `profile`'s standard requires (find_standard_requires); nothing without a profile."""
    return frozenset(r.name for r in profile.standard_requires) if profile is not None else frozenset()


def _representative_key(member: Category, preferred: set[str]):
    """Which member of a group speaks for it: the previous profile's name first (a rebuild keeps names), then the wording more
    documents used, then the one more extraction runs gave, then a plainly written one (capitalised, shorter), then alphabetical. A rule over the documents' own
    words: nothing the model wrote is used, so sampling cannot rename a quality."""
    support = sum(len(runs) for runs in member.seen_in.values())
    return (
        _key(member.name) not in preferred,
        -len(member.sources),
        -support,
        0 if member.name[:1].isupper() else 1,
        len(member.name),
        member.name.casefold(),
        member.name,
    )


def consolidate_categories(
    categories: list[Category],
    client: object,
    user_id: str | None = None,
    previous: KbProfile | None = None,
    stats: dict | None = None,
) -> tuple[list[Category], bool]:
    """The merged categories as a canonical list: the model decides which categories judge the same quality, a rule names them.

    The model is asked CONSOLIDATION_RUNS times which input categories belong together. Two are merged when MORE THAN HALF of the
    answering runs grouped them; pairs are joined transitively. The groups of the `previous` profile (for members the documents
    still name) are applied first and ALWAYS, also when the model is absent or every run fails, so what was decided stays decided.
    Each resulting entry is named, and given its pass condition, by `_representative_key` from its members as the documents wrote
    them; it keeps the union of their sources and lists them in `merged_from`. An entry nobody grouped is its own. The outcome depends
    on what the runs said, not on their order, and names are unique because members are. A list over MAX_SCORING_CATEGORIES is cut
    (best-supported first) as a last safeguard. Returns (categories, cut). `stats`, when given, receives runs_asked, runs_answered and
    contested_pairs (pairs that some, but not all, answering runs grouped) for the build's log line."""

    def capped(entries: list[Category]) -> tuple[list[Category], bool]:
        ordered = sorted(
            entries, key=lambda c: (-len(c.sources), c.sources[0] if c.sources else "", c.name)
        )
        return ordered[:MAX_SCORING_CATEGORIES], len(ordered) > MAX_SCORING_CATEGORIES

    majority = EXTRACTION_RUNS // 2 + 1

    def supported(seen_in: dict[str, list[int]]) -> bool:
        # No run information (a profile stored before it existed): nothing is dropped for lack of support.
        return not seen_in or max(len(runs) for runs in seen_in.values()) >= majority

    def unmerged() -> tuple[list[Category], bool]:
        kept = [c for c in categories if supported(c.seen_in)] or list(categories)
        return [
            c.model_copy(update={"merged_from": [c.name]}) for c in kept[:MAX_SCORING_CATEGORIES]
        ], len(kept) > MAX_SCORING_CATEGORIES

    by_key = {_key(c.name): c for c in categories}
    keys = list(by_key)
    position = {k: i for i, k in enumerate(keys)}
    previous_groups = [
        still_named
        for earlier in (previous.categories if previous else [])
        if len(
            still_named := [
                k for k in dict.fromkeys(_key(m) for m in earlier.merged_from) if k in by_key
            ]
        )
        > 1
    ]
    consolidate = getattr(client, "consolidate_kb_categories", None)
    if len(categories) < 2 or (consolidate is None and not previous_groups):
        return unmerged()
    payload = [{"name": c.name, "pass_condition": c.pass_condition or ""} for c in categories]
    previous_names = [c.name for c in previous.categories] if previous else []
    extra = {"preferred_names": previous_names} if previous_names else {}

    runs: list[
        list[list[str]]
    ] = []  # per answering run: groups of member keys, every key exactly once
    for _ in range(CONSOLIDATION_RUNS if consolidate is not None else 0):
        try:
            groups = consolidate(payload, MAX_SCORING_CATEGORIES, user_id=user_id, **extra)
        except Exception as exc:  # noqa: BLE001 -- the merge only shortens the list; the profile is built either way
            logger.warning(
                "KB category consolidation run failed: %s",
                redact_identity(" ".join(str(exc).split()))[:200],
            )
            continue
        placed: set[str] = set()
        parsed: list[list[str]] = []
        for group in groups or []:
            members = [
                k
                for k in dict.fromkeys(_key(m) for m in group.get("merged_from", []))
                if k in by_key and k not in placed
            ]
            if members:
                placed.update(members)
                parsed.append(members)
        parsed += [[k] for k in keys if k not in placed]
        runs.append(parsed)
    if stats is not None and consolidate is not None:
        stats.update(runs_asked=CONSOLIDATION_RUNS, runs_answered=len(runs))
    if not runs and not previous_groups:
        logger.warning(
            "KB category consolidation gave no usable answer; keeping the capped deterministic list"
        )
        return unmerged()

    parent = {k: k for k in keys}

    def find(k: str) -> str:
        while parent[k] != k:
            parent[k] = parent[parent[k]]
            k = parent[k]
        return k

    def union(a: str, b: str) -> None:
        root_a, root_b = find(a), find(b)
        if (
            root_a != root_b
        ):  # the earlier input is the root, so the outcome never depends on call order
            low, high = sorted((root_a, root_b), key=position.__getitem__)
            parent[high] = low

    for group in previous_groups:  # what the previous profile decided stays decided
        for other in group[1:]:
            union(group[0], other)

    together: dict[tuple[str, str], int] = {}
    for run in runs:
        for members in run:
            for i, a in enumerate(members):
                for b in members[i + 1 :]:
                    pair = (a, b) if position[a] < position[b] else (b, a)
                    together[pair] = together.get(pair, 0) + 1
    if stats is not None:
        stats["contested_pairs"] = sum(1 for count in together.values() if count < len(runs))
    for (a, b), count in sorted(together.items()):
        if count * 2 > len(runs):
            union(a, b)

    components: dict[str, list[str]] = {}
    for k in keys:
        components.setdefault(find(k), []).append(k)
    preferred = {_key(n) for n in previous_names}
    entries: list[Category] = []
    for member_keys in components.values():
        members = [by_key[k] for k in member_keys]
        ranked = sorted(members, key=lambda m: _representative_key(m, preferred))
        condition = next((m.pass_condition for m in ranked if m.pass_condition), None)
        pooled: dict[str, set[int]] = {}
        for m in members:
            for doc, runs in m.seen_in.items():
                pooled.setdefault(doc, set()).update(
                    runs
                )  # a run that produced two wordings of one quality counts once
        entries.append(
            Category(
                name=ranked[0].name,
                pass_condition=condition,
                sources=sorted({src for m in members for src in m.sources}),
                merged_from=[m.name for m in members],
                seen_in={doc: sorted(runs) for doc, runs in pooled.items()},
                good_examples=_examples(*(m.good_examples for m in ranked)),
                bad_examples=_examples(*(m.bad_examples for m in ranked)),
                weight=next((m.weight for m in ranked if m.weight is not None), None),
            )
        )
    # A quality most runs did not produce (in one document) is a one-off; if nothing would survive, keep the candidates.
    entries = [e for e in entries if supported(e.seen_in)] or entries
    return capped(entries)


def merge_document_profiles(
    extracted: dict[str, dict],
    model: str,
    version: str,
    statuses: list[DocumentStatus] | None = None,
) -> KbProfile:
    """The deterministic reduce step; a pure function of the per-document results."""
    names = sorted(extracted)
    rank = {name: i for i, name in enumerate(names)}

    def ranked(entries: dict[str, dict], cap: int) -> tuple[list[dict], bool]:
        ordered = sorted(
            entries.values(), key=lambda e: (-len(e["sources"]), rank[e["sources"][0]], e["index"])
        )
        return ordered[:cap], len(ordered) > cap

    categories: dict[str, dict] = {}
    category_variants: dict[str, dict[str, Variant]] = {}
    rules: dict[str, dict] = {}
    forms: dict[str, dict] = {}
    glossary: dict[str, dict] = {}
    definitions: dict[str, dict[str, Variant]] = {}
    for name in names:
        for index, c in enumerate(extracted[name]["categories"]):
            key = _key(c["name"])
            entry = categories.setdefault(
                key,
                {
                    "name": c["name"],
                    "sources": [],
                    "index": index,
                    "seen_in": {},
                    "good_examples": {},
                    "bad_examples": {},
                    "weights": {},
                },
            )
            entry["sources"].append(name)
            for side in ("good_examples", "bad_examples"):
                for example in _examples(c.get(side)):
                    entry[side][example] = entry[side].get(example, 0) + 1
            if (weight := valid_weight(c.get("weight"))) is not None:
                entry["weights"][weight] = entry["weights"].get(weight, 0) + 1
            entry["seen_in"][name] = sorted(
                set(entry["seen_in"].get(name, [])) | set(c.get("runs") or [0])
            )
            if c.get("pass_condition"):
                variant = category_variants.setdefault(key, {}).setdefault(
                    _key(c["pass_condition"]), Variant(text=c["pass_condition"], sources=[])
                )
                variant.sources.append(name)
        for index, rule in enumerate(extracted[name]["rules"]):
            key = _key(rule)
            rules.setdefault(key, {"text": rule, "sources": [], "index": index})["sources"].append(
                name
            )
        for index, form in enumerate(extracted[name].get("obligation_forms") or []):
            forms.setdefault(_key(form), {"text": form, "sources": [], "index": index})[
                "sources"
            ].append(name)
        for index, g in enumerate(extracted[name]["glossary"]):
            key = _key(g["term"])
            glossary.setdefault(
                key,
                {"term": g["term"], "definition": g["definition"], "sources": [], "index": index},
            )["sources"].append(name)
        for d in extracted[name]["type_definitions"]:
            variant = definitions.setdefault(d["item_type"], {}).setdefault(
                _key(d["text"]), Variant(text=d["text"], sources=[])
            )
            variant.sources.append(name)

    conflicts: list[Conflict] = []
    category_list, cut_categories = ranked(categories, MAX_CATEGORIES)
    out_categories = []
    for entry in category_list:
        key = _key(entry["name"])
        variants = sorted(
            category_variants.get(key, {}).values(), key=lambda v: (-len(v.sources), v.sources[0])
        )
        weights = entry["weights"]
        out_categories.append(
            Category(
                name=entry["name"],
                pass_condition=variants[0].text if variants else None,
                sources=entry["sources"],
                seen_in=entry["seen_in"],
                good_examples=_ranked_examples(entry["good_examples"]),
                bad_examples=_ranked_examples(entry["bad_examples"]),
                # The weight most documents state (ties: the smaller); None when none states one.
                weight=min(weights, key=lambda w: (-weights[w], w)) if weights else None,
            )
        )
        if len(variants) > 1:
            conflicts.append(
                Conflict(
                    kind="category", key=key, variants=sorted(variants, key=lambda v: v.sources[0])
                )
            )
    out_definitions = []
    for kind in ("epic", "feature", "requirement"):
        variants = sorted(
            definitions.get(kind, {}).values(), key=lambda v: (-len(v.sources), v.sources[0])
        )
        if variants:
            out_definitions.append(
                TypeDefinition(item_type=kind, text=variants[0].text, sources=variants[0].sources)
            )  # type: ignore[arg-type]
        if len(variants) > 1:
            conflicts.append(
                Conflict(
                    kind="type_definition",
                    key=kind,
                    variants=sorted(variants, key=lambda v: v.sources[0]),
                )
            )
    rule_list, cut_rules = ranked(rules, MAX_RULES)
    glossary_list, cut_glossary = ranked(glossary, MAX_GLOSSARY)
    form_list, _ = ranked(forms, OBLIGATION_FORMS_MAX)  # the forms most documents state; more would not be one form
    return KbProfile(
        version=version,
        built_with=model,
        docs=sorted(statuses or [], key=lambda d: d.file),
        categories=out_categories,
        type_definitions=out_definitions,
        rules=[Rule(text=r["text"], sources=r["sources"]) for r in rule_list],
        glossary=[
            GlossaryTerm(term=g["term"], definition=g["definition"], sources=g["sources"])
            for g in glossary_list
        ],
        obligation_forms=[Rule(text=f["text"], sources=f["sources"]) for f in form_list],
        conflicts=sorted(conflicts, key=lambda c: (c.kind, c.key)),
        truncated=cut_categories or cut_rules or cut_glossary,
    )


class KbDocuments(Protocol):
    def list_documents(self, user_id: str) -> list[str]: ...

    def get_document(self, user_id: str, source_file: str) -> tuple[str | None, bool]: ...


_build_locks: dict[str, threading.Lock] = {}
_build_locks_guard = threading.Lock()


def _lock_for(user_id: str) -> threading.Lock:
    with _build_locks_guard:
        return _build_locks.setdefault(user_id, threading.Lock())


def _profile_inputs(user_id: str, kb: KbDocuments, store: ProfileStore) -> tuple[dict[str, str], frozenset[str]]:
    """What a profile is built from: the text of every KB document that has any, and the files the user chose to use anyway."""
    texts: dict[str, str] = {}
    for name in kb.list_documents(user_id):
        text, _truncated = kb.get_document(user_id, name)
        if text:
            texts[name] = text
    read_forced = getattr(store, "get_relevance_overrides", None)
    use_anyway = frozenset(read_forced(user_id)) if read_forced else frozenset()
    return texts, use_anyway


def profile_is_outdated(user_id: str, kb: KbDocuments, store: ProfileStore, profile: KbProfile) -> bool:
    """True when the stored profile no longer matches the knowledge base: a document added, changed or removed, a use-anyway choice made,
    or the way profiles are built changed since it was built. Compared with the model it was built with, so it says nothing about a
    different model; the next build with another model rebuilds anyway."""
    texts, use_anyway = _profile_inputs(user_id, kb, store)
    return profile.version != profile_version(texts, profile.built_with, use_anyway)


def _stamp_condition_method(user_id: str, store: ProfileStore, profile: KbProfile) -> KbProfile:
    """A current profile stored before categories recorded their condition method. Its version matches, so today's prompts learned its
    conditions: stamp them (and store it) so the next KB change carries them over instead of re-learning every category once."""
    from app.kb.conditions import condition_method

    unstamped = [c for c in profile.categories if (c.conditions or c.unplaced) and c.condition_method is None]
    if not unstamped:
        return profile
    method = condition_method()
    stamped = profile.model_copy(
        update={
            "categories": [
                c.model_copy(update={"condition_method": method}) if c in unstamped else c for c in profile.categories
            ]
        }
    )
    store.put(user_id, stamped)
    return stamped


def ensure_profile(
    user_id: str,
    kb: KbDocuments,
    store: ProfileStore,
    client: KbProfileClient,
    *,
    model: str,
    refresh: bool = False,
) -> KbProfile | None:
    """The user's profile: the stored one while nothing changed, otherwise a rebuilt (and stored) one; None with no KB.

    One build at a time per user: two jobs starting together used to build two different profiles (the model is sampled), each
    scoring with its own, the last write winning. The second request now waits and reads the stored one.

    A rebuild reuses the stored extraction of every unchanged document (see DocumentCache); `refresh=True` re-reads all of them."""
    with _lock_for(user_id):
        texts, use_anyway = _profile_inputs(user_id, kb, store)
        if not texts:
            return None
        existing = store.get(user_id)
        if (
            existing is not None
            and not refresh
            and existing.version == profile_version(texts, model, use_anyway)
        ):
            return _stamp_condition_method(user_id, store, existing)
        make_cache = getattr(store, "document_cache", None)
        profile = build_profile(
            texts,
            client,
            model=model,
            user_id=user_id,
            # A refresh starts from the documents: earlier merges (which only ever grow) are not carried over.
            previous=None if refresh else existing,
            cache=make_cache(user_id) if make_cache else None,
            read_cache=not refresh,
            use_anyway=use_anyway,
        )
        profile.built_at = datetime.now(UTC).isoformat()
        if profile.degraded:
            # Used for the job at hand, never stored as current: the next job rebuilds (the documents that did succeed come from the
            # cache), instead of every later job scoring without the knowledge base's standard until a document changes.
            logger.warning(
                "KB profile build was incomplete; it is used for this request and not stored"
            )
            return profile
        store.put(user_id, profile)
        return profile


class ChromaProfileStore:
    """The profile stored beside the user's KB chunks (KbVectorStore): one JSON document per user."""

    def __init__(self, kb_store) -> None:
        self._kb_store = kb_store

    def get(self, user_id: str) -> KbProfile | None:
        raw = self._kb_store.get_profile_json(user_id)
        if not raw:
            return None
        try:
            return KbProfile.model_validate_json(raw)
        except ValueError:
            logger.warning("A stored KB profile could not be read; it will be rebuilt")
            return None

    def put(self, user_id: str, profile: KbProfile) -> None:
        self._kb_store.put_profile_json(user_id, profile.model_dump_json(), profile.version)

    def document_cache(self, user_id: str) -> DocumentCache:
        return _ChromaDocumentCache(self._kb_store, user_id)

    def get_overrides(self, user_id: str):
        """The user's pins and removals (app.kb.rubric); empty when there are none or they cannot be read."""
        from app.kb.rubric import RubricOverrides

        raw = self._kb_store.get_profile_part(user_id, "rubric-overrides")
        try:
            return RubricOverrides.model_validate_json(raw) if raw else RubricOverrides()
        except ValueError:
            logger.warning("Stored rubric overrides could not be read; ignoring them")
            return RubricOverrides()

    def put_overrides(self, user_id: str, overrides) -> None:
        self._kb_store.put_profile_part(
            user_id, "rubric-overrides", overrides.model_dump_json(), "rubric-overrides"
        )

    def get_relevance_overrides(self, user_id: str) -> frozenset[str]:
        """The files a user chose to use although they were judged not relevant ("Use it anyway"); empty when unreadable."""
        raw = self._kb_store.get_profile_part(user_id, "relevance-overrides")
        try:
            files = json.loads(raw) if raw else []
        except ValueError:
            logger.warning("Stored relevance overrides could not be read; ignoring them")
            return frozenset()
        return frozenset(f for f in files if isinstance(f, str)) if isinstance(files, list) else frozenset()

    def put_relevance_overrides(self, user_id: str, files: frozenset[str]) -> None:
        self._kb_store.put_profile_part(
            user_id, "relevance-overrides", json.dumps(sorted(files)), "relevance-overrides"
        )


_DOC_PREFIX = "doc:"


def _doc_part_id(file: str) -> str:
    return _DOC_PREFIX + hashlib.sha256(file.encode()).hexdigest()[:24]


class _ChromaDocumentCache:
    """Per-document extractions kept in the user's profile collection, beside the profile (so a purge drops them too)."""

    def __init__(self, kb_store, user_id: str) -> None:
        self._kb_store, self._user_id = kb_store, user_id

    def _read(self, part_id: str) -> dict | None:
        raw = self._kb_store.get_profile_part(self._user_id, part_id)
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            return None

    def get(self, file: str, fingerprint: str) -> dict | None:
        entry = self._read(_doc_part_id(file))
        return (
            entry["result"]
            if entry and entry.get("fingerprint") == fingerprint and entry.get("file") == file
            else None
        )

    def put(self, file: str, fingerprint: str, result: dict) -> None:
        self._kb_store.put_profile_part(
            self._user_id,
            _doc_part_id(file),
            json.dumps({"file": file, "fingerprint": fingerprint, "result": result}),
        )

    def files(self) -> list[str]:
        return sorted(
            e["file"]
            for e in (
                self._read(i)
                for i in self._kb_store.list_profile_part_ids(self._user_id, _DOC_PREFIX)
            )
            if e
        )

    def keep_only(self, files: set[str]) -> None:
        keep = {_doc_part_id(f) for f in files}
        self._kb_store.delete_profile_parts(
            self._user_id,
            [
                i
                for i in self._kb_store.list_profile_part_ids(self._user_id, _DOC_PREFIX)
                if i not in keep
            ],
        )


SCORING_CONTEXT_MAX_CHARS = 7_500


# Words of document lifecycle metadata: who owns, approves and versions a DOCUMENT. A criterion that is mostly about these ("Owner, approver, status,
# baseline, and change history are present") describes the document, not a requirement's wording, and can never be met by drafted requirement text.
_LIFECYCLE_TERMS = (
    "owner",
    "approver",
    "approval",
    "status",
    "baseline",
    "change history",
    "revision history",
    "version",
    "author",
    "sign-off",
    "signoff",
)
_PINNED_SOURCE = "(pinned)"


def _check_basis(category: Category) -> tuple:
    """What a category's drafted checks were written from: while it is unchanged, so are its checks."""
    return (
        _key(category.name),
        _key(category.pass_condition or ""),
        tuple(_key(e) for e in category.good_examples),
        tuple(_key(e) for e in category.bad_examples),
        # Each condition's id is its text's hash: a reworded, added or removed condition re-drafts the checks.
        tuple(c.id for c in category.conditions),
    )


def draft_category_checks(
    categories: list[Category],
    client: object,
    user_id: str | None = None,
    previous: KbProfile | None = None,
) -> tuple[list[Category], bool]:
    """Every category's fixed checks, drafted ONCE per build so every job asks the same questions (owner request 2026-12-15).

    A category the `previous` profile already held with the same name, pass condition and examples keeps its checks: a rebuild does not
    re-sample them. The rest go to the model in one call; every check it writes is a question the model answers when grading (owner rule,
    2026-12-16); its answer is checked (normalise_checks: unknown kinds dropped, earlier kinds read as model questions, at most MAX_CHECKS
    kept). A category with KB conditions gets one check
    per condition (each check names the condition it covers; a condition the answer leaves uncovered is judged by its own words:
    checks_for_conditions). A category without conditions that the answer gives nothing usable for keeps no checks and is judged by its pass
    condition. Returns (categories, ok); ok is False only when the call failed, so the build is not stored and the
    next job tries again."""
    earlier = {
        _check_basis(c): c.checks for c in (previous.categories if previous else []) if c.checks
    }
    out: list[Category] = []
    todo: list[int] = []
    for category in categories:
        reuse = category.checks or earlier.get(_check_basis(category))
        if reuse:
            out.append(category.model_copy(update={"checks": [c.model_copy() for c in reuse]}))
        else:
            out.append(category)
            todo.append(len(out) - 1)
    draft = getattr(client, "draft_category_checks", None)
    if not todo or draft is None:
        return out, True
    payload = [
        {
            "name": out[i].name,
            "pass_condition": out[i].pass_condition or "",
            "good_examples": out[i].good_examples,
            "bad_examples": out[i].bad_examples,
            "conditions": [
                {"id": c.id, "text": c.text, "quotes": [{"quote": q.shown(), "source": q.source} for q in c.quotes]}
                for c in out[i].conditions
            ],
        }
        for i in todo
    ]
    try:
        answer = draft(payload, user_id=user_id)
    except Exception as exc:  # noqa: BLE001 -- without checks a category is judged by its pass condition; the next build retries
        logger.warning(
            "KB category check drafting failed: %s", redact_identity(" ".join(str(exc).split()))[:200]
        )
        return out, False
    drafted: dict[str, object] = {}
    for entry in answer or []:
        if isinstance(entry, dict) and isinstance(entry.get("name"), str):
            drafted.setdefault(_key(entry["name"]), entry.get("checks"))
    for i in todo:
        conditions = out[i].conditions
        if conditions:
            given = normalise_checks(drafted.get(_key(out[i].name)), condition_ids={c.id for c in conditions})
            checks = checks_for_conditions(given, conditions)
        else:
            checks = normalise_checks(drafted.get(_key(out[i].name)))
        if checks:
            out[i] = out[i].model_copy(update={"checks": checks})
    return out, True


def is_document_level_category(category: Category) -> bool:
    """Whether a rubric category is about the document itself (its owner, approver, status, baseline, history) rather than the wording of a
    requirement. By name only, and only when at least two different lifecycle terms appear, so an ordinary quality that touches one word
    ("Status transitions are defined") stays. A category the user added themselves (a pin with no source document) is never one: they asked
    for it."""
    if category.sources == [_PINNED_SOURCE]:
        return False
    name = category.name.casefold()
    return sum(1 for term in _LIFECYCLE_TERMS if term in name) >= 2


def _scored_categories(profile: KbProfile) -> list[Category]:
    """The categories a drafted requirement is scored against: the rubric without its document-level criteria. Drafted text carries no owner,
    approver or change history, so scoring against them dragged every item down and made one such criterion the "weakest area" of nearly all of
    them. A rubric made only of such criteria keeps them rather than scoring nothing."""
    kept = [category for category in profile.categories if not is_document_level_category(category)]
    return kept or list(profile.categories)


class RubricText(str):
    """The scoring context built from the organization's profile (scoring_inputs): its own standard for judging a requirement. A scoring
    call gives it the `rubric` authority (app.prompts.assembly); context retrieved from knowledge-base chunks is a plain str and stays
    `reference`, which may be irrelevant. The type carries which of the two a context is, through every layer that passes it on."""


def scoring_inputs(
    profile: KbProfile | None,
) -> tuple[list[str] | None, dict[str, str] | None, str | None]:
    """What requirement scoring takes from the profile: ONE fixed category list (the same for every batch of the job), the
    pass condition of each category, and a short constant context with those conditions and the mandatory writing rules.
    Its size does not depend on how large the knowledge base is, so scoring requests stay small. (None, None, None) when
    there is no profile or it has no categories: scoring then behaves exactly as it did before profiles."""
    if profile is None or not profile.categories:
        return None, None, None
    categories = _scored_categories(profile)
    names = [c.name for c in categories]
    definitions = {c.name: c.pass_condition for c in categories if c.pass_condition}
    header = (
        "The standard used to judge a requirement (the built-in rubric; the organization has no knowledge base):"
        if profile.source == "default"
        else "The organization's own standard for judging a requirement (from its knowledge base):"
    )
    lines = [header]
    lines += [
        f"- {c.name}: {c.pass_condition}" if c.pass_condition else f"- {c.name}"
        for c in categories
    ]
    if profile.rules:
        lines.append("Mandatory writing rules:")
        lines += [f"- {r.text}" for r in profile.rules]
    context = "\n".join(lines)
    return names, definitions, RubricText(context[:SCORING_CONTEXT_MAX_CHARS])


def category_check_sets(profile: KbProfile | None) -> list[CategoryCheckSet]:
    """The fixed checks and KB conditions of every category scoring judges (the same list scoring_inputs names, in its order): what a scoring
    client grades by (app.leveling.checks.grading). A category without drafted checks is judged by its pass condition. [] without a profile."""
    if profile is None or not profile.categories:
        return []
    return [
        CategoryCheckSet(
            c.name, tuple(effective_checks(c.checks, c.pass_condition, c.name, c.conditions)), tuple(c.conditions)
        )
        for c in _scored_categories(profile)
    ]


AUTHORING_STANDARD_MAX_CHARS = 6_000


def render_authoring_standard(profile: KbProfile | None) -> str | None:
    """The profile as the text that leads every prompt that writes a work item's title or description: what the
    organization's own knowledge base says an Epic, Feature and Requirement are, the rules that make a way of writing
    mandatory, its defined terms, and the quality bar a requirement is judged against. None when the profile has none of
    these, so prompts are then byte-identical to what they were before profiles."""
    if (
        profile is None or profile.source == "default"
    ):  # the built-in rubric judges and explains; it is not an authoring standard
        return None
    sections: list[str] = []
    if profile.type_definitions:
        sections.append(
            "Definitions:\n"
            + "\n".join(f"- {d.item_type.capitalize()}: {d.text}" for d in profile.type_definitions)
        )
    if profile.rules:
        sections.append("Mandatory rules:\n" + "\n".join(f"- {r.text}" for r in profile.rules))
    if profile.categories:
        sections.append(
            "A good requirement is:\n"
            + "\n".join(
                f"- {c.name}: {c.pass_condition}" if c.pass_condition else f"- {c.name}"
                for c in profile.categories
            )
        )
    if profile.glossary:
        sections.append(
            "Terms:\n" + "\n".join(f"- {g.term}: {g.definition}" for g in profile.glossary)
        )
    if not sections:
        return None
    return "\n\n".join(sections)[:AUTHORING_STANDARD_MAX_CHARS]
