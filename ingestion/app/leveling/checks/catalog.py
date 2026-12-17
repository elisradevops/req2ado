"""The checks code can make on a requirement by itself: the deterministic layer of quality grading (owner request 2026-12-15).

Grading used to ask a model for a 0-4 level per category with nothing defining the levels, so the same item could score 25 or 100 for the
same category. A category is now a fixed set of checks (app.leveling.checks.model). This module holds the two kinds code takes part in:

- FACT checks are decided here, from the item's data, the same way every run: does it carry a source reference, an identifier, a measured
  value, a placeholder, the organization's obligation word.
- WORDING checks find the exact words that may be a defect (vague terms, escape clauses, words joining two needs, negation, pronouns,
  passive voice, open-ended lists; the kinds of the INCOSE Guide to Writing Requirements rules). Finding none is a pass with no model call;
  finding some gives the model those words to confirm or clear (a word list flags candidates well but cannot judge them: Femmer et al.,
  "Rapid quality assurance with Requirements Smells", 2017, precision 59% at recall 82%).

Every result carries the words it rests on, so the breakdown and the assistant can say why."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Literal

# `pending_ado`: decided only once the item is in Azure DevOps (a link it can carry only there); shown, never counted.
Verdict = Literal["pass", "fail", "not_applicable", "pending_ado"]


@dataclass(frozen=True)
class ItemFacts:
    """What a check may read about one item: its text and the data held apart from it."""

    text: str
    customer_id: str | None = None
    # References the document states for it (the canonical reading's trace references) and trace links inferred to other items.
    trace_refs: Sequence[str] = ()
    trace_link_targets: Sequence[str] = ()
    # The organization's obligation forms (its profile), verbatim; empty when its standard states none.
    obligation_forms: Sequence[str] = ()
    # Whether the item already exists in Azure DevOps, and the Test Cases that test it there ("Tested By" links), by id.
    in_ado: bool = False
    tested_by: Sequence[str] = ()


@dataclass(frozen=True)
class FactResult:
    verdict: Verdict
    # The words or data the verdict rests on (empty for a fail about something missing).
    evidence: str = ""


@dataclass(frozen=True)
class CodeCheck:
    id: str
    kind: Literal["fact", "wording"]
    # The yes/no question this check answers, as shown in the breakdown ("yes" is the pass).
    question: str
    fact: Callable[[ItemFacts], FactResult] | None = None
    # Wording checks: the patterns whose matches are the candidate words.
    patterns: tuple[re.Pattern[str], ...] = field(default_factory=tuple)


# -- fact checks ------------------------------------------------------------------------------------------------------------------------

# A reference word followed by an identifier: "derived from SYS REQ 152", "Satisfies: SYS_1", "traces to SRS-4.2", and the Hebrew forms.
_REFERENCE = re.compile(
    r"(?:derived\s+from|derives\s+from|satisf(?:y|ies)|trace[sd]?\s+(?:to|from)|traceable\s+to|source\s*:|parent\s*:|allocated\s+from"
    r"|refines|verif(?:y|ies)\s+(?:the\s+)?requirement|נגזר(?:ת)?\s+מ|מקור\s*:|עוקב(?:ת)?\s+אחר|מתייחס(?:ת)?\s+ל)"
    r"\s*[:\-]?\s*(?:the\s+)?(?:requirement\s+)?([A-Za-z][\w.\-]*(?:\s+[A-Za-z]+)?\s*[_\-]?\s*\d[\w.\-]*)",
    re.IGNORECASE,
)


def has_source_reference(item: ItemFacts) -> FactResult:
    if item.trace_refs:
        return FactResult("pass", ", ".join(item.trace_refs))
    if item.trace_link_targets:
        return FactResult("pass", ", ".join(item.trace_link_targets))
    match = _REFERENCE.search(item.text)
    return FactResult("pass", match.group(0).strip()) if match else FactResult("fail")


def has_identifier(item: ItemFacts) -> FactResult:
    return FactResult("pass", item.customer_id) if item.customer_id and item.customer_id.strip() else FactResult("fail")


_UNIT = (
    r"%|percent|°\s?[CF]|deg(?:rees)?(?:\s+[CF])?|[mkµunp]?(?:V|A|W|Hz|s|Ω|ohms?|bit/s|bps|B|b|g|m|Pa|bar|psi|dB|dBm|lux|N|J)\b"
    r"|ms|min|h(?:ours?)?|seconds?|minutes?|days?|cycles?|times|meters?|kg|volts?|amps?|watts?|°"
)
_MEASURED = re.compile(rf"(?<![\w.])[-+±]?\d+(?:[.,]\d+)?\s*(?:to|-|–|\.\.)?\s*(?:\d+(?:[.,]\d+)?)?\s*(?:{_UNIT})", re.IGNORECASE)


def has_measured_value(item: ItemFacts) -> FactResult:
    match = _MEASURED.search(item.text)
    return FactResult("pass", match.group(0).strip()) if match else FactResult("fail")


_PLACEHOLDER = re.compile(r"\bT\.?B\.?[DCRSA]\.?(?![a-z])|X{3,}|\?{2,}|_{3,}|\[\s*(?:value|tbd|insert[^\]]*)\s*\]", re.IGNORECASE)


def no_placeholder(item: ItemFacts) -> FactResult:
    match = _PLACEHOLDER.search(item.text)
    return FactResult("fail", match.group(0)) if match else FactResult("pass")


def uses_obligation_word(item: ItemFacts) -> FactResult:
    forms = [f.strip() for f in item.obligation_forms if f and f.strip()]
    if not forms:
        return FactResult("not_applicable")  # the standard names no obligation word: nothing to hold the item to
    lowered = item.text.casefold()
    for form in forms:
        if form.casefold() in lowered:
            return FactResult("pass", form)
    return FactResult("fail")


def has_verification_link(item: ItemFacts) -> FactResult:
    tested = [t.strip() for t in item.tested_by if t and str(t).strip()]
    if tested:
        return FactResult("pass", ", ".join(tested))
    # A new item cannot carry a Tested By link until it is written to Azure DevOps: it waits, it does not fail.
    return FactResult("fail") if item.in_ado else FactResult("pending_ado")


# -- wording checks (candidates for the model to confirm) -------------------------------------------------------------------------------


def _words(*terms: str) -> re.Pattern[str]:
    return re.compile(r"(?<![\w])(?:" + "|".join(terms) + r")(?![\w])", re.IGNORECASE)


_VAGUE = _words(
    r"adequate(?:ly)?", r"appropriate(?:ly)?", r"user[- ]friendly", r"easy", r"easily", r"fast", r"quick(?:ly)?", r"rapid(?:ly)?",
    r"sufficient(?:ly)?", r"several", r"some", r"many", r"few", r"approximately", r"about", r"around", r"reasonable", r"reasonably",
    r"minimal", r"minimi[sz]e", r"maximi[sz]e", r"optimal", r"optimi[sz]e", r"flexible", r"efficient(?:ly)?", r"robust", r"normal(?:ly)?",
    r"typical(?:ly)?", r"significant(?:ly)?", r"high", r"low", r"large", r"small", r"timely", r"seamless(?:ly)?", r"state[- ]of[- ]the[- ]art",
    r"מספיק", r"מהיר(?:ה)?", r"בערך", r"בקירוב", r"ידידותי(?:ת)?", r"נאות(?:ה)?", r"סביר(?:ה)?", r"יעיל(?:ה)?", r"גבוה(?:ה)?", r"נמוכ(?:ה)?",
)
_ESCAPE = _words(
    r"where possible", r"if possible", r"as far as possible", r"to the extent (?:possible|practical)", r"as required", r"if necessary",
    r"where applicable", r"as applicable", r"if practical", r"where practical", r"as needed", r"as appropriate", r"when necessary",
    r"ככל האפשר", r"במידת האפשר", r"במידת הצורך", r"לפי הצורך", r"ככל שניתן",
)
_COMBINATOR = _words(r"and/or", r"or", r"as well as", r"in addition to", r"also", r"או", r"וכן", r"וגם")
_NEGATION = re.compile(r"(?<![\w])(?:not|never|no|neither|nor|אסור|לא)(?![\w])", re.IGNORECASE)
_PRONOUN = _words(r"it", r"its", r"they", r"them", r"their", r"this", r"that", r"these", r"those", r"הוא", r"היא", r"הם", r"הן", r"זה", r"זו")
_PASSIVE = re.compile(r"\b(?:shall|must|will|should)\s+(?:not\s+)?be\s+\w+(?:ed|en|wn|lt|ought)\b", re.IGNORECASE)
_OPEN_ENDED = _words(r"etc\.?", r"and so on", r"and so forth", r"including but not limited to", r"such as", r"וכו'?", r"וכדומה", r"כגון")


CATALOG: dict[str, CodeCheck] = {
    c.id: c
    for c in (
        CodeCheck("has_source_reference", "fact", "Does it refer to where it comes from (a source or parent requirement)?", fact=has_source_reference),
        CodeCheck(
            "has_verification_link", "fact", "Is it linked to a Test Case that verifies it (Tested By)?", fact=has_verification_link
        ),
        CodeCheck("has_identifier", "fact", "Does it have its own identifier?", fact=has_identifier),
        CodeCheck("has_measured_value", "fact", "Does it state a measured value with its unit?", fact=has_measured_value),
        CodeCheck("no_placeholder", "fact", "Is it free of placeholders (TBD, TBR, XXX)?", fact=no_placeholder),
        CodeCheck("uses_obligation_word", "fact", "Does it use the organization's obligation word?", fact=uses_obligation_word),
        CodeCheck("no_vague_terms", "wording", "Is it free of vague words (fast, adequate, user-friendly)?", patterns=(_VAGUE,)),
        CodeCheck("no_escape_clauses", "wording", "Is it free of escape clauses (where possible, if necessary)?", patterns=(_ESCAPE,)),
        CodeCheck("no_combined_needs", "wording", "Does it state one need, not two joined by and/or?", patterns=(_COMBINATOR,)),
        CodeCheck("no_unclear_negation", "wording", "Is it free of negations that make it unclear?", patterns=(_NEGATION,)),
        CodeCheck("no_unclear_pronouns", "wording", "Does every pronoun clearly name what it refers to?", patterns=(_PRONOUN,)),
        CodeCheck("active_voice", "wording", "Does it name who or what acts (active voice)?", patterns=(_PASSIVE,)),
        CodeCheck("no_open_ended_lists", "wording", "Is every list closed (no 'etc.', 'such as')?", patterns=(_OPEN_ENDED,)),
    )
}


def run_fact(check_id: str, item: ItemFacts) -> FactResult:
    check = CATALOG[check_id]
    if check.fact is None:
        raise ValueError(f"{check_id} is not a fact check")
    return check.fact(item)


def wording_candidates(check_id: str, text: str) -> list[str]:
    """The distinct words of `text` this wording check flags, in order; [] is a pass that needs no model call."""
    check = CATALOG[check_id]
    if check.kind != "wording":
        raise ValueError(f"{check_id} is not a wording check")
    found: list[str] = []
    for pattern in check.patterns:
        for match in pattern.finditer(text):
            word = match.group(0).strip()
            if word and word.casefold() not in {f.casefold() for f in found}:
                found.append(word)
    if check_id == "no_unclear_negation":
        # "shall not" is the standard way to state a prohibition (INCOSE allows it); only other negation is a candidate.
        prohibition = re.search(r"\b(?:shall|must)\s+not\b", text, re.IGNORECASE)
        if prohibition and [w.casefold() for w in found] == ["not"]:
            return []
    return found
