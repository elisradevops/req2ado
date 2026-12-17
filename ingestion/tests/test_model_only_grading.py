"""Grading is purely the AI model's job (owner rule, 2026-12-16).

1. Ingest the KB files. 2. Use them as the base context for grading. 3. The model grades each item from the item and its parents/children.
No reviewer, no waiting on Azure DevOps, no grading by code rules: every KB condition is a question the model answers. Rubrics built
before this (with code or reviewer checks) are read as model questions."""

from __future__ import annotations

import json

import httpx

from app.kb.condition_model import Condition, ConditionQuote
from app.kb.default_rubric import default_profile
from app.kb.profile import Category, draft_category_checks
from app.leveling.checks import grading
from app.leveling.checks.catalog import CATALOG
from app.leveling.checks.grading import CategoryCheckSet, grade_item, plan_item
from app.leveling.checks.model import CheckSpec, normalise_checks
from app.leveling.score_levels import CATEGORY_STATUSES
from app.prompts import load_prompt
from app.prompts.assembly import block_text
from app.survey._response_schemas import kb_category_checks_schema
from app.survey.orchestrator_llm_client import OrchestratorLlmClient

TEXT = "The PSU shall deliver 28 V within 2 s."
READS_ONE_WAY = CheckSpec(kind="judgment", question="Can it be read only one way?")


# -- every check is a model question ---------------------------------------------------------------------------------------------------


def test_a_stored_code_check_is_read_as_the_model_question_it_asked() -> None:
    check = CheckSpec.model_validate({"kind": "code", "code_id": "has_identifier", "question": "", "condition_id": "c1"})
    assert check.kind == "judgment"
    assert check.question == CATALOG["has_identifier"].question
    assert "code_id" not in check.model_dump()
    assert check.condition_id == "c1"


def test_a_stored_reviewer_check_is_read_as_a_model_question() -> None:
    check = CheckSpec.model_validate({"kind": "reviewer", "question": "It agrees with the related requirements."})
    assert check.kind == "judgment"
    assert check.question == "It agrees with the related requirements."


def test_a_drafted_answer_with_code_or_reviewer_kinds_becomes_model_questions() -> None:
    checks = normalise_checks(
        [
            {"kind": "code", "code_id": "has_source_reference", "question": "", "covers": "c1"},
            {"kind": "reviewer", "code_id": "", "question": "Is it feasible?", "covers": "c2"},
        ],
        condition_ids={"c1", "c2"},
    )
    assert [(c.kind, c.condition_id) for c in checks] == [("judgment", "c1"), ("judgment", "c2")]
    assert checks[0].question == CATALOG["has_source_reference"].question


def test_the_built_in_rubric_asks_the_model_every_check() -> None:
    kinds = {check.kind for category in default_profile().categories for check in category.checks}
    assert kinds == {"judgment"}


def test_every_check_is_asked_and_code_decides_nothing() -> None:
    sets = [
        CategoryCheckSet("Traceable", (CheckSpec(kind="code", code_id="has_identifier", question=""),)),
        CategoryCheckSet("Feasible", (CheckSpec(kind="reviewer", question="Can it be built?"),)),
        CategoryCheckSet("Clear", (READS_ONE_WAY,)),
    ]
    plan = plan_item(sets)
    assert set(plan.asked) == {"0.0", "1.0", "2.0"}
    assert sorted(plan.questions.values()) == sorted([CATALOG["has_identifier"].question, "Can it be built?", "Can it be read only one way?"])


def test_there_is_no_reviewer_or_pending_in_azure_devops_status() -> None:
    assert CATEGORY_STATUSES == {"not_applicable", "insufficient_evidence"}
    assert not hasattr(grading, "REVIEWER") and not hasattr(grading, "PENDING_ADO") and not hasattr(grading, "REVIEWER_CONFIRMS")


def test_unanswered_questions_leave_the_category_unassessed_never_reviewer_or_pending() -> None:
    sets = [CategoryCheckSet("Verified", (CheckSpec(kind="judgment", question="Is it tested by a Test Case?"),))]
    grade = grade_item(sets, plan_item(sets), {}, TEXT)
    assert grade.category_scores == {} and grade.category_status == {}
    assert grade.checks[0].verdict == "unanswered"


def test_code_states_no_issue_of_its_own() -> None:
    sets = [CategoryCheckSet("Unambiguous", (CheckSpec(kind="code", code_id="no_vague_terms", question=""),))]
    plan = plan_item(sets)
    grade = grade_item(sets, plan, {plan.asked["0.0"]: {"answer": "no", "quote": "within 2 s"}}, TEXT)
    assert grade.category_scores == {"Unambiguous": 0} and grade.failed_categories == ["Unambiguous"]
    assert grade.issues == set()


# -- the item is judged with its parents and children ----------------------------------------------------------------------------------


