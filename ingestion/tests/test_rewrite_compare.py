"""A rewrite is judged against the original in ONE model call, under the same rubric the job was scored with.

Before, a rescore after an edit used one item alone with KB chunks retrieved for the new text, while the original score came from a
batch of 22 with the profile's context: two scores from two different frames, so a -22 or a +47 could not be told from noise.
Scoring both texts together gives them one frame and one rubric."""

import json

import httpx
from fastapi.testclient import TestClient

from app import main
from app.kb.profile import build_profile
from app.main import app
from app.prompts.assembly import block_text
from app.survey.orchestrator_llm_client import OrchestratorLlmClient
from tests.test_kb_profile import DOCS, FakeProfileClient

client = TestClient(app)
PROFILE = build_profile(DOCS, FakeProfileClient(), model="m1")
CHECKLIST = ["Clear and unambiguous", "Testable"]
KEY = "completeness_as_requirement"
BODY = {
    "original_title": "Lock time",
    "original_description": "The receiver shall lock within 5 ms at 3.3 V.",
    "proposed_title": None,
    "proposed_description": "The receiver shall acquire lock within 5 ms when supplied with 3.3 V.",
    "category_checklist": CHECKLIST,
    "user_id": "u1",
    "model": "m",
}


async def _no_check_sets(*_a, **_k) -> list:
    return []


def _patch(monkeypatch, handler, profile=PROFILE) -> None:
    original_init = OrchestratorLlmClient.__init__

    def patched_init(
        self, base_url, bearer_token, model=None, num_ctx=None, top_k=None, min_p=None, cache=None
    ):
        original_init(self, base_url, bearer_token, model=model)
        self._transport = httpx.MockTransport(handler)

    monkeypatch.setattr(OrchestratorLlmClient, "__init__", patched_init)
    monkeypatch.setattr("app.main.settings.llm_proxy_bearer", "test-bearer")
    monkeypatch.setattr("app.main._stored_profile_or_none", lambda user_id: profile)
    # These tests are about the 0-4 levels path: no check sets (grading by checks has its own test below).
    monkeypatch.setattr("app.main._rescoring_check_sets", _no_check_sets)
    monkeypatch.setattr(
        "app.main._resolve_caps",
        lambda *a, **k: type("Caps", (), {"context_budget_tokens": 8000})(),
    )


def _scores(before: dict, after: dict, drop: str | None = None) -> httpx.Response:
    # The model is asked about the two texts as text_1 (the original) and text_2 (the proposal): see score_texts_together.
    entries = {"text_1": before, "text_2": after}
    entries.pop({"before": "text_1", "after": "text_2"}.get(drop, drop), None)
    return httpx.Response(200, json={"content": json.dumps(entries)})


def _entry(**levels: int) -> dict:
    """One text's answer as the model gives it: a level (0-4) per category; the score is computed from it in code
    (app.leveling.score_levels)."""
    return {
        "categories": [{"name": n, "level": v} for n, v in levels.items()],
        "findings": [],
    }


def test_both_texts_are_scored_in_one_call_with_the_same_rubric_and_the_profile_context(
    monkeypatch,
) -> None:
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        return _scores(
            _entry(**{"Clear and unambiguous": 2, "Testable": 3, KEY: 4}),
            _entry(**{"Clear and unambiguous": 4, "Testable": 3, KEY: 4}),
        )

    _patch(monkeypatch, handler)
    response = client.post("/rewrite/compare", json=BODY)

    assert response.status_code == 200, response.text
    # Nothing is borderline here (the organization's own categories state no level issue), so one vote reads both texts.
    assert len(calls) == 1
    assert all(set(json.loads(block_text(c["messages"][1]["content"]))) >= {"text_1", "text_2"} for c in calls)
    sent = json.dumps(calls[0])
    assert "One reading only" in sent  # the profile's pass conditions, as in the original scoring
    user = json.loads(block_text(calls[0]["messages"][1]["content"]))
    assert (
        set(user) >= {"text_1", "text_2"}
        and "acquire lock" in user["text_2"]
        and "lock within 5 ms" in user["text_1"]
    )
    assert '"Clear and unambiguous", "Testable"' in block_text(
        calls[0]["messages"][1]["content"], "category_names"
    )  # the item's own categories, as data
    body = response.json()
    # mean(50, 75) = 62.5 and mean(100, 75) = 87.5, completeness 4 gates neither.
    assert body["before"]["score"] == 62 and body["after"]["score"] == 88 and body["delta"] == 26
    assert body["categoryDeltas"] == {"Clear and unambiguous": 50, "Testable": 0, KEY: 0}
    assert body["warnings"] == []


