"""Grading trace (owner, 2026-12-17): prompt v5 ships without the production-route eval, and the owner tests it live. With GRADING_TRACE
on, grading writes one INFO line per condition with parts and one per item on the "app.grading_trace" logger, so a wrong "not needed"
(a missing rationale marked not needed on an unconditional question) can be found in production logs. The lines carry ids, verdicts,
the rule that decided and per-part flags, never the item's text or the model's quotes. Grades are the same with the trace on or off."""

from __future__ import annotations

import json
import logging

import httpx
import pytest

from app.leveling.checks.grading import TRACE_LOGGER, CategoryCheckSet, grade_item, plan_item
from app.leveling.checks.model import CheckSpec
from app.survey import orchestrator_llm_client as client_module
from app.survey.orchestrator_llm_client import OrchestratorLlmClient

MASS = "Total dry mass of the Line Replaceable Unit shall not exceed 14.5 kg."
WHERE_NEEDED = "Does it state trigger, response, conditions, thresholds and exceptions where needed?"
SETS = [CategoryCheckSet("Complete?", (CheckSpec(question=WHERE_NEEDED),))]
SOURCE_ONLY = "The unit shall accept 18 V to 32 V DC (derived from SYS-REQ-12)."
RATIONALE = [CategoryCheckSet("Necessary?", (CheckSpec(question="Does it record its rationale and source?"),))]


def _part(asks: str, quote: str = "", needed: bool = True) -> dict:
    return {"asks": asks, "quote": quote, "needed": needed}


def _grade(answer: dict, sets=SETS, text: str = MASS, trace_item: str | None = "r1"):
    plan = plan_item(sets)
    return grade_item(sets, plan, {plan.asked["0.0"]: answer}, text, trace_item=trace_item)


def _lines(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == TRACE_LOGGER]


def _field(line: str, name: str) -> str:
    return line.split(f" {name}=", 1)[1].split(" ", 1)[0]


MASS_NO = {"answer": "no", "quote": "", "parts": [
    _part("trigger", needed=False), _part("response", needed=False), _part("conditions", needed=False),
    _part("thresholds", "shall not exceed 14.5 kg"), _part("exceptions", needed=False)]}


