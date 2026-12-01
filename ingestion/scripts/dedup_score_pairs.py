"""Scores labelled TEXT pairs with an embedding model and reports how well the duplicate check separates them (see app/dedup/pair_scoring.py).

    .venv/bin/python scripts/dedup_score_pairs.py scripts/samples/dedup_pairs_draft.jsonl --env-file ../.env --threshold 0.90
    .venv/bin/python scripts/dedup_score_pairs.py pairs.jsonl --env-file ../.env --save scores.jsonl
    .venv/bin/python scripts/dedup_score_pairs.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --env-file ../.env \
        --title-weight 0.5 --title-weight 0.25 --title-weight 0

--sweep reports every threshold from 0.70 to 0.95 in steps of 0.05 for each weight, on the same vectors. Every figure here is candidate
retrieval only (similarity at or above the threshold); the duplicate judge, which makes the final decision on a candidate, is not run.

--title-weight (repeatable) is the title's share of the blended vector: 0.5 is what the real check uses, 0 is the text alone. The texts are
embedded once and every weight is reported on the same vectors. It changes only this measurement, never the check.

Reads EMBED_BASE_URL, EMBED_PATH, EMBED_MODEL and LLM_API_KEY from the environment or --env-file (the key is never printed) and calls an
Ollama-shaped /api/embed endpoint, which is what local development uses. Inside the ingestion container, --via-orchestrator --user-id <id>
embeds through the orchestrator's /llm/embed instead: the same route, credential and embedding model the real duplicate check uses (no
EMBED_* settings needed). The scores can be saved and read again with scripts/dedup_eval.py.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings  # noqa: E402
from app.dedup.evaluation import LabelledPair, _row, average_precision, evaluate  # noqa: E402
from app.dedup.orchestrator_embed_client import OrchestratorEmbedClient  # noqa: E402
from app.dedup.pair_scoring import load_text_pairs, ollama_embedder, score_pairs  # noqa: E402


def read_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
    return values


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pairs", type=Path, help="JSON-lines file of labelled text pairs")
    parser.add_argument("--env-file", type=Path, help="a .env file with the EMBED_* settings and LLM_API_KEY")
    parser.add_argument("--threshold", type=float, default=0.90, help="the threshold in use today (default 0.90)")
    parser.add_argument("--save", type=Path, help="write the scored pairs here (JSON lines) for dedup_eval.py; with several weights, the first")
    parser.add_argument(
        "--via-orchestrator",
        action="store_true",
        help="embed through the orchestrator's /llm/embed (inside the ingestion container), as the real check does",
    )
    parser.add_argument("--user-id", help="with --via-orchestrator: the user whose model connection embeds (required there)")
    parser.add_argument("--sweep", action="store_true", help="also report thresholds 0.70 to 0.95 in steps of 0.05, per weight")
    parser.add_argument(
        "--title-weight",
        type=float,
        action="append",
        dest="title_weights",
        help="the title's share of the blended vector, 0 to 1 (repeatable; default 0.5, what the real check uses)",
    )
    args = parser.parse_args(argv)

    env = {**(read_env_file(args.env_file) if args.env_file else {}), **os.environ}
    if args.via_orchestrator:
        if not args.user_id:
            print("error: --via-orchestrator needs --user-id", file=sys.stderr)
            return 2
    else:
        missing = [key for key in ("EMBED_BASE_URL", "EMBED_MODEL") if not env.get(key)]
        if missing:
            print(f"error: {', '.join(missing)} not set (use --env-file or the environment)", file=sys.stderr)
            return 2

    weights = args.title_weights or [0.5]
    try:
        rows = load_text_pairs(args.pairs)
        embed = remembering(
            orchestrator_embedder(args.user_id)
            if args.via_orchestrator
            else ollama_embedder(env["EMBED_BASE_URL"], env.get("EMBED_PATH", "/api/embed"), env["EMBED_MODEL"], env.get("LLM_API_KEY"))
        )
        runs = []
        for weight in weights:
            scored = score_pairs(rows, embed, title_weight=weight)
            report = evaluate([LabelledPair(s["score"], s["label"], s["lang"], s["source"]) for s in scored], args.threshold)
            runs.append((weight, scored, report))
    except (ValueError, OSError, RuntimeError, httpx.HTTPError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.save:
        args.save.write_text("".join(json.dumps(s, ensure_ascii=False) + "\n" for s in runs[0][1]), encoding="utf-8")
    model = settings.embed_model if args.via_orchestrator else env["EMBED_MODEL"]
    for weight, scored, report in runs:
        print_report(model, weight, scored, report)
        if args.sweep:
            print_sweep(scored)
    return 0


SWEEP_THRESHOLDS = [round(0.70 + 0.05 * step, 2) for step in range(6)]
# The within-job conflict detector selects a pair for its judge at this blended similarity (app.leveling.conflict_detection).
CONFLICT_GATE = 0.85


def print_sweep(scored: list[dict]) -> None:
    """Candidate retrieval at each threshold: overall, then per language; then the score of each conflict case against the conflict
    detector's own selection gate. Retrieval only: the judges are not run."""
    pairs = [LabelledPair(s["score"], s["label"], s["lang"], s["source"]) for s in scored]
    print("  candidate retrieval (embedding similarity only; the duplicate judge is not run)")
    for threshold in SWEEP_THRESHOLDS:
        row = _row(pairs, threshold)
        print(
            f"  at {threshold:.2f}: precision {row.precision:.3f}  recall {row.recall:.3f}  F0.5 {row.f_half:.3f}  "
            f"(non-duplicates selected {row.false_positive}, duplicates not selected {row.false_negative})"
        )
    for lang in sorted({p.lang for p in pairs}):
        subset = [p for p in pairs if p.lang == lang]
        ranked = f"average precision {average_precision(subset):.3f}" if any(p.label == 1 for p in subset) else "no duplicate pairs"
        recalls = "  ".join(f"{t:.2f}:{_row(subset, t).recall:.2f}" for t in SWEEP_THRESHOLDS)
        print(f"  {lang:<6} {ranked}; recall by threshold {recalls}")
    for s in scored:
        if "conflict case" in s.get("case", ""):
            selected = "selected" if s["score"] >= CONFLICT_GATE else "not selected"
            print(f"  conflict case ({s['case']}): similarity {s['score']:.3f}, {selected} for the conflict judge (gate {CONFLICT_GATE})")