def test_the_deterministic_warnings_come_with_the_comparison(monkeypatch) -> None:
    # Every required category is answered (a required one left out withholds the score); only Testable differs, 3 -> 2.
    clear = {"Clear and unambiguous": 4, KEY: 4}
    _patch(monkeypatch, lambda r: _scores(_entry(**clear, Testable=3), _entry(**clear, Testable=2)))
    bad = {
        **BODY,
        "proposed_title": "Other title",
        "proposed_description": "The receiver shall lock quickly.",
    }
    body = client.post("/rewrite/compare", json=bad).json()
    codes = {w["code"] for w in body["warnings"]}
    assert {"title_changed", "dropped_numbers"} <= codes
    assert body["delta"] == 75 - 88  # mean(100, 50) vs mean(100, 75), rounded half to even


def test_when_the_model_cannot_score_both_texts_the_warnings_still_come_back_and_no_delta_is_made_up(
    monkeypatch,
) -> None:
    _patch(
        monkeypatch,
        lambda r: _scores(_entry(Testable=2), _entry(Testable=3), drop="after"),
    )
    bad = {**BODY, "proposed_description": "The receiver shall lock quickly."}
    response = client.post("/rewrite/compare", json=bad)
    assert response.status_code == 200
    body = response.json()
    assert body["delta"] is None and body["categoryDeltas"] == {} and body["after"]["score"] is None
    assert "dropped_numbers" in {
        w["code"] for w in body["warnings"]
    }  # what can be seen in the texts needs no model


def test_a_failing_model_call_is_the_same_unavailable_comparison_not_an_error(monkeypatch) -> None:
    monkeypatch.setattr(
        "app.survey.orchestrator_llm_client.time.sleep", lambda seconds: None
    )  # the client's retry backoff
    _patch(monkeypatch, lambda r: httpx.Response(502, json={"detail": "upstream"}))
    response = client.post("/rewrite/compare", json={**BODY, "proposed_title": "Other title"})
    assert response.status_code == 200
    body = response.json()
    assert (
        body["delta"] is None and body["before"]["score"] is None and body["after"]["score"] is None
    )
    assert "title_changed" in {w["code"] for w in body["warnings"]}


def test_blank_texts_are_refused(monkeypatch) -> None:
    _patch(monkeypatch, lambda r: _scores(_entry(), _entry()))
    assert (
        client.post("/rewrite/compare", json={**BODY, "proposed_description": "  "}).status_code
        == 400
    )
    assert (
        client.post("/rewrite/compare", json={**BODY, "original_description": ""}).status_code
        == 400
    )


def test_score_item_uses_the_profile_context_not_retrieved_chunks(monkeypatch) -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.dumps(json.loads(request.content)))
        return httpx.Response(
            200,
            json={"content": json.dumps({"adhoc": _entry(**{"Clear and unambiguous": 3})})},
        )

    _patch(monkeypatch, handler)

    def boom(*args, **kwargs):  # noqa: ANN002, ANN003
        raise AssertionError("retrieved chunks must not be used when the user has a profile")

    monkeypatch.setattr("app.main.retrieve_context", boom)
    response = client.post(
        "/score-item",
        json={
            "description": "The system shall be fast.",
            "user_id": "u1",
            "category_checklist": CHECKLIST,
        },
    )
    assert response.status_code == 200
    assert "One reading only" in seen[0]


def test_score_item_without_a_profile_keeps_retrieving(monkeypatch) -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.dumps(json.loads(request.content)))
        return httpx.Response(200, json={"content": json.dumps({"adhoc": _entry(clarity=3)})})

    _patch(monkeypatch, handler, profile=None)
    monkeypatch.setattr("app.main.retrieve_context", lambda *a, **k: ("RETRIEVED CHUNK", []))
    client.post("/score-item", json={"description": "The system shall be fast.", "user_id": "u1"})
    assert "RETRIEVED CHUNK" in seen[0]


