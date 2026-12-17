"""Rubric categories as fixed checks (grading redesign P1, owner request 2026-12-15).

The knowledge base's own good/bad examples and stated weights are kept (never invented), every category gets 1-5 checks drafted once per
build and kept across rebuilds, the built-in rubric has hand-written ones, and a KB admin's edit of a category's checks or weight holds."""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest

from app.kb.default_rubric import default_profile
from app.kb.profile import Category, KbProfile, build_profile, draft_category_checks
from app.kb.rubric import (
    RubricOverrides,
    apply_overrides,
    rubric_version,
    rubric_view,
    validate_overrides,
)
from app.leveling.checks.catalog import CATALOG
from app.leveling.checks.model import MAX_CHECKS, CheckSpec, effective_checks, normalise_checks


class _Client:
    """Each window states one category per `CAT: name | condition | good | bad | weight` line (empty fields allowed); answers
    depend only on the text, so runs agree unless a line carries `@run<n>` (then only that run sees its weight)."""

    def __init__(self, drafts: dict[str, list[dict]] | None = None, fail_draft: bool = False) -> None:
        self.drafts = drafts if drafts is not None else {}
        self.fail_draft = fail_draft
        self.draft_calls: list[list[str]] = []
        self._calls = 0

    def judge_kb_document_relevance(self, name: str, excerpt: str, user_id: str | None = None) -> dict:
        return {"relevant": True, "reason": "about requirements"}

    def extract_kb_document_profile(self, name: str, window_text: str, user_id: str | None = None) -> dict:
        run = self._calls % 3  # one window per document here: calls come run by run
        self._calls += 1
        categories = []
        for line in window_text.splitlines():
            if not line.startswith("CAT:"):
                continue
            name_, cond, good, bad, weight = (p.strip() for p in line[4:].split("|"))
            stated = None
            if weight:
                value, _, only = weight.partition("@run")
                stated = float(value) if not only or int(only) == run else None
            categories.append(
                {
                    "name": name_,
                    "pass_condition": cond,
                    "good_examples": [good] if good else [],
                    "bad_examples": [bad] if bad else [],
                    "weight": stated,
                }
            )
        return {"categories": categories, "type_definitions": [], "rules": [], "glossary": [], "obligation_forms": []}

    def draft_category_checks(self, categories: list[dict], user_id: str | None = None) -> list[dict]:
        self.draft_calls.append([c["name"] for c in categories])
        if self.fail_draft:
            raise RuntimeError("400 status code (no body)")
        return [{"name": c["name"], "checks": self.drafts.get(c["name"], [])} for c in categories]


DOC = {
    "Guide.pptx": "CAT: Traceable | Derived from a system requirement | The FCU shall log faults (derived from SYS-12) | The FCU shall log faults | 20\n"
    "CAT: Feasible | Engineering analysis shows it can be built | | | \n"
}
DRAFTS = {
    "Traceable": [{"kind": "code", "code_id": "has_source_reference", "question": ""}],
    "Feasible": [{"kind": "reviewer", "code_id": "", "question": "An engineer confirms it can be built."}],
}


def test_examples_and_a_stated_weight_are_kept_through_the_build() -> None:
    profile = build_profile(DOC, _Client(DRAFTS), model="m1")
    traceable = next(c for c in profile.categories if c.name == "Traceable")

    assert traceable.good_examples == ["The FCU shall log faults (derived from SYS-12)"]
    assert traceable.bad_examples == ["The FCU shall log faults"]
    assert traceable.weight == 20
    assert next(c for c in profile.categories if c.name == "Feasible").weight is None


def test_a_weight_only_one_of_three_runs_stated_is_not_kept() -> None:
    docs = {"Guide.pptx": "CAT: Traceable | Derived from a system requirement | | | 20@run1\n"}
    profile = build_profile(docs, _Client(DRAFTS), model="m1")
    assert profile.categories[0].weight is None


def test_every_category_gets_its_checks_drafted_once_and_validated() -> None:
    client = _Client(DRAFTS)
    profile = build_profile(DOC, client, model="m1")

    by_name = {c.name: c for c in profile.categories}
    # Every check is a model question (owner rule, 2026-12-16): a code answer asks its catalog question, a reviewer answer its words.
    assert by_name["Traceable"].checks == [CheckSpec(question=CATALOG["has_source_reference"].question)]
    assert by_name["Feasible"].checks == [CheckSpec(question="An engineer confirms it can be built.")]
    assert len(client.draft_calls) == 1
    assert not profile.degraded


