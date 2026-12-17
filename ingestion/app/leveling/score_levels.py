"""Requirement scores computed in code from the model's anchored judgments (S3 of the prompt root-cause work).

The model answers only what needs language judgment: for each category a level on a fixed 0-4 scale (the anchors are in the scoring prompt),
and a closed list of findings, each with the quote it concerns. Everything else is decided here, the same way
for every model:

- a level becomes a 0-100 category score (level / MAX_LEVEL, so 0, 25, 50, 75, 100; the mean of two votes can fall between);
- a category may instead be judged not applicable to the item (NOT_APPLICABLE) or not judgeable from its text (INSUFFICIENT_EVIDENCE):
  it then has no score, is listed in "categoryStatus" so it stays visible, and is left out of the overall score. Completeness is always
  judged: an answer that gives it either status is no usable answer;
- the overall score is the mean of the quality categories, gated by completeness_as_requirement (a statement that is not a requirement
  scores low however well it reads), computed from the very category scores the breakdown shows (overall_from_scores);
- the issues are the findings whose quote the item's text really contains, plus the issues the levels themselves state (LEVEL_ISSUES);
  an issue about something the item lacks comes from the levels only (LEVEL_ONLY_ISSUES);
- active voice and a stated rationale are judged only when the organization's standard requires them (STANDARD_REQUIREMENTS);
- the confidence is how far two independent votes agree, never the model's opinion of itself; an item asked one vote (nothing near an
  issue threshold, see is_borderline) is a high confidence.

The result has the shape the scoring code has always read ({"score", "issues", "categoryScores", "confidence"}), so nothing after the
client changes."""

from __future__ import annotations

from collections.abc import Sequence

COMPLETENESS = "completeness_as_requirement"
BUILTIN_CATEGORIES = ("clarity", "testability", "atomicity", "style", "rationale")
MAX_LEVEL = 4
# The two answers that are not a level, as the model gives them (integers, so the answer schema stays the same for every vendor), and as
# they are reported. Not applicable: the category does not concern this item. Insufficient evidence: it does, but the text says too little
# to judge it. Neither is a failure: a missing or out-of-range answer still is.
NOT_APPLICABLE_LEVEL = -1
INSUFFICIENT_EVIDENCE_LEVEL = -2
NOT_APPLICABLE = "not_applicable"
INSUFFICIENT_EVIDENCE = "insufficient_evidence"
_STATUS_BY_LEVEL = {NOT_APPLICABLE_LEVEL: NOT_APPLICABLE, INSUFFICIENT_EVIDENCE_LEVEL: INSUFFICIENT_EVIDENCE}
CATEGORY_STATUSES = frozenset(_STATUS_BY_LEVEL.values())

# The issues a low level states by itself (the category's anchors in the prompt say so): a built-in category at or below the level, and
# completeness always. A category the organization named has no fixed meaning to code, so its levels state no issue; its findings do.
LEVEL_ISSUES: dict[str, tuple[tuple[int, str], ...]] = {
    COMPLETENESS: ((0, "not_a_requirement"), (1, "fragment")),
    "clarity": ((1, "ambiguous"),),
    "testability": ((1, "not_testable"), (2, "missing_acceptance_criteria")),
    "atomicity": ((1, "compound"),),
    "style": ((1, "passive_voice"),),
    "rationale": ((1, "missing_rationale"),),
}
# An issue about something the item lacks has no words of its own to quote: a finding for it could quote the whole item, so the quote check
# filters nothing, and one vote reporting it was enough to flip an unchanged item between two score sets (the prompt root-cause work,
# 2026-11-22). It is stated by the averaged levels only.
LEVEL_ONLY_ISSUES = frozenset({"missing_acceptance_criteria", "missing_rationale"})
# What only an organization's standard can require (owner decision, 2026-11-22): the requirement's name -> the built-in category that
# judges it and the issue it raises. Without the requirement the category is not judged, not scored and raises no issue; with no standard
# at all, neither is required.
STANDARD_REQUIREMENTS: dict[str, tuple[str, str]] = {
    "active_voice": ("style", "passive_voice"),
    "rationale": ("rationale", "missing_rationale"),
}
# The findings the model may report. conflicting_value is not one: duplicate detection sets it from two items, never one.
FINDINGS = (
    "ambiguous",
    "not_testable",
    "compound",
    "vague_term",
    "passive_voice",
    "not_a_requirement",
    "fragment",
    "placeholder",
    "open_item_tbd",
    "rationale_as_requirement",
)
# Two votes whose levels for one category differ by this much (or that disagree on whether the item is a requirement at all) are a
# low-confidence score; a difference of at most AGREE_WITHIN everywhere, with the same issues, is a high one.
AGREE_WITHIN = 1
DISAGREE_FROM = 3


def _unrequired(requires: frozenset[str]) -> tuple[frozenset[str], frozenset[str]]:
    """The built-in categories and the issues a standard that requires only `requires` leaves out."""
    left_out = [pair for name, pair in STANDARD_REQUIREMENTS.items() if name not in requires]
    return frozenset(c for c, _ in left_out), frozenset(i for _, i in left_out)