def test_a_yes_may_quote_the_items_parents_or_children() -> None:
    sets = [CategoryCheckSet("Traceable", (CheckSpec(kind="judgment", question="Does it trace to its parent?"),))]
    plan = plan_item(sets)
    relatives = {"parents": [{"type": "Feature", "title": "Power supply", "text": "SYS-REQ-12 Power"}], "children": []}
    grade = grade_item(sets, plan, {plan.asked["0.0"]: {"answer": "yes", "quote": "SYS-REQ-12"}}, TEXT, relatives)
    assert grade.category_scores == {"Traceable": 100}
    assert grade.checks[0].evidence == "SYS-REQ-12"


def _client(handler) -> OrchestratorLlmClient:
    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="test-bearer")
    client._transport = httpx.MockTransport(handler)
    return client


def test_each_item_is_sent_to_the_model_with_its_parents_and_children() -> None:
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        if 'yes/no "questions"' in messages[0]["content"]:
            sent.append(payload)
            answers = {k: {"answers": [{"id": q, "answer": "yes", "quote": "28 V"} for q in v["questions"]]} for k, v in payload.items()}
            return httpx.Response(200, json={"content": json.dumps(answers)})
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4], "findings": []} for k in payload})})

    client = _client(handler)
    client.category_checks = [CategoryCheckSet("Clear", (READS_ONE_WAY,))]
    relatives = {
        "parents": [{"type": "Feature", "title": "Power", "text": "The power feature."}],
        "children": [{"type": "Requirement", "title": "Ripple", "text": "Ripple below 50 mV."}],
    }
    entry = client.score_requirements_for_document(
        {"n0": TEXT}, category_checklist=["Clear"], item_relatives={"n0": relatives}
    )["n0"]

    assert sent[0]["n0"]["text"] == TEXT
    assert sent[0]["n0"]["parents"] == relatives["parents"]
    assert sent[0]["n0"]["children"] == relatives["children"]
    assert entry["categoryScores"]["Clear"] == 100


def test_an_item_without_relatives_is_sent_with_empty_lists() -> None:
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        if 'yes/no "questions"' in messages[0]["content"]:
            sent.append(payload)
            return httpx.Response(200, json={"content": json.dumps({k: {"answers": []} for k in payload})})
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4], "findings": []} for k in payload})})

    client = _client(handler)
    client.category_checks = [CategoryCheckSet("Clear", (READS_ONE_WAY,))]
    client.score_requirements_for_document({"n0": TEXT}, category_checklist=["Clear"])
    assert sent[0]["n0"]["parents"] == [] and sent[0]["n0"]["children"] == []


def test_the_judge_prompt_reads_parents_and_children_as_context() -> None:
    prompt = load_prompt("judge_requirement_checks")
    assert '"parents"' in prompt and '"children"' in prompt


def test_the_tree_gives_each_requirement_its_ancestors_and_its_children() -> None:
    from app.leveling.scoring import item_relatives
    from app.workitem.model import WorkItemType
    from tests.test_scoring import _requirement_node

    epic = _requirement_node("e", "Epic text")
    epic.type, epic.title = WorkItemType.EPIC, "Power"
    feature = _requirement_node("f", "Feature text")
    feature.type, feature.title, feature.parent_local_id = WorkItemType.FEATURE, "Supply", "e"
    req = _requirement_node("r", TEXT)
    req.parent_local_id = "f"
    child = _requirement_node("c", "Ripple below 50 mV.")
    child.parent_local_id = "r"

    relatives = item_relatives([epic, feature, req, child])

    assert [p["title"] for p in relatives["r"]["parents"]] == ["Supply", "Power"]  # nearest first
    assert relatives["r"]["parents"][0] == {"type": "Feature", "title": "Supply", "text": "Feature text"}
    assert relatives["r"]["children"] == [{"type": "Requirement", "title": "c", "text": "Ripple below 50 mV."}]
    assert relatives["c"]["parents"][0]["title"] == "r"


def test_the_scoring_step_passes_each_items_relatives() -> None:
    from app.leveling.scoring import _apply_quality_scores
    from tests.test_scoring import _requirement_node

    seen: dict = {}

    class _ChecksClient:
        category_checks = [CategoryCheckSet("Clear", (READS_ONE_WAY,))]

        def score_requirements_for_document(self, descriptions, criteria=None, kb=None, checklist=None, user_id=None, item_relatives=None):
            seen.setdefault("relatives", item_relatives)
            return {k: {"score": 100, "issues": [], "categoryScores": {"Clear": 100}, "checks": [], "confidence": "high"} for k in descriptions}

    node = _requirement_node("a", TEXT)
    relatives = {"a": {"parents": [{"type": "Feature", "title": "F", "text": "x"}], "children": []}}
    _apply_quality_scores([node], _ChecksClient(), [], "", category_checklist=["Clear"], relatives=relatives)
    assert seen["relatives"]["a"] == relatives["a"]


def test_a_rescore_sends_the_items_relatives() -> None:
    from app.leveling.scoring import score_single_requirement_text

    seen: dict = {}

    class _Client:
        def score_requirements_for_document(self, descriptions, criteria=None, kb=None, checklist=None, user_id=None, **kwargs):
            seen.update(kwargs)
            return {k: {"score": 50, "issues": [], "categoryScores": {"Clear": 50}, "confidence": "high"} for k in descriptions}

    relatives = {"parents": [{"type": "Feature", "title": "F", "text": "x"}], "children": []}
    score_single_requirement_text(TEXT, _Client(), None, None, None, relatives=relatives)
    assert list(seen["item_relatives"].values()) == [relatives]


