"""Runs the Stage 1 comparison and prints metrics only (never document text).

    python -m experiments.structure_eval.run --docs <dir> [--candidates A,B,C] [--client oracle|orchestrator] [--model M]
        [--runs N] [--user-id U] [--twin] [--out metrics.json]

--client oracle   answers B and C from the truth (no model): proves each representation can express the truth and that assembly and
                  scoring are right. Not a candidate result.
--client orchestrator  the real route: ORCHESTRATOR_URL and LLM_PROXY_BEARER from the environment (ingestion's own settings), the
                  user whose model connection is used in --user-id. Only the authorised operator runs this against production.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from experiments.structure_eval import docs as D
from experiments.structure_eval.harness import (
    Node,
    SchemaFailure,
    Unit,
    _norm,
    _title,
    assemble_b,
    assemble_c,
    candidate_a,
    run_model,
    score,
    signature,
    truth_nodes,
    twin_truth,
    units_of,
)

# The twin's gold tree: the copy the test suite and the image already carry (Dockerfile), never a second copy here.
TWIN_GOLD = (
    Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "tv_twin" / "tv_gold_tree.json"
)


def load(path: Path):
    from app.loaders.docx_loader import load_docx
    from app.loaders.pdf_loader import load_pdf
    from app.loaders.text_loader import load_markdown

    return {".docx": load_docx, ".pdf": load_pdf, ".md": load_markdown}[path.suffix](str(path))


def _depth(truth: list[Node], i: int) -> int:
    d, p = 1, truth[i].parent
    while p is not None:
        d += truth[p].kind == "section"
        p = truth[p].parent
    return d


def _starts(unit_text: str, truth: list[Node], used: set[int]) -> list[tuple[int, int]]:
    """(position in the unit, truth index) of every truth requirement, not yet placed, whose text begins in this unit."""
    out = []
    for i, n in enumerate(truth):
        if n.kind != "requirement" or i in used or _norm(n.text)[:30] not in _norm(unit_text):
            continue
        probe = f"{n.code} " if n.code else " ".join(n.text.split()[:5])
        pos = unit_text.find(probe) if probe.strip() != unit_text.strip() else 0
        if pos < 0 and n.code and unit_text.rstrip().endswith(n.code):
            pos = len(unit_text) - len(n.code)
        if pos >= 0:
            out.append((pos, i))
    return sorted(out)


def oracle(kind: str, units, truth: list[Node]) -> dict:
    """The answer a perfect model would give, derived from the truth (test aid only)."""
    sec_by_title = {_title(n.text): i for i, n in enumerate(truth) if n.kind == "section"}
    labels, sections, reqs, left = [], [], [], []
    open_text, used, seen_section = "", set(), False
    for u in units:
        s = (
            sec_by_title.get(_title(u.text))
            if u.kind in ("heading", "title", "paragraph")
            else None
        )
        starts = _starts(u.text, truth, used)
        used.update(i for _, i in starts)
        if s is not None:
            labels.append({"id": u.id, "role": "heading", "level": _depth(truth, s), "parts": []})
            sections.append(
                {
                    "key": f"s{s}",
                    "title_unit": u.id,
                    "parent": f"s{truth[s].parent}" if truth[s].parent is not None else None,
                }
            )
            open_text, seen_section = "", True
        elif (
            u.kind == "heading"
        ):  # a heading of a section that holds no requirement (context, back matter)
            labels.append({"id": u.id, "role": "heading", "level": 1, "parts": []})
            sections.append({"key": f"h{u.id}", "title_unit": u.id, "parent": None})
            open_text = ""
        elif starts:
            parts = []
            for pos, i in starts:
                n = truth[i]
                start = (
                    u.text[pos : pos + len(n.code)]
                    if n.code
                    else " ".join(u.text[pos:].split()[:5])
                )
                parts.append({"start": start, "code": n.code})
                parent = n.parent
                reqs.append(
                    {
                        "key": f"r{i}",
                        "unit": u.id,
                        "start": start,
                        "code": n.code,
                        "end_unit": u.id,
                        "parent": (
                            f"s{parent}" if truth[parent].kind == "section" else f"r{parent}"
                        )
                        if parent is not None
                        else None,
                    }
                )
                open_text = _norm(n.text)
            level = (
                2
                if truth[starts[0][1]].parent is not None
                and truth[truth[starts[0][1]].parent].kind == "requirement"
                else 1
            )
            labels.append({"id": u.id, "role": "requirement", "level": level, "parts": parts})
        elif open_text and _norm(u.text) and _norm(u.text) in open_text:
            labels.append({"id": u.id, "role": "continuation", "level": None, "parts": []})
            reqs[-1]["end_unit"] = u.id
        else:
            labels.append({"id": u.id, "role": "context", "level": None, "parts": []})
            open_text = ""
            if not seen_section:
                left.append({"from_unit": u.id, "to_unit": u.id})
    return (
        {"labels": labels}
        if kind == "B"
        else {"sections": sections, "requirements": reqs, "left_out": left}
    )


def clean_units(name: str) -> list[Unit]:
    """The document as its content model writes it, one unit per line, with no reader in between: the diagnostic that separates a
    reading failure from a semantic one. Same unit format as the reader's."""
    rows: list[tuple[str, str, int | None]] = []
    if name == "d2_hierarchy":
        rows.append(("title", D.D2_TITLE, None))
        for heading, level, reqs, paras in D.D2_LINES:
            if heading:
                rows.append(("heading", heading, level))
            rows += [("paragraph", f"{c} {t}", None) for c, t in reqs] + [
                ("paragraph", p, None) for p in paras
            ]
    elif name == "d3_tables":
        rows += [
            ("title", D.D3_TITLE, None),
            ("heading", "Navigation", 1),
            ("paragraph", "The receiver requirements are listed in the table below.", None),
            ("table_row", "ID | Requirement | Verification", None),
        ] + [("table_row", " | ".join(r), None) for r in D.D3_NAV]
        rows += [("heading", "Display", 1), ("table_row", "Requirement | Priority", None)] + [
            ("table_row", " | ".join(r), None) for r in D.D3_DISPLAY
        ]
        rows += [
            ("paragraph", "Reference values used by the display:", None),
            ("table_row", "Parameter | Value", None),
            ("table_row", "Update rate | 10 Hz", None),
            ("table_row", "Accuracy | 2.5 m", None),
        ]
    elif name == "d5_multi":
        for line in D.D5_MD.split("\n\n"):
            line = line.strip()
            if line.startswith("#"):
                hashes = len(line) - len(line.lstrip("#"))
                rows.append(
                    (
                        "title" if hashes == 1 else "heading",
                        line.lstrip("# "),
                        None if hashes == 1 else hashes - 1,
                    )
                )
            elif line:
                rows.append(("paragraph", line, None))
    else:
        title = {"d1_uncoded": D.D1_TITLE, "d4_hebrew": D.D4_TITLE}[name]
        rows.append(("title", title, None))

        def walk(entries, level):
            for e in entries:
                if e[0] in ("P", "S"):
                    rows.append(("heading", e[1], level))
                    rows.extend(("paragraph", p, None) for p in e[2])
                    if e[0] == "S":
                        walk(e[3], level + 1)
                else:
                    rows.append(("paragraph", f"{e[1]} {e[2]}" if e[1] else e[2], None))

        walk(D.TRUTH[name], 1)
    return [Unit(i, kind, text, level, None) for i, (kind, text, level) in enumerate(rows)]