def test_the_off_switch_for_profile_scoring_also_governs_a_rescore_and_a_comparison(
    monkeypatch,
) -> None:
    # With KB_PROFILE_SCORING off a job scores with retrieved chunks; a rescore must use the same frame, not the profile.
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.dumps(json.loads(request.content)))
        return _scores(_entry(Testable=2), _entry(Testable=3))

    _patch(monkeypatch, handler)
    monkeypatch.setattr("app.main.settings.kb_profile_scoring", False)
    monkeypatch.setattr("app.main.retrieve_context", lambda *a, **k: ("RETRIEVED CHUNK", []))
    client.post("/rewrite/compare", json={**BODY, "category_checklist": None})
    client.post("/score-item", json={"description": "The system shall be fast.", "user_id": "u1"})
    assert all("RETRIEVED CHUNK" in text and "One reading only" not in text for text in seen)


def test_warnings_only_answers_at_once_without_calling_the_model(monkeypatch) -> None:
    calls: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        return _scores(_entry(), _entry())

    _patch(monkeypatch, handler)
    body = client.post(
        "/rewrite/compare",
        json={
            **BODY,
            "proposed_title": "Other",
            "proposed_description": "The receiver shall lock quickly.",
            "warnings_only": True,
        },
    ).json()
    assert calls == []
    assert body["delta"] is None and body["before"]["score"] is None
    assert {"title_changed", "dropped_numbers"} <= {w["code"] for w in body["warnings"]}


def test_a_prediction_that_takes_longer_than_the_cap_gives_the_warnings_and_no_score_and_stops_asking(
    monkeypatch,
) -> None:
    import time

    calls: list[int] = []

    def slow(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        time.sleep(0.8)
        return _scores(_entry(Testable=2), _entry(Testable=3))

    _patch(monkeypatch, slow)
    monkeypatch.setattr("app.main.REWRITE_PREDICTION_SECONDS", 0.2)
    started = time.monotonic()
    response = client.post(
        "/rewrite/compare",
        json={**BODY, "proposed_description": "The receiver shall lock quickly."},
    )
    elapsed = time.monotonic() - started

    assert response.status_code == 200 and elapsed < 0.7  # did not wait for the slow model
    body = response.json()
    assert body["delta"] is None and body["before"]["score"] is None
    assert "dropped_numbers" in {w["code"] for w in body["warnings"]}
    time.sleep(1.0)  # the call already in flight finishes; the cancelled run must not start another
    assert len(calls) == 1


def test_a_prediction_within_the_cap_is_returned_as_before(monkeypatch) -> None:
    clear = {"Clear and unambiguous": 4, KEY: 4}
    _patch(monkeypatch, lambda r: _scores(_entry(**clear, Testable=2), _entry(**clear, Testable=3)))
    monkeypatch.setattr("app.main.REWRITE_PREDICTION_SECONDS", 5)
    assert client.post("/rewrite/compare", json=BODY).json()["delta"] == 88 - 75


def test_the_prediction_model_call_ends_with_the_cap_instead_of_running_on(monkeypatch) -> None:
    timeouts: list = []
    real = httpx.Client

    class Recording(real):
        def __init__(self, *args, **kwargs):
            timeouts.append(kwargs.get("timeout"))
            super().__init__(*args, **kwargs)

    monkeypatch.setattr("app.survey.orchestrator_llm_client.httpx.Client", Recording)
    _patch(monkeypatch, lambda r: _scores(_entry(Testable=2), _entry(Testable=3)))
    assert client.post("/rewrite/compare", json=BODY).status_code == 200
    assert timeouts and set(timeouts) == {main.REWRITE_PREDICTION_SECONDS + 5}


def test_when_one_compared_text_is_borderline_every_vote_still_reads_both(monkeypatch) -> None:
    # Before and after must be read by the same votes, or the delta would compare readings made differently.
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        return _scores(
            _entry(**{"Clear and unambiguous": 2, "Testable": 3, KEY: 2}),  # completeness 2: one step above "fragment"
            _entry(**{"Clear and unambiguous": 4, "Testable": 3, KEY: 4}),
        )

    _patch(monkeypatch, handler)
    response = client.post("/rewrite/compare", json=BODY)

    assert response.status_code == 200, response.text
    assert len(calls) == 2
    assert all(set(json.loads(block_text(c["messages"][1]["content"]))) >= {"text_1", "text_2"} for c in calls)


def test_a_text_that_leaves_out_a_required_category_has_no_score_and_no_delta_is_made(monkeypatch) -> None:
    # "Clear and unambiguous" is never answered: a score over part of the required list is not presented as the whole one.
    _patch(monkeypatch, lambda r: _scores(_entry(Testable=2, **{KEY: 4}), _entry(Testable=3, **{KEY: 4})))
    body = client.post("/rewrite/compare", json=BODY).json()
    assert body["delta"] is None and body["before"]["score"] is None and body["after"]["score"] is None


def test_a_category_found_not_applicable_is_shown_and_left_out_of_both_scores(monkeypatch) -> None:
    na = {"Clear and unambiguous": -1, KEY: 4}
    _patch(monkeypatch, lambda r: _scores(_entry(**na, Testable=2), _entry(**na, Testable=3)))
    body = client.post("/rewrite/compare", json=BODY).json()
    assert body["before"]["categoryStatus"] == {"Clear and unambiguous": "not_applicable"}
    assert body["before"]["score"] == 50 and body["after"]["score"] == 75 and body["delta"] == 25


def test_a_rewrite_compared_under_a_rubric_with_checks_is_graded_by_them_for_both_texts(monkeypatch) -> None:
    from app.kb.profile import category_check_sets

    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        if 'yes/no "questions"' in messages[0]["content"]:
            calls.append("checks")
            answers = {
                k: {"answers": [{"id": q, "answer": "yes", "quote": "within 5 ms"} for q in v["questions"]]} for k, v in payload.items()
            }
            return httpx.Response(200, json={"content": json.dumps(answers)})
        calls.append("levels")
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4], "findings": []} for k in payload})})

    _patch(monkeypatch, handler)

    async def sets(*_a, **_k):
        return category_check_sets(PROFILE)

    monkeypatch.setattr("app.main._rescoring_check_sets", sets)
    response = client.post("/rewrite/compare", json=BODY)

    assert response.status_code == 200, response.text
    assert calls == ["levels", "checks"]  # both texts in one levels call (completeness only) and one checks call
    body = response.json()
    # Check-graded texts: the overall is the plain average of the graded categories, and the delta is after - before.
    assert body["before"]["score"] == 100 and body["after"]["score"] == 100 and body["delta"] == 0
    assert body["categoryDeltas"] and set(body["categoryDeltas"].values()) == {0}
    assert body["before"]["failedCategories"] == [] and body["after"]["failedCategories"] == []


