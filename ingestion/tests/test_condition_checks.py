"""Step 2 of the KB-conditions plan: one check per condition the knowledge base states for a category (owner decision 2026-12-15).

Each condition learned from the KB (app.kb.conditions) is tested by exactly one check; code guarantees that a condition no valid check covers
is still tested, by a judgment check whose question is the condition itself (nothing invented, nothing lost)."""

from __future__ import annotations

import json

from app.kb.condition_model import Condition, ConditionQuote
from app.kb.profile import Category, KbProfile, category_check_sets, draft_category_checks
from app.leveling.checks.catalog import CATALOG, ItemFacts, run_fact
from app.leveling.checks.model import (
    MAX_CHECKS,
    CheckSpec,
    checks_for_conditions,
    effective_checks,
    normalise_checks,
    unchecked_conditions,
)
from app.prompts import load_prompt
from app.survey._response_schemas import kb_category_checks_schema


def _condition(cid: str, text: str, source: str = "Traceability.pptx") -> Condition:
    return Condition(id=cid, text=text, quotes=[ConditionQuote(quote=text, source=source)])


SOURCE = _condition("c1", "Each requirement refers to its source requirement.")
VERIFY = _condition("c2", "Each requirement names its verification method.", source="Testing.pptx")
UNIQUE = _condition("c3", "Each requirement has a unique identifier.")
TRACEABLE = Category(
    name="Traceable", pass_condition="Traceable to its source", sources=["Traceability.pptx"], conditions=[SOURCE, VERIFY, UNIQUE]
)


class _Drafter:
    def __init__(self, answer: dict[str, list[dict]] | None = None) -> None:
        self.answer = answer or {}
        self.calls: list[list[dict]] = []

    def draft_category_checks(self, categories: list[dict], user_id: str | None = None) -> list[dict]:
        self.calls.append(categories)
        return [{"name": c["name"], "checks": self.answer.get(c["name"], [])} for c in categories]


# -- the check model -----------------------------------------------------------------------------------------------------------------


def test_a_category_may_hold_up_to_ten_checks() -> None:
    assert MAX_CHECKS == 10
    raw = [{"kind": "judgment", "question": f"Q{i}?"} for i in range(14)]
    assert len(normalise_checks(raw)) == 10


def test_a_check_names_the_condition_it_tests_and_one_naming_no_known_condition_is_dropped() -> None:
    raw = [
        {"kind": "code", "code_id": "has_source_reference", "question": "", "covers": "c1"},
        {"kind": "judgment", "code_id": "", "question": "Is a verification method named?", "covers": "c2"},
        {"kind": "judgment", "code_id": "", "question": "Is it nice?", "covers": "c9"},
        {"kind": "judgment", "code_id": "", "question": "Is it nicer?", "covers": ""},
    ]
    checks = normalise_checks(raw, condition_ids={"c1", "c2", "c3"})

    assert [c.condition_id for c in checks] == ["c1", "c2"]
    assert checks[0] == CheckSpec(
        kind="code", code_id="has_source_reference", question=CATALOG["has_source_reference"].question, condition_id="c1"
    )


def test_a_condition_is_tested_by_one_check_only_the_first_is_kept() -> None:
    raw = [
        {"kind": "judgment", "question": "Does it cite where it comes from?", "covers": "c1"},
        {"kind": "code", "code_id": "has_source_reference", "question": "", "covers": "c1"},
    ]
    checks = normalise_checks(raw, condition_ids={"c1"})
    assert len(checks) == 1 and checks[0].kind == "judgment"


def test_the_same_question_may_test_two_different_conditions() -> None:
    raw = [
        {"kind": "code", "code_id": "has_identifier", "question": "", "covers": "c1"},
        {"kind": "code", "code_id": "has_identifier", "question": "", "covers": "c3"},
    ]
    assert [c.condition_id for c in normalise_checks(raw, condition_ids={"c1", "c3"})] == ["c1", "c3"]


def test_an_uncovered_condition_becomes_a_judgment_check_whose_question_is_the_condition() -> None:
    drafted = [CheckSpec(kind="code", code_id="has_identifier", question=CATALOG["has_identifier"].question, condition_id="c3")]

    checks = checks_for_conditions(drafted, [SOURCE, VERIFY, UNIQUE])

    # In the order of the conditions; the drafted check kept; the rest are the condition's own words.
    assert [c.condition_id for c in checks] == ["c1", "c2", "c3"]
    assert checks[0] == CheckSpec(kind="judgment", question=SOURCE.text, condition_id="c1")
    assert checks[1] == CheckSpec(kind="judgment", question=VERIFY.text, condition_id="c2")
    assert checks[2] is drafted[0] or checks[2] == drafted[0]


def test_a_category_over_the_limit_is_cut_and_the_cut_conditions_are_named() -> None:
    many = [_condition(f"c{i}", f"Condition number {i} holds.") for i in range(12)]
    category = Category(name="Big", sources=["a"], conditions=many)

    checks = checks_for_conditions([], many)
    assert len(checks) == MAX_CHECKS
    assert [c.condition_id for c in checks] == [f"c{i}" for i in range(10)]

    cut = unchecked_conditions(category.model_copy(update={"checks": checks}))
    assert [c.id for c in cut] == ["c10", "c11"]