# -- drafting writes model questions only -----------------------------------------------------------------------------------------------


def test_the_drafting_prompt_offers_no_reviewer_and_no_code_checks() -> None:
    prompt = load_prompt("draft_category_checks")
    assert "reviewer" not in prompt.casefold()
    assert "catalog" not in prompt.casefold()
    assert '"kind": "judgment"' in prompt


def test_the_drafting_schema_allows_only_model_questions() -> None:
    check = kb_category_checks_schema()["schema"]["properties"]["categories"]["items"]["properties"]["checks"]["items"]
    assert check["properties"]["kind"]["enum"] == ["judgment"]
    assert "code_id" not in check["properties"]


def test_drafting_sends_no_catalog_and_stores_model_questions_only() -> None:
    seen: dict = {}

    class _Client:
        def draft_category_checks(self, categories, user_id=None):
            seen["categories"] = categories
            return [
                {
                    "name": "Traceable",
                    "checks": [
                        {"kind": "code", "code_id": "has_source_reference", "question": "", "covers": "c1"},
                        {"kind": "reviewer", "question": "Is it tested?", "covers": "c2"},
                    ],
                }
            ]

    conditions = [
        Condition(id="c1", text="It refers to its source.", quotes=[ConditionQuote(quote="It refers to its source.", source="a.pptx")]),
        Condition(id="c2", text="It is tested.", quotes=[ConditionQuote(quote="It is tested.", source="b.pptx")]),
    ]
    out, ok = draft_category_checks([Category(name="Traceable", sources=["a.pptx", "b.pptx"], conditions=conditions)], _Client())

    assert ok
    assert "catalog" not in seen
    assert [(c.kind, c.condition_id) for c in out[0].checks] == [("judgment", "c1"), ("judgment", "c2")]


# -- a batch answered "no" to everything is not trusted (finding 2026-12-17) ----------------------------------------------------------------


class _MemoryCache:
    def __init__(self) -> None:
        self.store: dict = {}

    def get(self, key):  # noqa: ANN001, ANN201
        return self.store.get(key)

    def set(self, key, value):  # noqa: ANN001, ANN201
        self.store[key] = value


def _items(count: int = 2, questions: int = 10) -> dict[str, dict]:
    return {f"n{i}": {"text": f"{TEXT} ({i})", "parents": [], "children": [], "questions": {f"q{k}": f"Question {k}?" for k in range(questions)}} for i in range(count)}


def _judge_handler(batch_answer: str, calls: list[int], single_answer: str = "yes"):  # noqa: ANN202
    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        calls.append(len(payload))
        answer = batch_answer if len(payload) > 1 else single_answer
        answers = {k: {"answers": [{"id": q, "answer": answer, "quote": "28 V" if answer == "yes" else ""} for q in v["questions"]]} for k, v in payload.items()}
        return httpx.Response(200, json={"content": json.dumps(answers)})

    return handler


def test_an_item_a_batch_answered_no_to_everything_is_asked_again_on_its_own() -> None:
    calls: list[int] = []
    client = _client(_judge_handler("no", calls))
    result = client.judge_requirement_checks(_items(), None, user_id="u")
    assert calls == [2, 1, 1]  # the batch, then each item alone
    assert all(a["answer"] == "yes" for answers in result.values() for a in answers.values())


def test_an_answer_with_no_yes_at_all_is_not_remembered_and_a_good_one_is() -> None:
    cache = _MemoryCache()
    calls: list[int] = []
    client = _client(_judge_handler("no", calls, single_answer="no"))
    client._cache = cache  # type: ignore[assignment]
    client.judge_requirement_checks(_items(), None, user_id="u")  # said no to everything even alone: asked again, not remembered
    assert cache.store == {}
    good = _client(_judge_handler("no", calls))
    good._cache = cache  # type: ignore[assignment]
    good.judge_requirement_checks(_items(), None, user_id="u")  # the items' own answers are good: remembered
    assert len(cache.store) == 2


def test_a_batch_with_some_yes_is_trusted_as_it_is() -> None:
    calls: list[int] = []
    client = _client(_judge_handler("yes", calls))
    client.judge_requirement_checks(_items(), None, user_id="u")
    assert calls == [2]


def test_a_second_look_that_fails_leaves_the_first_answer() -> None:
    calls: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        payload = json.loads(block_text(json.loads(request.content)["messages"][1]["content"]))
        calls.append(len(payload))
        if len(payload) == 1:
            return httpx.Response(500, text="down")
        return httpx.Response(200, json={"content": json.dumps({k: {"answers": [{"id": q, "answer": "no", "quote": ""} for q in v["questions"]]} for k, v in payload.items()})})

    result = _client(handler).judge_requirement_checks(_items(), None, user_id="u")
    assert all(a["answer"] == "no" for answers in result.values() for a in answers.values())
