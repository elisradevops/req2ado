"""Measures the duplicate check end to end on labelled synthetic pairs: candidate retrieval (blended similarity at a threshold) AND the
duplicate judge (v2) on each candidate, for several title-weight / threshold configurations, as the real check decides
(app.dedup.check_for_duplicates): a candidate whose quantities differ is a contradiction without a judge call; otherwise the judge's
verdict decides, and only "equivalent" (or the legacy "redundant") would propose a skip.

    python scripts/dedup_judge_eval.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
        --model <model id> --out /tmp/dedup_judge_<short>.json

Configurations (--config WEIGHT:THRESHOLD, repeatable) default to the production title weight 0.50 (the weight the stored index vectors
were built with: changing it would mean re-indexing) at thresholds 0.90 (production), 0.85, 0.80, 0.75 and 0.70, plus the description-only
point measured before (0:0.729) for comparison. Each text is embedded once and each pair is judged at most once: every configuration of
one run reuses the same vectors and verdicts (a verdict does not depend on the threshold). One run uses one model; nothing is reused
across runs or models (the judge path has no response cache). The pairwise figures assume one candidate per item;
`candidate_limit` adds what the real check's cap (the top `max_judged` of `top_k` nearest) would do with every pair's second text in the
index at once. Retrieval for the within-document conflict detector is reported by dedup_score_pairs.py --sweep, and its judge by
scripts/judge_probe.py: it is measured separately and does not share this threshold.

Prints numbers, case labels and pair indexes only, never the texts. Read-only: no index write, no Azure DevOps. Exit 0 when every judge
call answered, 1 otherwise, 2 on a usage error.
"""

from __future__ import annotations

import argparse
import inspect
import json
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from app.config import settings  # noqa: E402
from app.dedup.check_for_duplicates import SKIPPABLE_VERDICTS, check_for_duplicates  # noqa: E402
from app.dedup.embedding_blend import blend_embeddings  # noqa: E402
from app.dedup.pair_scoring import cosine, load_text_pairs  # noqa: E402
from app.leveling.quantities import compare  # noqa: E402

DEFAULT_CONFIGS = [(0.5, 0.90), (0.5, 0.85), (0.5, 0.80), (0.5, 0.75), (0.5, 0.70), (0.0, 0.729)]
_DEFAULTS = inspect.signature(check_for_duplicates).parameters
TOP_K = _DEFAULTS["top_k"].default
MAX_JUDGED = _DEFAULTS["max_judged"].default


def _expected_contradiction(case: str) -> bool:
    return "contradiction" in case or "negation" in case


def _pr(tp: int, fp: int, fn: int) -> dict:
    return {
        "precision": round(tp / (tp + fp), 3) if tp + fp else None,
        "recall": round(tp / (tp + fn), 3) if tp + fn else None,
        "tp": tp,
        "fp": fp,
        "fn": fn,
    }


def _distribution(values: list[float]) -> dict | None:
    if not values:
        return None
    return {"min": round(min(values), 3), "median": round(statistics.median(values), 3), "max": round(max(values), 3)}


class Judge:
    """Each pair judged at most once, in the real check's order: quantities first (a difference is a contradiction, no call), then the
    judge with the v2 context. Counts calls, failures, latency and the token usage the route reports."""

    def __init__(self, client, rows: list[dict], user_id: str | None) -> None:  # noqa: ANN001
        self.client, self.rows, self.user_id = client, rows, user_id
        self.verdicts: dict[int, str] = {}
        self.calls = 0
        self.failed = 0
        self.by_quantities = 0
        self.by_code: set[int] = set()
        self.latencies: list[float] = []
        # The route's own field names (orchestrator LlmUsage: promptTokens, completionTokens). A call whose answer reported no usage is
        # counted apart, so "unavailable" is never read as a genuine zero.
        self.usage = {"promptTokens": 0, "completionTokens": 0}
        self.usage_reported = 0
        self.routed_models: set[str] = set()
        original = getattr(client, "_post_chat", None)
        if original is not None:  # record what each answer reports, without changing the call

            def recording(call, params, user_id):  # noqa: ANN001, ANN202
                response = original(call, params, user_id)
                try:
                    body = response.json()
                except Exception:  # noqa: BLE001 -- a measurement, never a reason to fail
                    body = {}
                usage = body.get("usage") if isinstance(body.get("usage"), dict) else None
                if usage is not None and any(usage.get(key) is not None for key in self.usage):
                    self.usage_reported += 1
                    for key in self.usage:
                        self.usage[key] += int(usage.get(key) or 0)
                routed = (body.get("routing") or {}).get("model") if isinstance(body.get("routing"), dict) else None
                if routed:
                    self.routed_models.add(str(routed))
                return response

            client._post_chat = recording

    def verdict(self, index: int) -> str:
        if index in self.verdicts:
            return self.verdicts[index]
        row = self.rows[index]
        if compare(row["a"], row["b"]).status == "differ":
            self.verdicts[index] = "contradictory"  # code decided it: the judge is not asked
            self.by_quantities += 1
            self.by_code.add(index)
            return self.verdicts[index]
        context = {"candidate": {"title": row.get("title_a", "unknown")}, "existing": {"title": row.get("title_b", "unknown")}}
        started = time.monotonic()
        self.calls += 1
        try:
            answer = self.client.judge_duplicate_pair(row["a"], row["b"], user_id=self.user_id, context=context) or {}
            verdict = str(answer.get("verdict") or "judge_failed")
        except Exception:  # noqa: BLE001 -- a probe reports the failure, never the message (it may quote a text)
            verdict = "judge_failed"
        self.latencies.append(time.monotonic() - started)
        if verdict == "judge_failed":
            self.failed += 1
        self.verdicts[index] = verdict
        return verdict