def test_a_category_with_conditions_and_no_drafted_checks_is_judged_by_each_condition() -> None:
    checks = effective_checks([], TRACEABLE.pass_condition, TRACEABLE.name, TRACEABLE.conditions)
    assert [(c.kind, c.question, c.condition_id) for c in checks] == [
        ("judgment", SOURCE.text, "c1"),
        ("judgment", VERIFY.text, "c2"),
        ("judgment", UNIQUE.text, "c3"),
    ]


def test_a_category_without_conditions_is_still_judged_by_its_pass_condition() -> None:
    assert effective_checks([], "One reading only", "Clear") == [CheckSpec(kind="judgment", question="One reading only")]


# -- drafting in the profile build ---------------------------------------------------------------------------------------------------


def test_drafting_sends_each_condition_with_its_quotes_and_sources() -> None:
    client = _Drafter()
    draft_category_checks([TRACEABLE], client)

    sent = client.calls[0][0]
    assert sent["name"] == "Traceable"
    assert sent["conditions"][1] == {
        "id": "c2",
        "text": VERIFY.text,
        "quotes": [{"quote": VERIFY.text, "source": "Testing.pptx"}],
    }


def test_drafted_checks_cover_every_condition_once_as_model_questions_with_the_condition_filling_the_gaps() -> None:
    client = _Drafter(
        {
            "Traceable": [
                {"kind": "code", "code_id": "has_source_reference", "question": "", "covers": "c1"},
                {"kind": "judgment", "code_id": "", "question": "Does it say where it comes from?", "covers": "c1"},
                {"kind": "judgment", "code_id": "", "question": "Is it nice?", "covers": "c7"},
            ]
        }
    )
    out, ok = draft_category_checks([TRACEABLE], client)

    assert ok
    checks = out[0].checks
    assert [(c.kind, c.condition_id) for c in checks] == [("judgment", "c1"), ("judgment", "c2"), ("judgment", "c3")]
    assert checks[0].question == CATALOG["has_source_reference"].question
    assert checks[1].question == VERIFY.text and checks[2].question == UNIQUE.text


def test_a_changed_condition_redrafts_the_checks_and_an_unchanged_one_reuses_them() -> None:
    first, _ = draft_category_checks([TRACEABLE], _Drafter({"Traceable": []}))
    previous = KbProfile(version="v", built_with="m", categories=first)

    same = _Drafter()
    draft_category_checks([TRACEABLE], same, previous=previous)
    assert same.calls == []

    reworded = _condition("c4", "Each requirement names its verification method and its test level.", source="Testing.pptx")
    changed = TRACEABLE.model_copy(update={"conditions": [SOURCE, reworded, UNIQUE]})
    again = _Drafter()
    out, _ = draft_category_checks([changed], again, previous=previous)
    assert len(again.calls) == 1
    assert [c.condition_id for c in out[0].checks] == ["c1", "c4", "c3"]


def test_the_check_sets_graded_carry_one_check_per_condition() -> None:
    profile = KbProfile(version="v", built_with="m", categories=[TRACEABLE])
    (only,) = category_check_sets(profile)
    assert [c.condition_id for c in only.checks] == ["c1", "c2", "c3"]


def test_the_drafting_prompt_asks_for_one_condition_per_check_and_the_schema_carries_covers() -> None:
    prompt = load_prompt("draft_category_checks")
    assert "covers" in prompt and "one condition" in prompt.casefold()
    check = kb_category_checks_schema()["schema"]["properties"]["categories"]["items"]["properties"]["checks"]["items"]
    assert "covers" in check["required"]


def test_the_client_passes_covers_through() -> None:
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient

    answer = {"categories": [{"name": "Traceable", "checks": [{"kind": "judgment", "question": "Q?", "covers": "c1"}]}]}
    client = OrchestratorLlmClient.__new__(OrchestratorLlmClient)
    client._chat_json = lambda call, params, user_id=None: answer  # type: ignore[method-assign]
    client._params = lambda **kw: kw  # type: ignore[method-assign]

    out = client.draft_category_checks([{"name": "Traceable", "conditions": []}])
    assert out == [{"name": "Traceable", "checks": [{"kind": "judgment", "question": "Q?", "covers": "c1"}]}]
    assert json.dumps(out)  # serialisable as sent back


# -- the verification-link fact ------------------------------------------------------------------------------------------------------


def test_a_verification_link_passes_with_its_test_case_ids() -> None:
    result = run_fact("has_verification_link", ItemFacts(text="x", in_ado=True, tested_by=("TC-12", "TC-40")))
    assert (result.verdict, result.evidence) == ("pass", "TC-12, TC-40")


def test_an_item_in_ado_without_a_test_case_fails_the_verification_link() -> None:
    assert run_fact("has_verification_link", ItemFacts(text="x", in_ado=True)).verdict == "fail"


def test_a_new_item_waits_for_ado_before_its_verification_link_is_judged() -> None:
    assert run_fact("has_verification_link", ItemFacts(text="x")).verdict == "pending_ado"