def orchestrator_embedder(user_id: str):
    """Embeds through the orchestrator's /llm/embed with the ingestion service's own settings, a few texts per call (as the real
    index update does), for one user's connection."""
    client = OrchestratorEmbedClient(settings.orchestrator_url, settings.llm_proxy_bearer)

    def embed(texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for start in range(0, len(texts), 32):
            vectors.extend(client.embed(texts[start : start + 32], user_id=user_id))
        return vectors

    return embed


def remembering(embed):
    """The same embedding function, asked once per distinct text: every weight is then scored on the same vectors, with one model pass."""
    known: dict[str, list[float]] = {}

    def embed_once(texts: list[str]) -> list[list[float]]:
        new = list(dict.fromkeys(t for t in texts if t not in known))
        if new:
            known.update(zip(new, embed(new), strict=True))
        return [known[t] for t in texts]

    return embed_once


def print_report(model: str, weight: float, scored: list[dict], report) -> None:
    dups = sorted(s["score"] for s in scored if s["label"] == 1)
    nons = sorted(s["score"] for s in scored if s["label"] == 0)
    print(f"model {model}, title weight {weight:.2f}{' (text only)' if weight == 0 else ''}: {report.positives} duplicate pairs, {report.negatives} non-duplicate pairs, average precision {report.average_precision:.3f}")
    print(f"duplicates score {dups[0]:.3f} to {dups[-1]:.3f} (median {dups[len(dups) // 2]:.3f}); near-misses score {nons[0]:.3f} to {nons[-1]:.3f} (highest {nons[-1]:.3f})")
    for label, row in (("In use today" if weight == 0.5 else "At threshold", report.at_current), ("Best by F0.5", report.best)):
        print(
            f"{label:<14} threshold {row.threshold:.3f}  precision {row.precision:.3f}  recall {row.recall:.3f}  F0.5 {row.f_half:.3f}  "
            f"(wrongly skipped {row.false_positive}, missed {row.false_negative})"
        )
    for lang, row in report.by_language.items():
        print(f"  {lang:<6} at {row.threshold:.2f}: precision {row.precision:.3f}  recall {row.recall:.3f}  (wrongly skipped {row.false_positive}, missed {row.false_negative})")


if __name__ == "__main__":
    raise SystemExit(main())
