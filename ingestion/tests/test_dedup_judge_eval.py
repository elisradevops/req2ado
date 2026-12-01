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


def test_the_defaults_are_the_production_point_and_the_sweep_points() -> None:
    assert ev.DEFAULT_CONFIGS[0] == (0.5, 0.90) and (0.25, 0.787) in ev.DEFAULT_CONFIGS and (0.0, 0.729) in ev.DEFAULT_CONFIGS