def test_a_rebuild_keeps_the_checks_of_an_unchanged_category_and_drafts_only_a_changed_one() -> None:
    first = build_profile(DOC, _Client(DRAFTS), model="m1")
    changed = {"Guide.pptx": DOC["Guide.pptx"].replace("can be built", "can be built and tested")}
    client = _Client({**DRAFTS, "Feasible": [{"kind": "judgment", "code_id": "", "question": "Is it buildable?"}]})

    second = build_profile(changed, client, model="m1", previous=first)

    assert client.draft_calls == [["Feasible"]]
    assert next(c for c in second.categories if c.name == "Traceable").checks == first.categories[0].checks


def test_a_failed_drafting_call_leaves_the_pass_condition_as_the_check_and_is_not_stored() -> None:
    profile = build_profile(DOC, _Client(fail_draft=True), model="m1")

    assert profile.degraded
    feasible = next(c for c in profile.categories if c.name == "Feasible")
    assert feasible.checks == []
    assert effective_checks(feasible.checks, feasible.pass_condition, feasible.name) == [
        CheckSpec(kind="judgment", question="Engineering analysis shows it can be built")
    ]


def test_unknown_catalog_ids_kinds_and_duplicates_in_an_answer_are_dropped() -> None:
    raw = [
        {"kind": "code", "code_id": "made_up", "question": ""},
        {"kind": "code", "code_id": "no_placeholder", "question": "anything"},
        {"kind": "code", "code_id": "no_placeholder", "question": ""},
        {"kind": "vote", "question": "?"},
        {"kind": "judgment", "question": "  Is it   one need? "},
        {"kind": "judgment", "question": ""},
    ] + [{"kind": "judgment", "question": f"Q{i}?"} for i in range(9)]
    checks = normalise_checks(raw)

    assert checks[0] == CheckSpec(kind="code", code_id="no_placeholder", question=CATALOG["no_placeholder"].question)
    assert checks[1] == CheckSpec(kind="judgment", question="Is it one need?")
    assert len(checks) == MAX_CHECKS


def test_a_client_without_drafting_leaves_categories_without_checks_and_the_build_whole() -> None:
    categories = [Category(name="Clear", pass_condition="One reading", sources=["a"])]
    out, ok = draft_category_checks(categories, object())
    assert ok and out[0].checks == []


def test_the_built_in_rubric_has_hand_written_model_questions() -> None:
    profile = default_profile()
    for category in profile.categories:
        assert 1 <= len(category.checks) <= 5, category.name
        assert {check.kind for check in category.checks} == {"judgment"}, category.name
    traceable = next(c for c in profile.categories if c.name == "Traceable")
    assert {c.question for c in traceable.checks} == {CATALOG["has_source_reference"].question, CATALOG["has_identifier"].question}
    consistent = next(c for c in profile.categories if c.name == "Consistent").checks
    assert "parent and child" in consistent[0].question


def _base() -> KbProfile:
    return KbProfile(
        version="v1",
        built_with="m1",
        categories=[
            Category(
                name="Traceable",
                pass_condition="Derived from a system requirement",
                sources=["Guide.pptx"],
                merged_from=["Traceable"],
                checks=[CheckSpec(kind="code", code_id="has_source_reference", question="q")],
            )
        ],
    )


def test_an_admin_edit_of_checks_and_weight_holds_and_changes_the_rubric_version() -> None:
    overrides = validate_overrides(
        [
            {
                "name": "Traceable",
                "pass_condition": "Derived from a system requirement",
                "checks": [
                    {"kind": "code", "codeId": "has_identifier", "question": ""},
                    {"kind": "judgment", "question": "Does it name its parent system requirement?"},
                ],
                "weight": 30,
            }
        ],
        [],
    )
    effective = apply_overrides(_base(), overrides)

    category = effective.categories[0]
    assert [c.question for c in category.checks] == [
        CATALOG["has_identifier"].question,
        "Does it name its parent system requirement?",
    ]
    assert category.weight == 30
    assert effective.version != apply_overrides(_base(), RubricOverrides()).version
    assert rubric_version("v1", overrides) != rubric_version(
        "v1", validate_overrides([{"name": "Traceable", "pass_condition": "Derived from a system requirement"}], [])
    )
    view = rubric_view(effective, _base(), overrides)["categories"][0]
    assert view["checksDrafted"] is True and "weight" not in view  # an admin's weight is kept in the pin, never shown or used
    assert view["checks"][0] == {"kind": "judgment", "question": CATALOG["has_identifier"].question, "conditionId": None}


