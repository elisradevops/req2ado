"""Guards for the structure experiment shipped in the image (experiments/structure_eval): it runs offline, its scoring is right, its
output carries no document text, and the application never imports it."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "experiments" / "structure_eval" / "data"


def _run(*args: str) -> list[dict]:
    out = subprocess.run(
        [sys.executable, "-m", "experiments.structure_eval.run", "--docs", str(DATA), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [json.loads(line.split(" ", 1)[1]) for line in out.splitlines() if " {" in line]


@pytest.fixture(scope="module")
def oracle_lines() -> list[dict]:
    return _run("--twin", "--client", "oracle")


def test_the_oracle_answers_score_perfectly_for_b_and_c(oracle_lines: list[dict]) -> None:
    """Answers derived from the truth must score 1.0: the representations can express every expected structure, and the
    assembly and scoring code agree with the truth."""
    assert len(oracle_lines) == 6
    for entry in oracle_lines:
        for cand in ("B", "C"):
            run = entry[cand]["runs"][0]
            assert (run["recall"], run["precision"], run["parent_accuracy"]) == (1.0, 1.0, 1.0)
            assert run["unaccounted_units"] == 0 and entry[cand]["failed_calls"] == 0


def test_the_clean_input_diagnostic_scores_perfectly() -> None:
    for entry in _run("--clean", "--client", "oracle", "--candidates", "B,C"):
        for cand in ("B", "C"):
            assert entry[cand]["runs"][0]["recall"] == 1.0


def test_the_no_model_baseline_runs_and_is_labelled(oracle_lines: list[dict]) -> None:
    assert all("A_no_model_baseline" in entry for entry in oracle_lines)


def test_the_output_carries_no_document_text(oracle_lines: list[dict]) -> None:
    from experiments.structure_eval.harness import units_of
    from experiments.structure_eval.run import load

    printed = json.dumps(oracle_lines, ensure_ascii=False)
    for path in sorted(DATA.iterdir()):
        for unit in units_of(load(path)):
            words = unit.text.split()
            if len(words) >= 3:
                assert unit.text not in printed and " ".join(words[:3]) not in printed


def test_the_application_never_imports_the_experiment() -> None:
    offenders = [
        p
        for p in (ROOT / "app").rglob("*.py")
        if "experiments.structure_eval" in p.read_text(encoding="utf-8")
        or "import experiments" in p.read_text(encoding="utf-8")
    ]
    assert offenders == []