def blended(rows: list[dict], embed, weight: float) -> tuple[list, list]:  # noqa: ANN001
    texts: list[str] = []
    for row in rows:
        texts += [row.get("title_a", row["a"]), row["a"], row.get("title_b", row["b"]), row["b"]]
    vectors = embed(texts)
    a = [blend_embeddings(vectors[4 * i], vectors[4 * i + 1], weight) for i in range(len(rows))]
    b = [blend_embeddings(vectors[4 * i + 2], vectors[4 * i + 3], weight) for i in range(len(rows))]
    return a, b


def evaluate_config(rows: list[dict], a: list, b: list, threshold: float, judge: Judge) -> dict:
    scores = [cosine(a[i], b[i]) for i in range(len(rows))]
    candidates = [i for i, s in enumerate(scores) if s >= threshold]
    labels = [row["label"] for row in rows]
    verdicts = {i: judge.verdict(i) for i in candidates}
    skipped = {i for i, v in verdicts.items() if v in SKIPPABLE_VERDICTS}

    def counts(selected: set[int], subset: list[int]) -> dict:
        return _pr(
            sum(1 for i in subset if i in selected and labels[i] == 1),
            sum(1 for i in subset if i in selected and labels[i] == 0),
            sum(1 for i in subset if i not in selected and labels[i] == 1),
        )

    everything = list(range(len(rows)))
    contradictions = [i for i, row in enumerate(rows) if _expected_contradiction(row.get("case", ""))]
    pairs = [
        {"pair": i, "lang": rows[i].get("lang", "unknown"), "case": rows[i].get("case", ""), "label": labels[i], "similarity": round(scores[i], 3),
         "candidate": i in verdicts, "verdict": verdicts.get(i), "decided_by": ("quantities" if i in judge.by_code else "judge") if i in verdicts else None,
         "proposed_skip": i in skipped}
        for i in everything
    ]  # fmt: skip
    # The real check's cap: with every pair's second text in the index, how many true duplicates reach the threshold but are not among
    # the `max_judged` closest candidates (so they are never judged).
    beyond_limit = 0
    for i in everything:
        if labels[i] != 1 or scores[i] < threshold:
            continue
        ranked = sorted((cosine(a[i], b[j]) for j in everything), reverse=True)[:TOP_K]
        above = [s for s in ranked if s >= threshold]
        if scores[i] not in above[:MAX_JUDGED]:
            beyond_limit += 1
    by_lang = {}
    for lang in sorted({row.get("lang", "unknown") for row in rows}):
        subset = [i for i in everything if rows[i].get("lang", "unknown") == lang]
        by_lang[lang] = {"retrieval": counts(set(candidates), subset), "final": counts(skipped, subset)}
    return {
        "threshold": threshold,
        "candidates": len(candidates),
        "retrieval": counts(set(candidates), everything),
        "final_equivalent": counts(skipped, everything),
        "false_duplicate_recommendations": [i for i in sorted(skipped) if labels[i] == 0],
        "missed_duplicates": [i for i in everything if labels[i] == 1 and i not in skipped],
        "contradictions": {
            "expected": len(contradictions),
            "retrieved": sum(1 for i in contradictions if i in verdicts),
            "detected": sum(1 for i in contradictions if verdicts.get(i) == "contradictory"),
            "skipped_wrongly": sum(1 for i in contradictions if i in skipped),
        },
        "by_language": by_lang,
        "pairs": pairs,
        "candidate_limit": {"top_k": TOP_K, "max_judged": MAX_JUDGED, "duplicates_beyond_limit": beyond_limit},
        "score_distribution": {
            lang: {
                "duplicates": _distribution([scores[i] for i in everything if labels[i] == 1 and rows[i].get("lang", "unknown") == lang]),
                "non_duplicates": _distribution([scores[i] for i in everything if labels[i] == 0 and rows[i].get("lang", "unknown") == lang]),
            }
            for lang in by_lang
        },
    }