def builtin_categories(requires: frozenset[str] = frozenset()) -> tuple[str, ...]:
    """The built-in quality categories judged for a standard that requires `requires` (completeness is judged apart, always)."""
    categories, _ = _unrequired(requires)
    return tuple(c for c in BUILTIN_CATEGORIES if c not in categories)


def findings_for(requires: frozenset[str] = frozenset()) -> tuple[str, ...]:
    """The findings the model is asked for, for a standard that requires `requires`."""
    _, issues = _unrequired(requires)
    return tuple(f for f in FINDINGS if f not in issues)


def _squash(text: str) -> str:
    return " ".join((text or "").split()).casefold()


def _is_level(level: object) -> bool:
    """A level (0..MAX_LEVEL) or one of the two status answers."""
    return isinstance(level, int) and not isinstance(level, bool) and (0 <= level <= MAX_LEVEL or level in _STATUS_BY_LEVEL)


def levels_of(answer: object, names: Sequence[str] | None = None) -> dict[str, int]:
    """name -> level of one vote's answer for one item.

    With `names` (the fixed category list, in the order the prompt gave it) the answer may give its levels by position: `"levels"`, a list
    of exactly len(names) levels, maps level i to names[i]. A list of another length, or with anything that is not a level, is no usable
    answer at all (a level cannot be trusted to its category once one is missing): the item is then asked again or left unscored. An answer
    in the named form is still read, with or without `names`.

    Named form: an entry without a name or with a level outside 0..MAX_LEVEL is left out (a bool is not a level). The first entry of a
    name wins. With `names`, a name outside the list is left out too: a category the model made up never counts.

    Either form may give NOT_APPLICABLE_LEVEL or INSUFFICIENT_EVIDENCE_LEVEL instead of a level; such a value is kept as it is (see
    entry_from_votes). For completeness it makes the whole answer unusable: completeness is always judged."""
    if names is not None and isinstance(answer, dict) and "levels" in answer:
        given = answer.get("levels")
        if isinstance(given, list) and len(given) == len(names) and all(_is_level(level) for level in given):
            return _completeness_judged(dict(zip(names, given, strict=True)))
        return {}
    levels: dict[str, int] = {}
    listed = {name.strip().casefold(): name for name in names} if names is not None else None
    categories = answer.get("categories") if isinstance(answer, dict) else None
    for entry in categories if isinstance(categories, list) else []:
        if not isinstance(entry, dict):
            continue
        name, level = entry.get("name"), entry.get("level")
        if not (isinstance(name, str) and name.strip() and _is_level(level)):
            continue
        if listed is not None:
            if name.strip().casefold() not in listed:
                continue
            name = listed[name.strip().casefold()]
        levels.setdefault(name.strip(), level)
    return _completeness_judged(levels)


def _completeness_judged(levels: dict[str, int]) -> dict[str, int]:
    """No usable answer when completeness was given a status instead of a level."""
    completeness = levels.get(COMPLETENESS)
    return {} if completeness is not None and completeness < 0 else levels


def findings_of(answer: object, text: str, requires: frozenset[str] = frozenset()) -> set[str]:
    """The findings of one vote whose quote the item's text contains (whitespace and case aside). A finding without a real quote is
    dropped: the model must point at the words it judged. So is one the prompt did not ask for (findings_for)."""
    asked = findings_for(requires)
    found: set[str] = set()
    findings = answer.get("findings") if isinstance(answer, dict) else None
    squashed = _squash(text)
    for entry in findings if isinstance(findings, list) else []:
        if not isinstance(entry, dict) or entry.get("issue") not in asked:
            continue
        quote = entry.get("quote")
        if isinstance(quote, str) and quote.strip() and _squash(quote) in squashed:
            found.add(entry["issue"])
    return found


def _level_issues(levels: dict[str, float]) -> set[str]:
    issues: set[str] = set()
    for name, level in levels.items():
        for at_most, issue in LEVEL_ISSUES.get(name, ()):
            if level <= at_most:
                issues.add(issue)
                break
    return issues


def _score(level: float) -> float:
    return level * 100 / MAX_LEVEL


def overall_from_scores(category_scores: dict[str, int], weights: dict[str, float] | None = None) -> int:
    """The overall score from exactly the category scores a breakdown shows (0-100 each): the mean of the quality categories, weighted by
    `weights` when the rubric states a weight for every one of them (else equal), gated by completeness (score x completeness / 100). A
    category judged not applicable or without sufficient evidence has no score here, so it is outside the mean. Anyone can recompute the
    score from the breakdown and the weights shown beside it."""
    quality = {name: score for name, score in category_scores.items() if name != COMPLETENESS}
    completeness = category_scores.get(COMPLETENESS)
    if not quality:
        return round(completeness or 0)
    gate = 1.0 if completeness is None else completeness / 100
    if weights and all(weights.get(name, 0) > 0 for name in quality):
        total = sum(weights[name] for name in quality)
        return round(sum(score * weights[name] for name, score in quality.items()) / total * gate)
    return round(sum(quality.values()) / len(quality) * gate)