def reader_missing(truth: list[Node], units) -> int:
    """Truth requirements whose statement is not in the units at all: lost before any candidate sees the document."""
    text = _norm(" ".join(u.text for u in units))
    return sum(1 for n in truth if n.kind == "requirement" and _norm(n.text)[:40] not in text)


def failure_kind(exc: Exception) -> str:
    import httpx

    if isinstance(exc, SchemaFailure):
        return f"schema:{exc}"
    if isinstance(exc, (httpx.HTTPError,)):
        return "transport"
    return f"other:{type(exc).__name__}"


def client_from_env(model: str | None):
    from app.config import settings
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient

    return OrchestratorLlmClient(
        settings.orchestrator_url, settings.llm_proxy_bearer, model=model, seed=None
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--docs", required=True)
    ap.add_argument("--candidates", default="A,B,C")
    ap.add_argument("--client", choices=["oracle", "orchestrator"], default="oracle")
    ap.add_argument("--model")
    ap.add_argument("--user-id")
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument(
        "--twin", action="store_true", help="also run the TV twin PDF (regression fixture)"
    )
    ap.add_argument("--only", help="comma-separated document names")
    ap.add_argument(
        "--clean",
        action="store_true",
        help="diagnostic: B and C read the content model directly, bypassing the reader",
    )
    ap.add_argument("--out")
    a = ap.parse_args()
    folder = Path(a.docs)
    cases = {name: (folder / file, truth_nodes(D.TRUTH[name])) for name, file in D.FILES.items()}
    if a.twin and not a.clean:
        cases["tv_twin"] = (
            folder / "tv_twin_spec.pdf",
            twin_truth(json.loads(TWIN_GOLD.read_text())),
        )
    if a.only:
        cases = {k: v for k, v in cases.items() if k in a.only.split(",")}
    client = client_from_env(a.model) if a.client == "orchestrator" else None
    report: dict = {
        "client": a.client,
        "model": a.model,
        "runs": a.runs,
        "input": "clean content model" if a.clean else "reader",
        "note": "A is the existing engine with no model and no rulebook (a no-model baseline), not the AI-assisted production path",
        "independent_documents": {},
        "regression_tv_twin": {},
    }
    for name, (path, truth) in cases.items():
        doc = load(path)
        units = clean_units(name) if a.clean else units_of(doc)
        source = " ".join(u.text for u in units)
        entry: dict = {
            "units": len(units),
            "reader_missing_requirements": 0 if a.clean else reader_missing(truth, units),
        }
        for cand in a.candidates.split(","):
            if cand == "A" and a.clean:
                continue  # A has its own reader: a clean-input run does not apply
            runs_out, sigs = [], []
            for _ in range(a.runs if cand != "A" else 1):
                try:
                    if cand == "A":
                        result = candidate_a(doc)
                    elif a.client == "oracle":
                        result = (assemble_b if cand == "B" else assemble_c)(
                            units, oracle(cand, units, truth)
                        )
                    else:
                        result = run_model(cand, units, client, a.user_id)
                except Exception as exc:  # noqa: BLE001 -- classified and reported, never hidden; never the message (it may quote the document)
                    runs_out.append(
                        {
                            "failed": failure_kind(exc),
                            "status": getattr(getattr(exc, "response", None), "status_code", None),
                        }
                    )
                    continue
                metrics = score(truth, result, source)
                metrics["assembly_issues"] = sorted({w.split(":")[0] for w in result.warnings})
                runs_out.append(metrics)
                sigs.append(signature(result))
            entry[("A_no_model_baseline" if cand == "A" else cand)] = {
                "runs": runs_out,
                "failed_calls": sum(1 for r in runs_out if "failed" in r),
                "structure_identical_across_runs": f"{sigs.count(sigs[0])}/{len(sigs)}"
                if sigs
                else "0/0",
            }
        report["regression_tv_twin" if name == "tv_twin" else "independent_documents"][name] = entry
        print(name, json.dumps(entry), flush=True)
    if a.out:
        Path(a.out).write_text(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    sys.exit(main())