def test_both_texts_are_judged_with_the_items_parents_and_children(monkeypatch) -> None:
    # Owner rule (2026-12-16): the original and the proposal are versions of one item; both are judged with its parents and children.
    seen: dict = {}

    def fake_together(texts, scoring_client, retriever, kb, checklist, user_id=None, relatives=None):
        seen["relatives"] = relatives
        return {"before": None, "after": None}

    _patch(monkeypatch, lambda request: httpx.Response(500))
    monkeypatch.setattr("app.main.score_texts_together", fake_together)
    parents = [{"type": "Feature", "title": "Receiver", "text": "The receiver feature."}]

    response = client.post("/rewrite/compare", json={**BODY, "parents": parents, "children": []})

    assert response.status_code == 200
    assert seen["relatives"] == {"parents": parents, "children": []}


def test_a_caller_that_disconnects_stops_the_prediction_and_is_given_the_warnings_only(monkeypatch) -> None:
    """The reviewer moved to another item, so nobody waits for the prediction: the run is cancelled (its in-flight model call is closed
    by the token, and no further call is asked), and whatever finishes is not turned into a score."""
    import asyncio
    import time
    from contextlib import asynccontextmanager

    calls: list[int] = []
    clear = {"Clear and unambiguous": 4, KEY: 4}

    def slow(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        time.sleep(0.3)
        return _scores(_entry(**clear, Testable=2), _entry(**clear, Testable=3))  # a run nobody left would give delta 13

    @asynccontextmanager
    async def caller_gone(request, token, poll_seconds=2.0):
        asyncio.get_running_loop().call_later(0.05, token.cancel)  # the browser's connection closes while the model works
        yield

    _patch(monkeypatch, slow)
    monkeypatch.setattr("app.main.REWRITE_PREDICTION_SECONDS", 5)
    monkeypatch.setattr("app.main.job_cancel.watch_for_disconnect", caller_gone)
    response = client.post("/rewrite/compare", json={**BODY, "proposed_description": "The receiver shall lock quickly."})

    assert response.status_code == 200
    body = response.json()
    assert body["delta"] is None and body["before"]["score"] is None and body["after"]["score"] is None
    assert "dropped_numbers" in {w["code"] for w in body["warnings"]}
    time.sleep(0.6)
    assert len(calls) == 1  # nothing more is asked after the caller left
