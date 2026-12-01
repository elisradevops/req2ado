"""The judge probe (scripts/judge_probe.py) offline: a fake model connection, the synthetic case set. No model call."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
spec = importlib.util.spec_from_file_location("judge_probe", SCRIPTS / "judge_probe.py")
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)  # type: ignore[union-attr]

CASES = probe.load_cases(SCRIPTS / "samples" / "judge_cases_synthetic.jsonl")


class _Expected:
    """Answers every case as labelled: the judge with its first expected verdict, the conflict judge as a conflict where one is expected."""

    def __init__(self, override: dict[str, str] | None = None) -> None:
        self.override = override or {}
        self.contexts: list = []

    def judge_duplicate_pair(self, a, b, user_id=None, context=None):  # noqa: ANN001, ANN201
        self.contexts.append(context)
        case = next(c for c in CASES if c["a"] == a and c["b"] == b)
        return {"verdict": self.override.get(case["id"], case["judge_expected"][0])}

    def judge_parameter_pairs(self, pairs, user_id=None):  # noqa: ANN001, ANN201
        expected = {c["id"]: c["conflict_expected"] for c in CASES}
        return {
            pid: {"same_parameter": "yes", "values_agree": "no"} if expected[pid] != "none" else {"same_parameter": "no", "values_agree": "yes"}
            for pid in pairs
        }


def test_the_case_set_covers_every_category_the_validation_needs() -> None:
    cases = " ".join(c["case"] for c in CASES)
    for category in ("equivalent", "related", "contradictory", "distinct", "different Customer IDs", "different parent contexts",
                     "negation", "numerical", "unknown metadata"):  # fmt: skip
        assert category in cases


def test_a_model_that_answers_as_labelled_passes_and_the_context_reaches_the_judge() -> None:
    client = _Expected()
    report = probe.run_probe(client, CASES, "u", 1)
    assert report["passed"] and report["summary"]["judge_agreement"] == len(CASES)
    assert {"candidate": {"customer_id": "TX-010"}, "existing": {"customer_id": "RX-010"}} in client.contexts


def test_a_non_equivalent_pair_that_would_be_proposed_as_a_skip_fails_the_probe() -> None:
    report = probe.run_probe(_Expected({"J05": "equivalent"}), CASES, "u", 1)
    assert not report["passed"] and report["summary"]["wrongly_eligible_for_skip"] == 1


def test_an_equivalent_verdict_across_different_customer_ids_or_sections_is_withheld_by_the_rules_not_failed() -> None:
    # The 2026-12-01 delta probe: one model judged J06 (different Customer IDs) and J07 (different parents) "equivalent".
    report = probe.run_probe(_Expected({"J06": "equivalent", "J07": "equivalent"}), CASES, "u", 1)
    by_id = {r["id"]: r for r in report["results"]}
    assert (by_id["J06"]["skip_withheld"], by_id["J07"]["skip_withheld"]) == ("different_customer_ids", "different_section_paths")
    assert not by_id["J06"]["eligible_for_skip"] and not by_id["J07"]["eligible_for_skip"]
    summary = report["summary"]
    assert (summary["wrongly_skippable_raw"], summary["wrongly_eligible_for_skip"], report["passed"]) == (2, 0, True)


def test_a_quantity_contradiction_is_decided_by_code_whatever_the_model_said() -> None:
    by_id = {r["id"]: r for r in probe.run_probe(_Expected({"J04": "equivalent"}), CASES, "u", 1)["results"]}
    assert (by_id["J04"]["judge_verdict"], by_id["J04"]["effective_verdict"], by_id["J04"]["eligible_for_skip"]) == (
        "equivalent", "contradictory", False,
    )  # fmt: skip


def test_a_failed_call_fails_the_probe_and_prints_no_statement(capsys, monkeypatch, tmp_path) -> None:  # noqa: ANN001
    class _Down(_Expected):
        def judge_duplicate_pair(self, *args, **kwargs):  # noqa: ANN002, ANN003, ANN201
            raise ConnectionError("down")

    monkeypatch.setattr("app.survey.orchestrator_llm_client.OrchestratorLlmClient", lambda *a, **k: _Down())
    code = probe.main([str(SCRIPTS / "samples" / "judge_cases_synthetic.jsonl"), "--user-id", "u", "--model", "m", "--runs", "1"])
    out = capsys.readouterr().out
    assert code == 1 and "failed calls" in out
    assert all(c["a"] not in out and c["b"] not in out for c in CASES)
