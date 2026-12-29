"""A question that asks for several things passes only when every one is shown (owner finding 2026-12-17).

"Does it record its rationale and source?" was answered "yes" with one quote, "(derived from SYS-REQ-12)": a source, no rationale, and
Necessary? went from 0% to 100%. One quote of at most 20 words cannot show two separate things, so the grader now lists each thing the
question asks for with its own quote ("parts"); a "yes" with a part it found no words for is a "no", and a part quoting words the item
and its relatives do not contain makes the answer "uncertain"."""

from __future__ import annotations

import json

import httpx
import pytest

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
    assert out["r1"]["q1"]["parts"] == [{"asks": "source", "quote": "x", "needed": True}, {"asks": "rationale", "quote": "", "needed": True}]


# --- "needed" parts (owner finding 2026-12-17): "where needed" / "applicable" conditions -------------------------------------------------
# Prompt v4 made every part mandatory, so a mass limit failed "trigger, response, conditions, thresholds, exceptions present where needed"
# with every quote empty. A part the condition's own qualifier leaves out for this item is flagged "needed": false by the model; grading
# judges the answer by the needed parts only, and keeps the parts so the screen can say what is shown and what is missing.

MASS = "Total dry mass of the Line Replaceable Unit shall not exceed 14.5 kg."
WHERE_NEEDED = "Does it state trigger, response, conditions, thresholds and exceptions where needed?"
MASS_SETS = [CategoryCheckSet("Complete?", (CheckSpec(question=WHERE_NEEDED),))]


def _grade_mass(answer: dict):
    plan = plan_item(MASS_SETS)
    return grade_item(MASS_SETS, plan, {plan.asked["0.0"]: answer}, MASS)


def _part(asks: str, quote: str = "", needed: bool = True) -> dict:
    return {"asks": asks, "quote": quote, "needed": needed}


def test_a_no_whose_empty_parts_are_all_not_needed_passes_on_the_needed_parts() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [
        _part("trigger", needed=False), _part("response", needed=False), _part("conditions", needed=False),
        _part("thresholds", "shall not exceed 14.5 kg"), _part("exceptions", needed=False)]})
    [check] = grade.checks
    assert check.verdict == "pass" and check.evidence == "shall not exceed 14.5 kg"
    assert grade.category_scores == {"Complete?": 100} and grade.failed_categories == []


def test_a_yes_ignores_a_part_that_is_not_needed() -> None:
    grade = _grade_mass({"answer": "yes", "quote": "", "parts": [
        _part("thresholds", "shall not exceed 14.5 kg"), _part("exceptions", needed=False)]})
    assert grade.checks[0].verdict == "pass"


def test_a_no_with_a_needed_part_that_has_no_words_stays_a_no() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [
        _part("thresholds", "shall not exceed 14.5 kg"), _part("trigger"), _part("exceptions", needed=False)]})
    [check] = grade.checks
    assert check.verdict == "fail" and grade.category_scores == {"Complete?": 0}


def test_when_no_part_is_needed_the_check_does_not_apply() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [_part("trigger", needed=False), _part("exceptions", needed=False)]})
    assert grade.checks[0].verdict == "not_applicable" and grade.category_status == {"Complete?": "not_applicable"}


def test_a_no_resting_on_words_the_item_does_not_contain_is_uncertain_not_a_pass() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [_part("thresholds", "shall not exceed 20 kg"), _part("trigger", needed=False)]})
    assert grade.checks[0].verdict == "uncertain"


def test_a_part_without_a_needed_flag_counts_as_needed() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [{"asks": "trigger", "quote": ""}, {"asks": "thresholds", "quote": "not exceed 14.5 kg"}]})
    assert grade.checks[0].verdict == "fail"