def test_pinning_a_new_pass_condition_without_checks_judges_by_that_condition() -> None:
    overrides = validate_overrides([{"name": "Traceable", "pass_condition": "Names its source document"}], [])
    category = apply_overrides(_base(), overrides).categories[0]
    assert category.checks == []
    view = rubric_view(apply_overrides(_base(), overrides), _base(), overrides)["categories"][0]
    assert view["checks"] == [{"kind": "judgment", "question": "Names its source document", "conditionId": None}]
    assert view["checksDrafted"] is False


@pytest.mark.parametrize(
    "pin",
    [
        {"name": "A", "pass_condition": "a", "checks": []},
        {"name": "A", "pass_condition": "a", "checks": [{"kind": "code", "codeId": "made_up", "question": ""}]},
        {"name": "A", "pass_condition": "a", "checks": "nope"},
        {"name": "A", "pass_condition": "a", "weight": -1},
        {"name": "A", "pass_condition": "a", "weight": float("nan")},
    ],
)
def test_an_invalid_check_list_or_weight_is_refused_with_the_reason(pin: dict) -> None:
    with pytest.raises(ValueError):
        validate_overrides([pin], [])


def test_the_client_keeps_only_examples_and_weights_the_window_states() -> None:
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient
    from tests.test_orchestrator_llm_client import _mock_transport

    window = "Traceable (weight 20%): derived from a system requirement. Good: The FCU shall log faults (SYS-12)."
    answer = {
        "categories": [
            {
                "name": "Traceable",
                "pass_condition": "derived from a system requirement",
                "good_examples": ["The FCU shall  log faults (SYS-12)", "An example the model made up"],
                "bad_examples": [],
                "weight": 20,
            },
            {"name": "Clear", "pass_condition": "", "good_examples": [], "bad_examples": [], "weight": 35},
        ],
        "type_definitions": [],
        "rules": [],
        "glossary": [],
        "obligation_forms": [],
    }
    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="test-bearer")
    client._transport = _mock_transport({"content": json.dumps(answer)})

    result = client.extract_kb_document_profile("Guide.pptx", window)

    assert result["categories"][0]["good_examples"] == ["The FCU shall log faults (SYS-12)"]
    assert result["categories"][0]["weight"] == 20
    assert result["categories"][1]["weight"] is None  # 35 is not in the window


def test_the_client_drafts_checks_and_rejects_an_answer_without_a_list() -> None:
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient
    from tests.test_orchestrator_llm_client import _mock_transport

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="test-bearer")
    client._transport = _mock_transport(
        {"content": json.dumps({"categories": [{"name": "Clear", "checks": [{"kind": "judgment", "code_id": "", "question": "One reading?"}]}, {"name": ""}]})}
    )
    assert client.draft_category_checks([{"name": "Clear"}], []) == [
        {"name": "Clear", "checks": [{"kind": "judgment", "code_id": "", "question": "One reading?"}]}
    ]
    client._transport = _mock_transport({"content": json.dumps({"nope": 1})})
    with pytest.raises(ValueError):
        client.draft_category_checks([{"name": "Clear"}])


def test_the_organisations_categories_in_a_users_rubric_view_say_how_they_are_judged() -> None:
    from app.main import _rubric_view_with_org

    org = default_profile()
    with patch("app.main._kb_profile_store") as store:
        store.get.return_value = None
        store.get_overrides.return_value = RubricOverrides()
        view = _rubric_view_with_org("u1", (org, RubricOverrides()))
    traceable = next(c for c in view["organisation"]["categories"] if c["name"] == "Traceable")
    assert [c["question"] for c in traceable["checks"]] == [CATALOG["has_source_reference"].question, CATALOG["has_identifier"].question]
    assert {c["kind"] for c in traceable["checks"]} == {"judgment"}
    assert traceable["checksDrafted"] is True and "weight" not in traceable
