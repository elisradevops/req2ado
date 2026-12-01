"""Scores computed in code from the model's anchored levels and quoted findings (app.leveling.score_levels)."""

import pytest

from app.leveling.score_levels import (
    COMPLETENESS,
    FINDINGS,
    LEVEL_ISSUES,
    LEVEL_ONLY_ISSUES,
    STANDARD_REQUIREMENTS,
    builtin_categories,
    entry_from_votes,
    findings_for,
    findings_of,
    levels_of,
    needs_second_vote,
    overall_from_scores,
)

EVERYTHING = frozenset(STANDARD_REQUIREMENTS)

TEXT = "The system shall be user-friendly and fast, TBD."


def _answer(levels: dict[str, object], findings: list[tuple[str, str]] = ()) -> dict:
    return {
        "categories": [{"name": n, "level": v} for n, v in levels.items()],
        "findings": [{"issue": i, "quote": q} for i, q in findings],
    }


def test_levels_outside_the_scale_or_without_a_name_are_not_read() -> None:
    # -1 and -2 are the two status answers (not applicable, insufficient evidence); -3 is outside the scale like 5.
    answer = _answer({"clarity": 3, "style": 5, "rationale": -3, "atomicity": True, " ": 2})
    answer["categories"] += [{"level": 2}, "x", {"name": "clarity", "level": 0}]
    assert levels_of(answer) == {"clarity": 3}  # the first entry of a name wins
    assert levels_of("not an answer") == {} and levels_of({"categories": "x"}) == {}


def test_a_finding_counts_only_when_its_quote_is_in_the_item() -> None:
    answer = _answer(
        {},
        [
            ("vague_term", "user-friendly  and FAST"),  # whitespace and case aside
            ("placeholder", "TBD"),
            ("compound", "and the unit shall reboot"),  # not in the text
            ("conflicting_value", "fast"),  # not a finding the model may state
            ("ambiguous", ""),
        ],
    )
    assert findings_of(answer, TEXT) == {"vague_term", "placeholder"}
    assert "conflicting_value" not in FINDINGS


def test_the_overall_score_is_the_quality_mean_gated_by_completeness() -> None:
    full = entry_from_votes([_answer({"clarity": 4, "testability": 2, COMPLETENESS: 4})], TEXT)
    assert full["score"] == 75 and full["categoryScores"] == {
        "clarity": 100,
        "testability": 50,
        COMPLETENESS: 100,
    }
    fragment = entry_from_votes([_answer({"clarity": 4, "testability": 4, COMPLETENESS: 1})], TEXT)
    assert fragment["score"] == 25  # reads well, but is not a requirement: scores low anyway
    assert entry_from_votes([_answer({COMPLETENESS: 0})], TEXT)["score"] == 0
    assert (
        entry_from_votes([_answer({"clarity": 3})], TEXT)["score"] == 75
    )  # no completeness: no gate


def test_low_levels_state_their_issues_for_built_in_categories_only() -> None:
    entry = entry_from_votes(
        [
            _answer(
                {
                    "clarity": 1,
                    "testability": 2,
                    "atomicity": 0,
                    "style": 2,
                    "rationale": 1,
                    COMPLETENESS: 1,
                    "Necessary": 0,  # an organization's category: no fixed meaning to code
                }
            )
        ],
        TEXT,
        requires=EVERYTHING,
    )
    assert entry["issues"] == [
        "ambiguous",
        "compound",
        "fragment",
        "missing_acceptance_criteria",
        "missing_rationale",
    ]
    assert entry_from_votes([_answer({COMPLETENESS: 0})], TEXT)["issues"] == ["not_a_requirement"]
    assert set(LEVEL_ISSUES) == {
        COMPLETENESS,
        "clarity",
        "testability",
        "atomicity",
        "style",
        "rationale",
    }


def test_confidence_is_how_far_the_two_votes_agree() -> None:
    def vote(level: int, completeness: int = 4, findings=()):  # noqa: ANN001, ANN202
        return _answer({"clarity": level, COMPLETENESS: completeness}, list(findings))

    assert entry_from_votes([vote(3), vote(4)], TEXT)["confidence"] == "high"
    assert entry_from_votes([vote(2), vote(4)], TEXT)["confidence"] == "medium"
    assert entry_from_votes([vote(0), vote(3)], TEXT)["confidence"] == "low"
    # Agreeing levels but different findings: not high.
    assert (
        entry_from_votes([vote(3), vote(3, findings=[("placeholder", "TBD")])], TEXT)["confidence"]
        == "medium"
    )
    # One vote says it is a requirement, the other says it is not: low, whatever the gap.
    assert entry_from_votes([vote(3, 1), vote(3, 2)], TEXT)["confidence"] == "low"


