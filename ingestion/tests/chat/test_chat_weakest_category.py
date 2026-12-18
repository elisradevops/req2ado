import logging

import pytest

from app.chat.chat_service import _build_call, run_chat_turn, weakest_category_note
from app.kb.profile import build_profile
from app.prompts.assembly import block_text
from tests.chat.test_chat_service import _FakeChatClient, _FakePublisher
from tests.test_kb_profile import DOCS, FakeProfileClient

PROFILE = build_profile(DOCS, FakeProfileClient(), model="m1")
ITEM = {
    "type": "Requirement",
    "title": "Lock",
    "description": "The receiver shall lock quickly.",
    "qualityIssues": [],
}


def test_the_weakest_category_is_named_with_its_score_and_the_organizations_pass_condition() -> (
    None
):
    note = weakest_category_note(
        {"Clear and unambiguous": 42, "Testable": 88, "Implementable": 61}, PROFILE
    )
    assert note is not None
    assert "Clear and unambiguous (42)" in note and "One reading only" in note
    assert "Implementable (61)" in note  # the two lowest below the bar are listed, weakest first
    assert note.index("Clear and unambiguous") < note.index("Implementable")
    assert "Testable" not in note  # 88 is above the bar


def test_a_category_without_a_stored_pass_condition_is_still_named() -> None:
    note = weakest_category_note({"rationale": 30, "style": 90}, None)
    assert note is not None and "rationale (30)" in note and "pass condition" not in note


def test_nothing_is_added_when_every_category_is_good_or_there_are_no_scores() -> None:
    assert weakest_category_note({"a": 90, "b": 85}, PROFILE) is None
    assert weakest_category_note({}, PROFILE) is None
    assert weakest_category_note(None, PROFILE) is None
    assert (
        weakest_category_note({"a": "bad", "b": None}, PROFILE) is None
    )  # malformed scores are ignored


def test_the_note_is_a_data_block_its_instruction_is_in_the_system_prompt_and_nothing_changes_without_one() -> (
    None
):
    base = _build_call(ITEM, None)
    assert _build_call(ITEM, None, None) == base
    assert "weakest" not in base.system and "<weakest_categories>" not in base.user
    with_note = _build_call(ITEM, None, "WEAKEST NOTE.")
    assert block_text(with_note.user, "weakest_categories") == "WEAKEST NOTE."
    assert "WEAKEST NOTE." not in with_note.system
    assert "say which category" in with_note.system


@pytest.mark.asyncio
async def test_a_chat_turn_logs_which_categories_it_targeted_without_any_item_text(caplog) -> None:
    item = {
        **ITEM,
        "qualityCategoryScores": {"Clear and unambiguous": 42, "Testable": 88, "Implementable": 61},
    }
    with caplog.at_level(logging.INFO, logger="app.chat.chat_service"):
        await run_chat_turn(
            "job-9",
            "n7",
            item,
            [],
            "make it clearer",
            "m",
            None,
            None,
            None,
            _FakeChatClient(["ok"]),
            _FakePublisher(),
            PROFILE,
        )
    line = next(r.getMessage() for r in caplog.records if "chat turn" in r.getMessage())
    assert "job=job-9" in line and "node=n7" in line
    assert (
        "Clear and unambiguous=42" in line and "Implementable=61" in line and "Testable" not in line
    )
    assert "profile=yes" in line
    assert (
        "receiver shall lock" not in line and "make it clearer" not in line
    )  # never the item's or the user's text


@pytest.mark.asyncio
async def test_a_chat_turn_without_weak_categories_says_so(caplog) -> None:
    with caplog.at_level(logging.INFO, logger="app.chat.chat_service"):
        await run_chat_turn(
            "job-9",
            "n7",
            ITEM,
            [],
            "hi",
            "m",
            None,
            None,
            None,
            _FakeChatClient(["ok"]),
            _FakePublisher(),
            None,
        )
    line = next(r.getMessage() for r in caplog.records if "chat turn" in r.getMessage())
    assert "weakest=none" in line and "profile=no" in line


CHECKED = {
    **ITEM,
    "qualityCategoryScores": {"Traceable": 0, "Clear and unambiguous": 42},
    "qualityChecks": [
        {"category": "Traceable", "kind": "code", "question": "Does it refer to where it comes from?", "codeId": "has_source_reference", "verdict": "fail", "evidence": ""},
        {"category": "Clear and unambiguous", "kind": "judgment", "question": "Can it be read only one way?", "codeId": None, "verdict": "fail", "evidence": "quickly"},
    ],
    "customerId": "SRS-7",
    "traceRefs": [],
}


def test_an_item_graded_by_checks_gives_the_assistant_every_result_its_words_and_its_facts() -> None:
    from app.chat.chat_service import quality_checks_note

    note = quality_checks_note(CHECKED)
    assert note is not None
    assert "- Traceable: Does it refer to where it comes from? -> no" in note
    assert '-> no (rests on: "quickly")' in note
    assert "Identifier: SRS-7" in note
    assert "Source references the document states for it: none" in note
    assert quality_checks_note(ITEM) is None


def test_a_failed_check_tells_the_assistant_which_needed_parts_are_missing_and_what_is_shown() -> None:
    from app.chat.chat_service import quality_checks_note

    item = {**CHECKED, "qualityChecks": [{
        "category": "Complete", "kind": "judgment", "question": "Does it state trigger and thresholds where needed?", "verdict": "fail", "evidence": "",
        "parts": [
            {"asks": "thresholds", "quote": "shall not exceed 14.5 kg", "needed": True},
            {"asks": "trigger", "quote": "", "needed": True},
            {"asks": "exceptions", "quote": "", "needed": False},
        ],
    }]}
    note = quality_checks_note(item)
    assert note is not None
    assert 'shown: thresholds ("shall not exceed 14.5 kg")' in note
    assert "missing: trigger" in note
    assert "exceptions" not in note  # not needed for this item: nothing to fix
    # A passed check, or an older result without parts, adds nothing.
    assert "missing" not in quality_checks_note(CHECKED)


def test_the_check_results_are_a_data_block_and_the_instruction_says_to_ask_not_invent() -> None:
    from app.chat.chat_service import quality_checks_note

    call = _build_call(CHECKED, None, checks_note=quality_checks_note(CHECKED))
    assert "Identifier: SRS-7" in block_text(call.user, "quality_checks")
    assert "never invent a source" in call.system
    assert "Identifier: SRS-7" not in call.system


@pytest.mark.asyncio
async def test_a_chat_turn_on_an_item_graded_by_checks_sends_the_results_not_the_weakest_guess() -> None:
    sent: list = []

    class _Recording(_FakeChatClient):
        def stream_reply(self, messages, model, user_id=None):  # noqa: ANN001, ANN202
            sent.append(messages)
            return super().stream_reply(messages, model, user_id)

    await run_chat_turn("j", "n", CHECKED, [], "Why 21?", None, None, None, None, _Recording(["ok"]), _FakePublisher(), profile=PROFILE)
    user = sent[0].user
    assert "<quality_checks>" in user and "<weakest_categories>" not in user