def overall_of_graded_categories(category_scores: dict[str, int]) -> int | None:
    """A check-graded item's overall grade (owner, 2026-12-16): the plain average of its graded category percentages, each category
    counting the same (no weights), gated by completeness as every overall score is. Categories with a status instead of a percentage
    (pending in ADO, reviewer, not judged) are not in the map, so they stay out of it. None when no category is graded."""
    if not any(name != COMPLETENESS for name in category_scores):
        return None
    return overall_from_scores(category_scores)


def is_borderline(levels: dict[str, int]) -> bool:
    """Whether one level step in any category could change the issues these levels state (LEVEL_ISSUES): a level on an issue's
    threshold or one step above it. Only such an item is asked a second vote; an organization's own category states no level issue."""
    return any(
        level in (at_most, at_most + 1)
        for name, level in levels.items()
        if level >= 0
        for at_most, _issue in LEVEL_ISSUES.get(name, ())
    )


def needs_second_vote(
    answer: object, requires: frozenset[str] = frozenset(), builtin: bool = True, names: Sequence[str] | None = None
) -> bool:
    """Whether a first vote's answer is borderline, judged on the categories entry_from_votes keeps (the same filter). An answer with no
    usable level is asked again too: one vote that judged nothing is no score. `names`: as levels_of."""
    left_out, _ = _unrequired(requires) if builtin else (frozenset(), frozenset())
    levels = {name: level for name, level in levels_of(answer, names).items() if name not in left_out}
    return not levels or is_borderline(levels)


def _confidence(votes: Sequence[dict[str, int]], issue_sets: Sequence[set[str]]) -> str:
    if len(votes) < 2:
        # One vote: high when no category sits near an issue threshold (no single step could change its issues; such an item is never
        # asked a second vote), medium when agreement would have mattered but could not be measured.
        return "medium" if is_borderline(votes[0]) else "high"
    first, second = votes[0], votes[1]
    shared = first.keys() & second.keys()
    # One vote judging a category the other found not applicable or not judgeable is a disagreement on what was assessed at all.
    if any((first[n] < 0) != (second[n] < 0) for n in shared):
        return "low"
    shared = {n for n in shared if first[n] >= 0}
    gap = max((abs(first[n] - second[n]) for n in shared), default=0)
    split = COMPLETENESS in shared and min(first[COMPLETENESS], second[COMPLETENESS]) <= 1 < max(
        first[COMPLETENESS], second[COMPLETENESS]
    )
    if gap >= DISAGREE_FROM or split:
        return "low"
    if gap <= AGREE_WITHIN and issue_sets[0] == issue_sets[1]:
        return "high"
    return "medium"


def entry_from_votes(
    answers: Sequence[object],
    text: str,
    requires: frozenset[str] = frozenset(),
    builtin: bool = True,
    names: Sequence[str] | None = None,
) -> dict | None:
    """One item's score entry from its votes' answers (a missing or unusable answer is skipped). None when no vote judged any category.
    Category levels are the mean of the votes that judged that category; categories only one vote named are kept (the key check in
    app.leveling.scoring decides what a missing one means). `requires`: what the organization's standard requires
    (STANDARD_REQUIREMENTS); `builtin`: the categories are the built-in ones, so one the standard does not require is left out even
    when a vote judged it (an organization's own category of the same name is its own, and kept). `names`: the fixed category list, for
    answers that give their levels by position (levels_of)."""
    left_out, _ = _unrequired(requires) if builtin else (frozenset(), frozenset())

    def judged(answer: object) -> dict[str, int]:
        return {name: level for name, level in levels_of(answer, names).items() if name not in left_out}

    votes = [levels for levels in (judged(a) for a in answers) if levels]
    if not votes:
        return None
    usable = [a for a in answers if judged(a)]
    issue_sets = [findings_of(a, text, requires) for a in usable]
    names = list(dict.fromkeys(name for levels in votes for name in levels))
    mean_levels: dict[str, float] = {}
    status: dict[str, str] = {}
    for name in names:
        given = [v[name] for v in votes if name in v]
        judged_levels = [level for level in given if level >= 0]
        if judged_levels:
            # A vote that judged the category outweighs one that did not (the confidence then says they disagreed).
            mean_levels[name] = sum(judged_levels) / len(judged_levels)
        else:
            statuses = {_STATUS_BY_LEVEL[level] for level in given}
            # Two votes that disagree on WHY it could not be judged: it was not judged on sufficient evidence.
            status[name] = statuses.pop() if len(statuses) == 1 else INSUFFICIENT_EVIDENCE
    issues = set().union(*issue_sets) | _level_issues(mean_levels)
    category_scores = {name: round(_score(level)) for name, level in mean_levels.items()}
    entry = {
        "score": overall_from_scores(category_scores),
        "issues": sorted(issues),
        "categoryScores": category_scores,
        "confidence": _confidence(votes, issue_sets),
    }
    if status:
        entry["categoryStatus"] = status
    return entry