def run_eval(rows: list[dict], embed, client, user_id: str | None, configs: list[tuple[float, float]]) -> dict:  # noqa: ANN001
    judge = Judge(client, rows, user_id)  # one per run: verdicts are never shared between runs or models
    results = []
    vectors: dict[float, tuple[list, list]] = {}
    for weight, threshold in configs:
        if weight not in vectors:
            vectors[weight] = blended(rows, embed, weight)
        calls_before = judge.calls
        result = evaluate_config(rows, *vectors[weight], threshold, judge)
        results.append({"title_weight": weight, **result, "new_judge_calls": judge.calls - calls_before})
    latencies = sorted(judge.latencies)
    return {
        "pairs": len(rows),
        "configs": results,
        "judge": {
            "calls": judge.calls,
            "failed": judge.failed,
            "decided_by_quantities": judge.by_quantities,
            "verdict_counts": {v: list(judge.verdicts.values()).count(v) for v in sorted(set(judge.verdicts.values()))},
            "latency_s": {"median": round(statistics.median(latencies), 2), "max": round(latencies[-1], 2)} if latencies else None,
            # None when no answer reported usage (unavailable, not zero).
            "tokens": dict(judge.usage) if judge.usage_reported else None,
            "calls_with_usage": judge.usage_reported,
            "requested_model": getattr(client, "_model", None),
            "routed_models": sorted(judge.routed_models),
        },
        "passed": judge.failed == 0,
    }


def _config(value: str) -> tuple[float, float]:
    weight, threshold = value.split(":")
    parsed = (float(weight), float(threshold))
    if not (0 <= parsed[0] <= 1 and 0 < parsed[1] <= 1):
        raise argparse.ArgumentTypeError("expected WEIGHT:THRESHOLD with weight 0..1 and threshold 0..1")
    return parsed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pairs", type=Path, help="JSON-lines file of labelled text pairs (dedup_pairs_synthetic_titled.jsonl)")
    parser.add_argument("--via-orchestrator", action="store_true", help="embed and judge through the orchestrator, as the real check does")
    parser.add_argument("--user-id", required=True, help="the user whose model connection embeds and judges")
    parser.add_argument("--model", required=True, help="the judge's model id, as the wizard lists it")
    parser.add_argument("--config", type=_config, action="append", dest="configs", help="WEIGHT:THRESHOLD (repeatable)")
    parser.add_argument("--out", type=Path, help="write the full report (JSON) here")
    args = parser.parse_args(argv)
    if not args.via_orchestrator:
        print("error: only --via-orchestrator is supported (the production route)", file=sys.stderr)
        return 2
    try:
        rows = load_text_pairs(args.pairs)
    except (ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    from dedup_score_pairs import orchestrator_embedder, remembering

    from app.survey.orchestrator_llm_client import OrchestratorLlmClient

    client = OrchestratorLlmClient(settings.orchestrator_url, settings.llm_proxy_bearer, model=args.model)
    try:
        report = run_eval(rows, remembering(orchestrator_embedder(args.user_id)), client, args.user_id, args.configs or DEFAULT_CONFIGS)
    except Exception as exc:  # noqa: BLE001 -- the embedding route failed: reported by type only
        print(f"error: the evaluation could not run ({type(exc).__name__})", file=sys.stderr)
        return 1
    report["model"] = args.model
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for c in report["configs"]:
        r, f, k = c["retrieval"], c["final_equivalent"], c["contradictions"]
        print(
            f"weight {c['title_weight']:.2f} threshold {c['threshold']:.3f}: candidates {c['candidates']}; retrieval precision {r['precision']} "
            f"recall {r['recall']}; final precision {f['precision']} recall {f['recall']}; false duplicates {len(c['false_duplicate_recommendations'])}, "
            f"missed {len(c['missed_duplicates'])}; contradictions detected {k['detected']}/{k['expected']} (retrieved {k['retrieved']}, "
            f"skipped wrongly {k['skipped_wrongly']}); beyond the candidate limit {c['candidate_limit']['duplicates_beyond_limit']}; "
            f"new judge calls {c['new_judge_calls']}"
        )
        for lang, entry in c["by_language"].items():
            dist = c["score_distribution"][lang]
            print(f"  {lang:<6} retrieval recall {entry['retrieval']['recall']}, final recall {entry['final']['recall']} precision "
                  f"{entry['final']['precision']}; duplicates {dist['duplicates']}, non-duplicates {dist['non_duplicates']}")  # fmt: skip
    j = report["judge"]
    tokens = j["tokens"] if j["tokens"] is not None else "unavailable (no answer reported usage)"
    print(
        f"model {j['requested_model']} (routed to {', '.join(j['routed_models']) or 'not reported'}): judge calls {j['calls']} (failed "
        f"{j['failed']}), verdicts {j['verdict_counts']}, latency {j['latency_s']}, tokens {tokens} ({j['calls_with_usage']} calls reported usage)"
    )
    print("PASS" if report["passed"] else "FAIL")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
