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


def _run(*args: str) -> dict[str, dict]:
    out = subprocess.run(
        [sys.executable, "-m", "experiments.structure_eval.run", "--docs", str(DATA), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return {
        line.split(" ", 1)[0]: json.loads(line.split(" ", 1)[1])
        for line in out.splitlines()
        if " {" in line
    }


@pytest.fixture(scope="module")
def oracle_lines() -> dict[str, dict]:
    return _run("--twin", "--client", "oracle")


def test_the_oracle_answers_score_perfectly(oracle_lines: dict[str, dict]) -> None:
    """Answers derived from the truth, read by the engine, must score 1.0 on every document: the engine can express every expected
    structure, and the scoring agrees with the truth, including statements inside table cells (d3) and notes in a statement's own
    paragraph (d5)."""
    assert len(oracle_lines) == 9  # 8 independent documents (D8, D9 added 2026-12-01) + the TV twin
    for name, entry in oracle_lines.items():
        run = entry["C"]["runs"][0]
        assert (run["recall"], run["precision"], run["parent_accuracy"], run["section_recall"]) == (
            1.0,
            1.0,
            1.0,
            1.0,
        )
        assert run["missed"] == [] and run["extra"] == [] and run["issues"] == []
        assert run["statement_exact"] == 1.0
        assert run["trace_attached"] in (None, 1.0)
        assert entry["C"]["failed_calls"] == 0


def test_the_clean_input_diagnostic_scores_perfectly() -> None:
    for entry in _run("--clean", "--client", "oracle", "--candidates", "C").values():
        run = entry["C"]["runs"][0]
        assert (run["recall"], run["precision"], run["parent_accuracy"]) == (1.0, 1.0, 1.0)


def test_the_no_model_baseline_runs_and_is_labelled(oracle_lines: dict[str, dict]) -> None:
    assert all("A_no_model_baseline" in entry for entry in oracle_lines.values())


def test_the_output_carries_no_document_text(oracle_lines: dict[str, dict]) -> None:
    from app.structure.engine import units_of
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


def test_the_harness_exits_non_zero_when_a_call_failed(monkeypatch, capsys) -> None:
    import experiments.structure_eval.run as run

    def failing(*args, **kwargs):  # noqa: ANN002, ANN003, ANN202
        raise RuntimeError("upstream refused")

    monkeypatch.setattr(run, "candidate_c", failing)
    monkeypatch.setattr(sys, "argv", ["run", "--docs", str(DATA), "--only", "d1_uncoded", "--candidates", "C", "--client", "oracle"])
    assert run.main() == 1
    assert "failed call" in capsys.readouterr().err


def test_the_harness_exits_zero_when_every_call_finished(monkeypatch) -> None:
    import experiments.structure_eval.run as run

    monkeypatch.setattr(sys, "argv", ["run", "--docs", str(DATA), "--only", "d1_uncoded", "--candidates", "C", "--client", "oracle"])
    assert run.main() == 0


def test_candidate_c_reads_the_heading_and_coded_requirement_shape_exactly(oracle_lines: dict[str, dict]) -> None:
    # Validation finding F-S1 (2026-12-01): top-level headings, each followed by one coded requirement, no title.
    run = oracle_lines["d8_heading_coded"]["C"]["runs"][0]
    assert (run["recall"], run["precision"], run["statement_exact"], run["section_recall"]) == (1.0, 1.0, 1.0, 1.0)


@pytest.mark.xfail(strict=True, reason="F-S1: the current engine merges each heading with its coded requirement; not repaired (Candidate C replaces it)")
def test_the_current_engine_reads_the_heading_and_coded_requirement_shape(oracle_lines: dict[str, dict]) -> None:
    run = oracle_lines["d8_heading_coded"]["A_no_model_baseline"]["runs"][0]
    assert (run["statement_exact"], run["section_recall"]) == (1.0, 1.0)


def test_candidate_c_keeps_an_uncoded_obligation_that_follows_a_trace_line(oracle_lines: dict[str, dict]) -> None:
    # Validation finding F-C3: the TV twin's only uncoded requirement sits right after a coded requirement's trace line.
    run = oracle_lines["d9_uncoded_after_trace"]["C"]["runs"][0]
    assert run["recall"] == 1.0 and run["missed"] == [] and run["statement_exact"] == 1.0