def test_two_votes_are_averaged_and_their_findings_pooled() -> None:
    entry = entry_from_votes(
        [
            _answer({"clarity": 3, COMPLETENESS: 4}, [("placeholder", "TBD")]),
            _answer({"clarity": 2, COMPLETENESS: 4}, [("vague_term", "fast")]),
        ],
        TEXT,
    )
    assert entry["categoryScores"]["clarity"] == 62 and entry["score"] == 62
    assert entry["issues"] == ["placeholder", "vague_term"]


def test_one_usable_vote_is_high_when_clear_medium_when_borderline_and_none_is_no_entry() -> None:
    # One vote: no category near an issue threshold is a high confidence (no single step could change its issues); a borderline one,
    # whose agreement could not be measured, is medium.
    entry = entry_from_votes([None, _answer({"clarity": 4, COMPLETENESS: 4})], TEXT)
    assert entry["score"] == 100 and entry["confidence"] == "high"
    assert entry_from_votes([None, _answer({"clarity": 2, COMPLETENESS: 4})], TEXT)["confidence"] == "medium"
    assert entry_from_votes([None, _answer({})], TEXT) is None
    assert entry_from_votes([], TEXT) is None


def test_an_issue_about_something_missing_comes_from_the_levels_only() -> None:
    # The flip seen on the fixture: same levels, one vote also reports a "missing" finding quoting the whole item. It no longer counts,
    # so the item keeps one issue set and a high confidence.
    whole = [("missing_acceptance_criteria", TEXT), ("missing_rationale", TEXT)]
    levels = {"clarity": 4, "testability": 4, COMPLETENESS: 4}
    entry = entry_from_votes([_answer(levels), _answer(levels, whole)], TEXT, requires=EVERYTHING)
    assert entry["issues"] == [] and entry["confidence"] == "high"
    assert LEVEL_ONLY_ISSUES.isdisjoint(FINDINGS)
    low = entry_from_votes(
        [_answer({"testability": 2, "rationale": 1, COMPLETENESS: 4})], TEXT, requires=EVERYTHING
    )
    assert low["issues"] == ["missing_acceptance_criteria", "missing_rationale"]


def test_without_a_standard_active_voice_and_rationale_are_not_judged() -> None:
    assert builtin_categories() == ("clarity", "testability", "atomicity")
    assert "passive_voice" not in findings_for() and "passive_voice" in findings_for(
        frozenset({"active_voice"})
    )
    answer = _answer(
        {
            "clarity": 4,
            "testability": 4,
            "atomicity": 4,
            "style": 0,
            "rationale": 0,
            COMPLETENESS: 4,
        },
        [("passive_voice", "shall be")],
    )
    entry = entry_from_votes([answer], "The output shall be verified.")
    assert entry["score"] == 100 and entry["issues"] == []
    assert set(entry["categoryScores"]) == {"clarity", "testability", "atomicity", COMPLETENESS}
    # Required by the standard: judged, scored, and its issue raised.
    voiced = entry_from_votes(
        [answer], "The output shall be verified.", requires=frozenset({"active_voice"})
    )
    assert voiced["categoryScores"]["style"] == 0 and voiced["issues"] == ["passive_voice"]
    assert "rationale" not in voiced["categoryScores"]


def test_an_organization_category_named_like_a_built_in_one_is_kept() -> None:
    entry = entry_from_votes([_answer({"style": 2, COMPLETENESS: 4})], TEXT, builtin=False)
    assert entry["categoryScores"]["style"] == 50 and "passive_voice" not in entry["issues"]


# --- levels by position (a fixed category list, in the order the prompt gave it) ---------------------------------------------------

NAMES = ["clarity", "testability", COMPLETENESS]


def test_levels_by_position_map_to_the_names_in_order() -> None:
    assert levels_of({"levels": [4, 2, 3]}, NAMES) == {"clarity": 4, "testability": 2, COMPLETENESS: 3}


@pytest.mark.parametrize(
    "levels",
    [[4, 2], [4, 2, 3, 1], [4, "2", 3], [4, 2, 5], [4, True, 3], "4,2,3", None],
)
def test_levels_by_position_that_do_not_fit_the_names_are_no_answer(levels) -> None:  # noqa: ANN001
    # One level missing or extra and none of them can be trusted to its category: the item is asked again or left unscored.
    assert levels_of({"levels": levels}, NAMES) == {}


def test_the_named_form_is_still_read_with_the_names_given() -> None:
    answer = {"categories": [{"name": "clarity", "level": 3}, {"name": COMPLETENESS, "level": 4}]}
    assert levels_of(answer, NAMES) == {"clarity": 3, COMPLETENESS: 4}


def test_without_names_a_positional_answer_is_not_read() -> None:
    # Only a fixed list gives a position a meaning (an organization's derived categories have none).
    assert levels_of({"levels": [4, 2, 3]}) == {}


