"""A question that asks for several things passes only when every one is shown (owner finding 2026-12-17).

"Does it record its rationale and source?" was answered "yes" with one quote, "(derived from SYS-REQ-12)": a source, no rationale, and
Necessary? went from 0% to 100%. One quote of at most 20 words cannot show two separate things, so the grader now lists each thing the
question asks for with its own quote ("parts"); a "yes" with a part it found no words for is a "no", and a part quoting words the item
and its relatives do not contain makes the answer "uncertain"."""

from __future__ import annotations

import json

import httpx

from app.leveling.checks.grading import CategoryCheckSet, grade_item, plan_item
from app.leveling.checks.model import CheckSpec
from app.survey.orchestrator_llm_client import OrchestratorLlmClient

TEXT = "The unit shall accept an input voltage from 18 V to 32 V DC (derived from SYS-REQ-12)."
QUESTION = "Does it record its rationale and source?"
SETS = [CategoryCheckSet("Necessary?", (CheckSpec(question=QUESTION),))]


def _grade(answer: dict):
    plan = plan_item(SETS)
    return grade_item(SETS, plan, {plan.asked["0.0"]: answer}, TEXT)


def test_a_yes_missing_the_words_for_one_part_is_a_no() -> None:
    grade = _grade({"answer": "yes", "quote": "derived from SYS-REQ-12", "parts": [
        {"asks": "source", "quote": "derived from SYS-REQ-12"}, {"asks": "rationale", "quote": ""}]})
    [check] = grade.checks
    assert check.verdict == "fail" and grade.category_scores == {"Necessary?": 0}


def test_a_yes_showing_every_part_passes_with_all_its_words() -> None:
    text = "The unit shall accept 18 V to 32 V DC, because the vehicle bus varies (derived from SYS-REQ-12)."
    plan = plan_item(SETS)
    grade = grade_item(SETS, plan, {plan.asked["0.0"]: {"answer": "yes", "quote": "", "parts": [
        {"asks": "source", "quote": "derived from SYS-REQ-12"}, {"asks": "rationale", "quote": "because the vehicle bus varies"}]}}, text)
    [check] = grade.checks
    assert check.verdict == "pass" and "derived from SYS-REQ-12" in check.evidence and "because the vehicle bus varies" in check.evidence


def test_a_part_quoting_words_the_item_does_not_contain_makes_the_yes_uncertain() -> None:
    grade = _grade({"answer": "yes", "quote": "", "parts": [
        {"asks": "source", "quote": "derived from SYS-REQ-12"}, {"asks": "rationale", "quote": "because the bus varies"}]})
    assert grade.checks[0].verdict == "uncertain"


def test_an_answer_without_parts_keeps_the_one_quote_rule() -> None:
    assert _grade({"answer": "yes", "quote": "derived from SYS-REQ-12"}).checks[0].verdict == "pass"


def test_a_no_is_kept_whatever_its_parts() -> None:
    assert _grade({"answer": "no", "quote": "", "parts": [{"asks": "rationale", "quote": ""}]}).checks[0].verdict == "fail"


def test_the_client_passes_each_part_through() -> None:
    answer = {"items": [{"id": "r1", "answers": [{"id": "q1", "answer": "yes", "quote": "x", "parts": [
        {"asks": "source", "quote": "x"}, {"asks": "rationale", "quote": ""}, "junk"]}]}]}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"content": json.dumps(answer)})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    out = client.judge_requirement_checks({"r1": {"text": "x", "questions": {"q1": QUESTION}}})
    assert out["r1"]["q1"]["parts"] == [{"asks": "source", "quote": "x"}, {"asks": "rationale", "quote": ""}]
