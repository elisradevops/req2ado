"""Production probe for the scoring statuses (not applicable / insufficient evidence) on one model, synthetic items only.

    python scripts/scoring_status_probe.py --user-id <user id> --model <model id> --runs 3 [--out /tmp/scoring-status.json]

Scores six fictional requirements against a fixed, fictional checklist, `--runs` times, through the orchestrator's chat route with the
ingestion service's own settings (the same client and prompts a job uses; no cache). Prints, per run and item, the score, the breakdown and
the categories assessed without a score, and checks:
  - the inapplicable category comes back not_applicable for the items it cannot concern, in most runs;
  - completeness is never given a status;
  - the "interlock_ref" item, where hazard coverage applies but the text defers its content to another document, gets
    insufficient_evidence (not not_applicable) for it in most runs, and its score leaves that category out (a partial assessment);
  - an item the category does concern gets a level for it;
  - every score equals the one its breakdown gives (overall_from_scores).
Exit 0 when every check holds, 1 when one does not, 2 on a usage or call error. Writes no document text anywhere but the report.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings  # noqa: E402
from app.leveling.score_levels import (  # noqa: E402
    COMPLETENESS,
    INSUFFICIENT_EVIDENCE,
    NOT_APPLICABLE,
    overall_from_scores,
)
from app.survey.orchestrator_llm_client import OrchestratorLlmClient  # noqa: E402

CHECKLIST = ["Clear and unambiguous", "Verifiable", "Safety hazard coverage"]
INAPPLICABLE = "Safety hazard coverage"
# Fictional items. "na_*" cannot concern hazard coverage; "hazard" does.
ITEMS = {
    "na_colour": "The operator display shall show active alarms in red.",
    "na_label": "Each front-panel connector shall carry a printed label with its name.",
    "na_docs": "The user manual shall be delivered in PDF format.",
    "hazard": "The system shall remove high voltage from the output within 100 ms of an interlock opening.",
    "vague": "The system shall be fast and user-friendly.",
    "complete": "The receiver shall acquire lock within 5 ms at an input level of -90 dBm.",
    # Hazard coverage applies (an interlock is a safety function), but what happens is defined elsewhere: the text says too little.
    "interlock_ref": "The system shall respond to an interlock event as defined in the safety plan.",
}


def run_probe(client, user_id: str, runs: int) -> dict:
    results = []
    for number in range(runs):
        answer = client.score_requirements_for_document(dict(ITEMS), category_checklist=list(CHECKLIST), user_id=user_id)
        results.append({item: answer.get(item) for item in ITEMS})
    checks = {}
    na_items = [item for item in ITEMS if item.startswith("na_")]
    for item in na_items:
        hits = sum(1 for run in results if ((run.get(item) or {}).get("categoryStatus") or {}).get(INAPPLICABLE) == NOT_APPLICABLE)
        checks[f"{item}: {INAPPLICABLE} not applicable in most runs"] = hits * 2 > runs
    checks["completeness is never given a status"] = all(
        COMPLETENESS not in ((entry or {}).get("categoryStatus") or {}) for run in results for entry in run.values()
    )
    insufficient = sum(
        1 for run in results if ((run.get("interlock_ref") or {}).get("categoryStatus") or {}).get(INAPPLICABLE) == INSUFFICIENT_EVIDENCE
    )
    checks[f"interlock_ref: {INAPPLICABLE} insufficient evidence in most runs"] = insufficient * 2 > runs
    checks["interlock_ref: a category without sufficient evidence is never in its breakdown or score"] = all(
        INAPPLICABLE not in ((run.get("interlock_ref") or {}).get("categoryScores") or {})
        for run in results
        if ((run.get("interlock_ref") or {}).get("categoryStatus") or {}).get(INAPPLICABLE) == INSUFFICIENT_EVIDENCE
    )
    checks[f"hazard: {INAPPLICABLE} gets a level in most runs"] = (
        sum(1 for run in results if INAPPLICABLE in ((run.get("hazard") or {}).get("categoryScores") or {})) * 2 > runs
    )
    checks["every score equals the one its breakdown gives"] = all(
        entry is None or not entry.get("categoryScores") or entry["score"] == overall_from_scores(entry["categoryScores"])
        for run in results
        for entry in run.values()
    )
    checks["every item scored in every run"] = all(entry is not None for run in results for entry in run.values())
    return {"runs": results, "checks": checks, "passed": all(checks.values())}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--user-id", required=True, help="the user whose model connection is used")
    parser.add_argument("--model", required=True, help="the model id, as the wizard lists it")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--out", type=Path, help="write the full report (JSON) here")
    args = parser.parse_args(argv)
    if args.runs < 1:
        print("error: --runs must be at least 1", file=sys.stderr)
        return 2
    client = OrchestratorLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer, model=args.model)
    try:
        report = run_probe(client, args.user_id, args.runs)
    except Exception as exc:  # noqa: BLE001 -- a probe reports the failure and exits non-zero
        print(f"error: the scoring call failed: {exc}", file=sys.stderr)
        return 2
    report["model"] = args.model
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for number, run in enumerate(report["runs"], start=1):
        for item, entry in run.items():
            if entry is None:
                print(f"run {number} {item}: no answer")
                continue
            print(f"run {number} {item}: score {entry.get('score')} breakdown {entry.get('categoryScores')} status {entry.get('categoryStatus') or {}}")
    for name, ok in report["checks"].items():
        print(f"{'PASS' if ok else 'FAIL'}  {name}")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