def test_a_positional_answer_is_scored_and_voted_like_a_named_one() -> None:
    named = entry_from_votes([_answer({"clarity": 4, "testability": 2, COMPLETENESS: 4})], TEXT)
    positional = entry_from_votes([{"levels": [4, 2, 4], "findings": []}], TEXT, names=NAMES)
    assert positional["score"] == named["score"] and positional["categoryScores"] == named["categoryScores"]
    assert needs_second_vote({"levels": [4, 2]}, names=NAMES)  # unusable: asked again
    assert needs_second_vote({"levels": [4, 4, 4]}, names=NAMES) is False


# -- not applicable / insufficient evidence, and the score computed from the breakdown it shows ------------------------------------------

ORG_NAMES = ["Traceability", "Safety hazard coverage", COMPLETENESS]


def test_not_applicable_is_shown_and_left_out_of_the_score() -> None:
    entry = entry_from_votes([{"levels": [4, -1, 4]}], "x", builtin=False, names=ORG_NAMES)
    assert entry["categoryScores"] == {"Traceability": 100, COMPLETENESS: 100}
    assert entry["categoryStatus"] == {"Safety hazard coverage": "not_applicable"}
    assert entry["score"] == 100  # was 50 when an inapplicable category had to be given a level


def test_insufficient_evidence_is_shown_and_left_out_of_the_score() -> None:
    entry = entry_from_votes([{"levels": [2, -2, 4]}], "x", builtin=False, names=ORG_NAMES)
    assert entry["categoryScores"] == {"Traceability": 50, COMPLETENESS: 100}
    assert entry["categoryStatus"] == {"Safety hazard coverage": "insufficient_evidence"}
    assert entry["score"] == 50


def test_completeness_is_always_judged_a_status_for_it_is_no_answer() -> None:
    assert entry_from_votes([{"levels": [4, 4, -1]}], "x", builtin=False, names=ORG_NAMES) is None
    assert levels_of({"levels": [4, 4, -2]}, ORG_NAMES) == {}
    assert needs_second_vote({"levels": [4, 4, -1]}, builtin=False, names=ORG_NAMES)  # asked again, never scored on it


def test_a_missing_or_out_of_range_answer_is_a_failure_not_a_status() -> None:
    assert levels_of({"levels": [4, -3, 4]}, ORG_NAMES) == {}
    assert levels_of({"levels": [4, 4]}, ORG_NAMES) == {}  # one level short: nothing can be trusted to its category
    assert entry_from_votes([{"levels": [4, None, 4]}], "x", builtin=False, names=ORG_NAMES) is None


def test_an_invented_category_never_counts_when_the_list_is_fixed() -> None:
    named = _answer({"Traceability": 4, "Safety hazard coverage": 4, "Invented": 0, COMPLETENESS: 4})
    entry = entry_from_votes([named], "x", builtin=False, names=ORG_NAMES)
    assert "Invented" not in entry["categoryScores"]
    assert entry["score"] == 100


def test_a_listed_name_is_read_in_the_lists_own_spelling() -> None:
    assert levels_of(_answer({" traceability ": 3, COMPLETENESS: 4}), ORG_NAMES) == {"Traceability": 3, COMPLETENESS: 4}


def test_votes_that_disagree_on_applicability_keep_the_judged_level_at_low_confidence() -> None:
    entry = entry_from_votes([{"levels": [4, 1, 4]}, {"levels": [4, -1, 4]}], "x", builtin=False, names=ORG_NAMES)
    assert entry["categoryScores"]["Safety hazard coverage"] == 25
    assert "categoryStatus" not in entry
    assert entry["confidence"] == "low"


def test_votes_that_disagree_on_why_a_category_was_not_judged_mean_insufficient_evidence() -> None:
    entry = entry_from_votes([{"levels": [4, -1, 4]}, {"levels": [4, -2, 4]}], "x", builtin=False, names=ORG_NAMES)
    assert entry["categoryStatus"] == {"Safety hazard coverage": "insufficient_evidence"}


def test_a_status_never_raises_a_level_issue_or_makes_an_item_borderline() -> None:
    entry = entry_from_votes([_answer({"clarity": -1, "testability": -2, "atomicity": 4, COMPLETENESS: 4})], "x")
    assert entry["issues"] == []
    assert not needs_second_vote(_answer({"clarity": -1, "testability": -2, "atomicity": 4, COMPLETENESS: 4}))


@pytest.mark.parametrize(
    "answers",
    [
        [_answer({"clarity": 4, "testability": 1, "atomicity": 3, COMPLETENESS: 3})],
        [_answer({"clarity": 4, "testability": 1, "atomicity": 4, COMPLETENESS: 4}), _answer({"clarity": 3, "testability": 4, "atomicity": 4, COMPLETENESS: 4})],
        [{"levels": [3, -1, 2]}],
    ],
)
def test_the_score_is_always_the_one_its_breakdown_gives(answers) -> None:
    names = ORG_NAMES if "levels" in answers[0] else None
    entry = entry_from_votes(answers, "x", builtin=names is None, names=names)
    assert entry["score"] == overall_from_scores(entry["categoryScores"])