def test_every_result_keeps_its_parts_with_only_real_quotes() -> None:
    grade = _grade_mass({"answer": "no", "quote": "", "parts": [
        _part("thresholds", "shall not exceed 14.5 kg"), _part("trigger", "when the unit is powered"), _part("exceptions", needed=False)]})
    assert grade.checks[0].as_dict()["parts"] == [
        {"asks": "thresholds", "quote": "shall not exceed 14.5 kg", "needed": True},
        {"asks": "trigger", "quote": "", "needed": True},  # the quote is not in the item: nothing shows it
        {"asks": "exceptions", "quote": "", "needed": False},
    ]


def test_an_answer_without_parts_keeps_an_empty_parts_list() -> None:
    assert _grade_mass({"answer": "no", "quote": ""}).checks[0].as_dict()["parts"] == []


def test_the_client_passes_needed_through_and_defaults_it_to_true() -> None:
    answer = {"items": [{"id": "r1", "answers": [{"id": "q1", "answer": "no", "quote": "", "parts": [
        {"asks": "trigger", "quote": "", "needed": False}, {"asks": "threshold", "quote": "x"}, {"asks": "units", "quote": "", "needed": "yes"}]}]}]}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"content": json.dumps(answer)})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    out = client.judge_requirement_checks({"r1": {"text": "x", "questions": {"q1": QUESTION}}})
    assert [p["needed"] for p in out["r1"]["q1"]["parts"]] == [False, True, True]


def test_every_requirement_is_answered_across_several_calls_while_live_progress_is_on(monkeypatch) -> None:  # noqa: ANN001
    # A progress report once called a method the live emitter does not have, after each call answered: every score was lost.
    from app.config import settings
    from app.leveling.live_context import live_emitter_scope
    from app.logging_context import job_id_scope

    ids = [f"r{i}" for i in range(20)]

    def handler(request: httpx.Request) -> httpx.Response:
        sent = request.content.decode()
        items = [{"id": i, "answers": [{"id": "q1", "answer": "yes", "quote": "x"}]} for i in ids if f"text of {i}." in sent]
        return httpx.Response(200, json={"content": json.dumps({"items": items})})

    class Redis:
        def incr(self, name): return 1  # noqa: ANN001, E704
        def expire(self, name, time): return True  # noqa: ANN001, E704
        def hset(self, name, key, value): return 1  # noqa: ANN001, E704
        def publish(self, channel, message): return 1  # noqa: ANN001, E704

    monkeypatch.setattr(settings, "live_progress", True)
    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    with job_id_scope("job-1"), live_emitter_scope("job-1", Redis()):
        out = client.judge_requirement_checks({i: {"text": f"text of {i}.", "questions": {"q1": QUESTION}} for i in ids})
    assert sorted(out) == sorted(ids)


# --- compact answers (owner, 2026-12-28): the reply's shape is fixed, on one line, with no repeat penalty ---------------------------------


def _sent_checks_request(monkeypatch: pytest.MonkeyPatch, compact: bool) -> dict:
    from app.config import settings

    monkeypatch.setattr(settings, "compact_checks", compact)
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"content": json.dumps({"r1": {"answers": [{"id": "q1", "answer": "no"}]}})})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    out = client.judge_requirement_checks({"r1": {"text": "x", "questions": {"q1": QUESTION}}})
    assert out["r1"]["q1"]["answer"] == "no"
    return sent[0]


def test_compact_checks_ask_for_one_entry_per_question_with_no_repeat_penalty(monkeypatch: pytest.MonkeyPatch) -> None:
    body = _sent_checks_request(monkeypatch, True)
    answers = body["responseSchema"]["schema"]["properties"]["r1"]["properties"]["answers"]
    assert (answers["minItems"], answers["maxItems"], answers["items"]["properties"]["id"]["enum"]) == (1, 1, ["q1"])
    assert body["presencePenalty"] == 0
    assert "minified on one line" in body["messages"][0]["content"]


def test_compact_checks_can_be_turned_off(monkeypatch: pytest.MonkeyPatch) -> None:
    body = _sent_checks_request(monkeypatch, False)
    assert "responseSchema" not in body and "presencePenalty" not in body
    assert "minified on one line" not in body["messages"][0]["content"]
