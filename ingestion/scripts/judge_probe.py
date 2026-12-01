"""Validates the duplicate judge (v2) and, separately, the within-job conflict detector on a labelled synthetic set
(scripts/samples/judge_cases_synthetic.jsonl: equivalent, related, contradictory, distinct, different Customer IDs, different parent
contexts, negation, numerical differences, unknown metadata). Read-only: one model connection, no index, no Azure DevOps.

    python scripts/judge_probe.py scripts/samples/judge_cases_synthetic.jsonl --user-id <user id> --model <model id> --runs 3

Each case is reported three ways: the model's raw verdict; the effective decision of the real duplicate check
(app.dedup.check_for_duplicates, run on an in-memory stand-in for the index, so no stored item is read or written) after its
model-independent rules (a quantity contradiction, different known Customer IDs, different known section paths); and whether the item
would be eligible for a proposed skip (which still needs the reviewer's approval).

Prints case ids, verdicts and counts only, never the statements. Hard requirement: no case that is not equivalent is ever eligible for a
proposed skip, and no expected conflict is missed. A raw "equivalent" the rules withhold is reported (wrongly_skippable_raw), not failed.
Exit 0 when both hold and every call answered, 1 otherwise, 2 on a usage error.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings  # noqa: E402
from app.dedup.check_for_duplicates import SKIPPABLE_VERDICTS, check_for_duplicates  # noqa: E402
from app.dedup.vector_store import Match  # noqa: E402
from app.leveling.conflict_detection import _outcome  # noqa: E402
from app.leveling.quantities import compare  # noqa: E402


def load_cases(path: Path) -> list[dict]:
    cases = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    for case in cases:
        missing = {"id", "case", "a", "b", "judge_expected", "conflict_expected"} - case.keys()
        if missing:
            raise ValueError(f"case {case.get('id', '?')}: missing {sorted(missing)}")
    return cases


def _conflict_ok(expected: str, outcome: str | None) -> bool:
    if expected == "conflict":
        return outcome == "conflict"
    if expected == "conflict_or_uncertain":
        return outcome in {"conflict", "uncertain"}
    return outcome is None


class _OneItemIndex:
    """The existing side of a case as the only nearest item, at full similarity, with the metadata the index would have stored."""

    def __init__(self, case: dict) -> None:
        existing = (case.get("context") or {}).get("existing") or {}
        metadata = {"customer_id": existing.get("customer_id"), "parent_path": existing.get("section_path")}
        path = metadata["parent_path"]
        metadata["parent_path"] = " > ".join(path) if isinstance(path, list) else path
        self.match = Match("existing", 1.0, case["b"], "probe", {k: v for k, v in metadata.items() if v})

    def query_nearest_many(self, *args, **kwargs):  # noqa: ANN002, ANN003, ANN201
        return [self.match]


class _SameVector:
    def embed(self, texts: list[str], user_id: str | None = None) -> list[list[float]]:
        return [[1.0, 0.0] for _ in texts]


class _Answered:
    """Gives the check the verdict the model already gave for this case: one model call per case, not two."""

    def __init__(self, verdict: str | None) -> None:
        self.verdict = verdict

    def judge_duplicate_pair(self, *args, **kwargs) -> dict:  # noqa: ANN002, ANN003
        if self.verdict is None:
            raise RuntimeError("no verdict")
        return {"verdict": self.verdict}


def effective_decision(case: dict, raw_verdict: str | None) -> dict:
    """The real duplicate check's decision for this case, given the model's raw verdict."""
    candidate = (case.get("context") or {}).get("candidate") or {}
    path = candidate.get("section_path")
    result = check_for_duplicates(
        case["a"], "", item_id="", area_path="probe", embed_client=_SameVector(), vector_store=_OneItemIndex(case),
        judge_client=_Answered(raw_verdict), statement=case["a"], customer_id=candidate.get("customer_id"),
        parent_path=path if isinstance(path, list) else ([path] if path else None),
    )  # fmt: skip
    return {"effective_verdict": result.judge_verdict, "eligible_for_skip": result.is_duplicate, "skip_withheld": result.skip_withheld_reason}


def run_probe(client, cases: list[dict], user_id: str, runs: int) -> dict:  # noqa: ANN001
    """Each run: the judge once per case (with its context), then the conflict judge on every case in one call, as the detector asks."""
    results: list[dict] = []
    for number in range(1, runs + 1):
        for case in cases:
            entry = {"run": number, "id": case["id"], "case": case["case"], "code_comparison": compare(case["a"], case["b"]).status}
            try:
                verdict = (client.judge_duplicate_pair(case["a"], case["b"], user_id=user_id, context=case.get("context")) or {}).get("verdict")
            except Exception as exc:  # noqa: BLE001 -- a probe reports the failure
                verdict, entry["judge_error"] = None, type(exc).__name__
            entry["judge_verdict"] = verdict
            entry["judge_ok"] = verdict in case["judge_expected"]
            entry["wrongly_skippable_raw"] = verdict in SKIPPABLE_VERDICTS and "equivalent" not in case["judge_expected"]
            entry.update(effective_decision(case, verdict))
            entry["wrongly_eligible"] = entry["eligible_for_skip"] and "equivalent" not in case["judge_expected"]
            results.append(entry)
        try:
            answers = client.judge_parameter_pairs({c["id"]: {"a": c["a"], "b": c["b"]} for c in cases}, user_id=user_id) or {}
            error = None
        except Exception as exc:  # noqa: BLE001
            answers, error = {}, type(exc).__name__
        for case in cases:
            entry = next(r for r in results if r["run"] == number and r["id"] == case["id"])
            answer = answers.get(case["id"])
            outcome = _outcome(compare(case["a"], case["b"]), answer) if answer else None
            entry["conflict_answered"] = answer is not None
            entry["conflict_outcome"] = outcome
            entry["conflict_ok"] = answer is not None and _conflict_ok(case["conflict_expected"], outcome)
            if error:
                entry["conflict_error"] = error
    failed = sum(1 for r in results if r["judge_verdict"] is None or not r["conflict_answered"])
    wrongly_skippable_raw = sum(1 for r in results if r["wrongly_skippable_raw"])
    wrongly_eligible = sum(1 for r in results if r["wrongly_eligible"])
    missed_conflicts = sum(
        1 for r, c in ((r, next(c for c in cases if c["id"] == r["id"])) for r in results)
        if c["conflict_expected"] == "conflict" and r["conflict_answered"] and r["conflict_outcome"] is None
    )  # fmt: skip
    return {
        "results": results,
        "summary": {
            "judge_agreement": sum(r["judge_ok"] for r in results),
            "conflict_agreement": sum(r["conflict_ok"] for r in results),
            "total": len(results),
            "wrongly_skippable_raw": wrongly_skippable_raw,
            "wrongly_eligible_for_skip": wrongly_eligible,
            "withheld_by_rules": sum(1 for r in results if r["skip_withheld"]),
            "missed_conflicts": missed_conflicts,
            "failed_calls": failed,
        },
        "passed": wrongly_eligible == 0 and missed_conflicts == 0 and failed == 0,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("cases", type=Path, help="JSON-lines file of labelled synthetic cases")
    parser.add_argument("--user-id", required=True, help="the user whose model connection is used")
    parser.add_argument("--model", required=True, help="the model id, as the wizard lists it")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--out", type=Path, help="write the full report (JSON) here")
    args = parser.parse_args(argv)
    if args.runs < 1:
        print("error: --runs must be at least 1", file=sys.stderr)
        return 2
    try:
        cases = load_cases(args.cases)
    except (ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient

    client = OrchestratorLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer, model=args.model)
    report = run_probe(client, cases, args.user_id, args.runs)
    report["model"] = args.model
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for r in report["results"]:
        print(
            f"run {r['run']} {r['id']} {r['case']}: code {r['code_comparison']}, judge {r['judge_verdict']} "
            f"{'ok' if r['judge_ok'] else 'UNEXPECTED'}, effective {r['effective_verdict']}, eligible for skip {r['eligible_for_skip']}"
            f"{' (withheld: ' + r['skip_withheld'] + ')' if r['skip_withheld'] else ''}, conflict {r['conflict_outcome']} "
            f"{'ok' if r['conflict_ok'] else 'UNEXPECTED'}"
        )
    s = report["summary"]
    print(
        f"judge {s['judge_agreement']}/{s['total']}, conflict detector {s['conflict_agreement']}/{s['total']}, "
        f"wrongly skippable (raw verdict) {s['wrongly_skippable_raw']}, wrongly eligible for skip (after the rules) "
        f"{s['wrongly_eligible_for_skip']}, withheld by the rules {s['withheld_by_rules']}, missed conflicts {s['missed_conflicts']}, "
        f"failed calls {s['failed_calls']}"
    )
    print("PASS" if report["passed"] else "FAIL")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
