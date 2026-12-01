"""The combined retrieval + judge evaluation (scripts/dedup_judge_eval.py) offline: a fake embedder and judge. No model call."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
spec = importlib.util.spec_from_file_location("dedup_judge_eval", SCRIPTS / "dedup_judge_eval.py")
ev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ev)  # type: ignore[union-attr]

ROWS = [
    {"a": "The unit shall log faults.", "b": "Faults shall be logged by the unit.", "label": 1, "lang": "en", "case": "paraphrase"},
    {"a": "The unit shall weigh 5 kg.", "b": "The unit shall weigh 7 kg.", "label": 0, "lang": "en", "case": "numeric contradiction"},
    {"a": "The unit shall log faults.", "b": "The unit shall not log faults.", "label": 0, "lang": "en", "case": "negation"},
    {"a": "היחידה תתעד תקלות.", "b": "The unit shall log faults.", "label": 1, "lang": "he-en", "case": "cross-language equivalent"},
]
# Similarity per pair by design: [0.95, 0.92, 0.91, 0.60]; every vector lives in 2D.
_VEC = {
    ROWS[0]["a"]: [1.0, 0.0], ROWS[0]["b"]: [0.95, 0.312],
    ROWS[1]["a"]: [0.0, 1.0], ROWS[1]["b"]: [0.392, 0.92],
    ROWS[2]["b"]: [0.91, 0.415],
    ROWS[3]["a"]: [0.6, 0.8],
}  # fmt: skip


def _embed(texts):  # noqa: ANN001, ANN202
    return [_VEC.get(t, [1.0, 0.0]) for t in texts]


class _Judge:
    def __init__(self) -> None:
        self.calls = 0

    def judge_duplicate_pair(self, a, b, user_id=None, context=None):  # noqa: ANN001, ANN201
        self.calls += 1
        return {"verdict": "contradictory" if "not" in b else "equivalent"}


def test_each_pair_is_judged_once_across_configurations_and_quantities_decide_first() -> None:
    judge = _Judge()
    report = ev.run_eval(ROWS, _embed, judge, "u", [(0.0, 0.90), (0.0, 0.85), (0.0, 0.50)])
    assert judge.calls == 3  # pairs 0, 2, 3; pair 1's quantities differ, so code decides it without a call
    assert report["judge"]["decided_by_quantities"] == 1 and report["passed"]
    strict, _, loose = report["configs"]
    assert strict["retrieval"]["recall"] == 0.5 and strict["final_equivalent"]["recall"] == 0.5
    assert loose["final_equivalent"] == {"precision": 1.0, "recall": 1.0, "tp": 2, "fp": 0, "fn": 0}
    assert loose["contradictions"] == {"expected": 2, "retrieved": 2, "detected": 2, "skipped_wrongly": 0}
    assert strict["by_language"]["he-en"]["retrieval"]["recall"] == 0.0  # cross-language reported on its own
    assert strict["new_judge_calls"] == 2 and loose["new_judge_calls"] == 1


def test_a_failed_judge_call_fails_the_evaluation() -> None:
    class _Down(_Judge):
        def judge_duplicate_pair(self, *args, **kwargs):  # noqa: ANN002, ANN003, ANN201
            raise ConnectionError("down")

    report = ev.run_eval(ROWS, _embed, _Down(), "u", [(0.0, 0.50)])
    assert not report["passed"] and report["judge"]["failed"] == 3
    assert report["configs"][0]["final_equivalent"]["tp"] == 0  # a failed judgment never proposes a skip


def test_the_defaults_keep_the_stored_title_weight_and_compare_the_description_only_point() -> None:
    assert ev.DEFAULT_CONFIGS == [(0.5, 0.90), (0.5, 0.85), (0.5, 0.80), (0.5, 0.75), (0.5, 0.70), (0.0, 0.729)]


class _Response:
    def __init__(self, body: dict) -> None:
        self.body = body

    def json(self) -> dict:
        return self.body


class _RoutedJudge(_Judge):
    """Answers through _post_chat, as the real client does, with the route's own usage and routing fields."""

    def __init__(self, body: dict) -> None:
        super().__init__()
        self._model = "requested-model"
        self.body = body

    def _post_chat(self, call, params, user_id):  # noqa: ANN001, ANN202
        return _Response(self.body)

    def judge_duplicate_pair(self, a, b, user_id=None, context=None):  # noqa: ANN001, ANN201
        self._post_chat(None, None, user_id)
        return super().judge_duplicate_pair(a, b, user_id, context)


def test_token_usage_uses_the_route_field_names_and_names_the_model_that_answered() -> None:
    body = {"usage": {"promptTokens": 100, "completionTokens": 7}, "routing": {"model": "routed-model"}}
    judge = ev.run_eval(ROWS, _embed, _RoutedJudge(body), "u", [(0.0, 0.50)])["judge"]
    assert (judge["tokens"], judge["calls_with_usage"]) == ({"promptTokens": 300, "completionTokens": 21}, 3)
    assert (judge["requested_model"], judge["routed_models"]) == ("requested-model", ["routed-model"])


def test_no_reported_usage_reads_as_unavailable_never_as_zero() -> None:
    judge = ev.run_eval(ROWS, _embed, _RoutedJudge({}), "u", [(0.0, 0.50)])["judge"]
    assert (judge["tokens"], judge["calls_with_usage"], judge["routed_models"]) == (None, 0, [])


def test_each_pair_s_verdict_is_reported_and_runs_never_share_verdicts() -> None:
    first, second = _Judge(), _Judge()
    one = ev.run_eval(ROWS, _embed, first, "u", [(0.0, 0.50)])
    ev.run_eval(ROWS, _embed, second, "u", [(0.0, 0.50)])
    assert first.calls == second.calls == 3  # the second run (another model) asked its own judge for every pair
    pairs = {p["pair"]: p for p in one["configs"][0]["pairs"]}
    assert (pairs[1]["verdict"], pairs[1]["decided_by"]) == ("contradictory", "quantities")
    assert (pairs[0]["verdict"], pairs[0]["decided_by"], pairs[0]["proposed_skip"]) == ("equivalent", "judge", True)