def test_without_a_trace_item_grading_writes_no_trace(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade(MASS_NO, trace_item=None)
    assert _lines(caplog) == []


def test_the_trace_never_changes_a_grade() -> None:
    on, off = _grade(MASS_NO), _grade(MASS_NO, trace_item=None)
    assert [c.as_dict() for c in on.checks] == [c.as_dict() for c in off.checks]
    assert (on.category_scores, on.category_status, on.failed_categories) == (off.category_scores, off.category_status, off.failed_categories)


def test_a_no_turned_met_by_not_needed_parts_is_traced_with_its_rule_and_flags(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade(MASS_NO)
    check, item = _lines(caplog)
    assert check.startswith("grading check ") and _field(check, "item") == "r1" and _field(check, "category") == "Complete?"
    assert (_field(check, "answer"), _field(check, "verdict"), _field(check, "rule")) == ("no", "pass", "passed_on_needed_parts")
    parts = json.loads(check.split(" parts=", 1)[1])
    assert parts[0] == {"asks": "trigger", "needed": False, "words": False, "in_item": False}
    assert parts[3] == {"asks": "thresholds", "needed": True, "words": True, "in_item": True}
    assert item.startswith("grading item ") and _field(item, "item") == "r1"
    assert [_field(item, k) for k in ("checks_with_parts", "parts", "parts_not_needed", "no_to_met", "to_not_applicable")] == [
        "1", "5", "4", "1", "0"]


def test_the_trace_carries_no_item_text_and_no_quote(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade(MASS_NO)
    assert all("14.5" not in line and "Line Replaceable" not in line for line in _lines(caplog))


def test_a_rationale_marked_not_needed_on_a_yes_is_visible(caplog: pytest.LogCaptureFixture) -> None:
    # The risky case from the local run: a question with no qualifier, the missing rationale marked "needed": false.
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade({"answer": "yes", "quote": "", "parts": [_part("source", "derived from SYS-REQ-12"), _part("rationale", needed=False)]},
           sets=RATIONALE, text=SOURCE_ONLY)
    check, item = _lines(caplog)
    assert (_field(check, "verdict"), _field(check, "rule")) == ("pass", "passed_on_needed_parts")
    assert json.loads(check.split(" parts=", 1)[1])[1] == {"asks": "rationale", "needed": False, "words": False, "in_item": False}
    assert _field(item, "parts_not_needed") == "1"


@pytest.mark.parametrize(
    ("answer", "verdict", "rule"),
    [
        ({"answer": "no", "quote": "", "parts": [_part("trigger", needed=False), _part("exceptions", needed=False)]},
         "not_applicable", "no_part_needed"),
        ({"answer": "yes", "quote": "", "parts": [_part("thresholds", "shall not exceed 14.5 kg"), _part("trigger")]},
         "fail", "needed_part_without_words"),
        ({"answer": "yes", "quote": "", "parts": [_part("thresholds", "shall not exceed 20 kg")]},
         "uncertain", "needed_part_words_not_in_item"),
        ({"answer": "no", "quote": "", "parts": [_part("trigger"), _part("thresholds", "shall not exceed 14.5 kg")]},
         "fail", "model_answer_kept"),
    ],
)
def test_each_rule_is_named(caplog: pytest.LogCaptureFixture, answer: dict, verdict: str, rule: str) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade(answer)
    check = _lines(caplog)[0]
    assert (_field(check, "verdict"), _field(check, "rule")) == (verdict, rule)


def test_a_condition_without_parts_writes_no_check_line(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade({"answer": "yes", "quote": "shall not exceed 14.5 kg"})
    [item] = _lines(caplog)
    assert item.startswith("grading item ") and _field(item, "checks_with_parts") == "0"


def test_a_not_applicable_by_parts_is_counted(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _grade({"answer": "no", "quote": "", "parts": [_part("trigger", needed=False)]})
    assert _field(_lines(caplog)[-1], "to_not_applicable") == "1"


# --- The client: the setting turns the trace on; parts it could not read are counted -----------------------------------------------------

ANSWER = {"items": [{"id": "r1", "answers": [{"id": "q1", "answer": "no", "quote": "", "parts": [
    {"asks": "trigger", "quote": "", "needed": False}, {"asks": "thresholds", "quote": "x"}, {"asks": "units", "quote": "", "needed": "yes"},
    "junk", {"asks": "exceptions"}]}]}]}


def _client(answer: dict) -> OrchestratorLlmClient:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"content": json.dumps(answer)})

    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="t")
    client._transport = httpx.MockTransport(handler)
    return client


@pytest.mark.parametrize("on", [True, False])
def test_the_client_counts_parts_it_could_not_read_only_with_the_trace_on(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch, on: bool
) -> None:
    monkeypatch.setattr(client_module.settings, "grading_trace", on)
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    _client(ANSWER).judge_requirement_checks({"r1": {"text": "x", "questions": {"q1": "Q?"}}})
    lines = _lines(caplog)
    if not on:
        assert lines == []
        return
    [line] = lines
    assert line.startswith("grading answers ") and _field(line, "item") == "r1"
    assert (_field(line, "parts_dropped"), _field(line, "needed_not_given")) == ("2", "2")


@pytest.mark.parametrize("on", [True, False])
def test_grading_by_checks_traces_each_item_only_with_the_setting_on(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch, on: bool
) -> None:
    monkeypatch.setattr(client_module.settings, "grading_trace", on)
    caplog.set_level(logging.INFO, logger=TRACE_LOGGER)
    plan = plan_item(SETS)
    answer = {"items": [{"id": "r1", "answers": [{"id": plan.asked["0.0"], **MASS_NO}]}]}
    result: dict[str, dict] = {"r1": {}}
    _client(answer)._grade_by_checks(result, {"r1": MASS}, SETS, {}, None, None)
    items = [line for line in _lines(caplog) if line.startswith("grading item ")]
    assert [_field(line, "item") for line in items] == (["r1"] if on else [])
    assert result["r1"]["checks"][0]["verdict"] == "pass"
