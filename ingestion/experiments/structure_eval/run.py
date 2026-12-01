"""Runs the structure evaluation and prints metrics only (numbers, failure classes and identifiers of synthetic requirements; never
document text).

    python -m experiments.structure_eval.run --docs <dir> [--candidates A,C] [--client oracle|orchestrator] [--model M]
        [--user-id U] [--runs N] [--twin] [--clean] [--only d1,..] [--window-chars N] [--out metrics.json]

A  the existing engine with no model and no rulebook: a no-model baseline, not the AI-assisted production path.
C  the new engine (app.structure.engine), reading through --client.

--client oracle        answers derived from the truth (no model): proves the engine can express every expected structure and that the
                       scoring is right. Not a candidate result.
--client orchestrator  the real route (ORCHESTRATOR_URL and LLM_PROXY_BEARER from ingestion's environment; --user-id is the bare app user
                       id whose model connection is used). Only the authorised operator runs this against production.
--clean                C reads the document as its content model writes it, bypassing the file reader (reading vs understanding).
--window-chars         the engine's window size; small values test long-document window boundaries.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from app.structure.engine import Ask, StructureReadFailed, Unit, client_ask, units_of
from experiments.structure_eval import docs as D
from experiments.structure_eval.harness import (
    Node,
    _norm,
    _title,
    candidate_a,
    candidate_c,
    output_signature,
    run_differences,
    run_view,
    score,
    signature,
    truth_nodes,
    twin_truth,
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


def truth_of(name: str) -> list[Node]:
    if name == "tv_twin":
        return twin_truth(json.loads(TWIN_GOLD.read_text()))
    nodes = truth_nodes(D.TRUTH[name])
    if name in ("d6_file2_shape", "d7_large_nested", "d9_uncoded_after_trace", "d10_uncoded_in_dense_trace"):
        trace = {
            "d7_large_nested": D.D7_TRACE,
            "d9_uncoded_after_trace": D.D9_TRACE,
            "d10_uncoded_in_dense_trace": D.D10_TRACE,
        }.get(name) or {code: t for _, _, reqs in D.D6_LINES for code, _, t, _ in reqs}
        for n in nodes:
            n.trace = trace.get(n.code or "", "")
    return nodes


def oracle_ask(units: list[Unit], truth: list[Node]) -> Ask:
    """The answers a perfect model would give, window by window, derived from the truth (test aid only)."""
    from app.structure.engine import find_end, find_start

    by_id = {u.id: u for u in units}
    sec_by_title = {_title(n.text): i for i, n in enumerate(truth) if n.kind == "section"}
    placed: set[int] = set()
    state = {"seen_section": False}

    def first(text: str, n: int = 5) -> str:
        return " ".join(text.split()[:n])

    def last(text: str, n: int = 4) -> str:
        return " ".join(text.split()[-n:])

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        open_sections: dict[str, str] = {}  # title -> key
        open_reqs: dict[int, str] = {}  # truth index -> key
        if "Units:\n" in user:
            head, user = user.split("Units:\n", 1)
            block = None
            for line in head.splitlines():
                if line.startswith("Open sections"):
                    block = "s"
                elif line.startswith("Open requirements"):
                    block = "r"
                elif " | " in line:
                    key, rest = line.split(" | ", 1)
                    if block == "s":
                        open_sections[_title(rest)] = key
                    else:
                        open_reqs[int(key.rsplit("r", 1)[1])] = key
        window = [by_id[int(m.group(1))] for m in re.finditer(r"^\[(\d+)\]", user, re.M)]
        sections, reqs, attachments, left = [], [], [], []
        emitted: set[str] = set()

        def parent_key(p: int | None) -> str | None:
            if p is None:
                return None
            own = f"{'s' if truth[p].kind == 'section' else 'r'}{p}"
            if own in emitted:
                return own
            return (
                open_sections.get(_title(truth[p].text))
                if truth[p].kind == "section"
                else open_reqs.get(p)
            )

        owner: tuple[str, Node] | None = None
        if open_reqs:
            i = max(open_reqs, key=lambda i: list(open_reqs).index(i))
            owner = (open_reqs[i], truth[i])
        for u in window:
            s = (
                sec_by_title.get(_title(u.text))
                if u.kind in ("heading", "title", "paragraph")
                else None
            )
            starts = []
            for i, n in enumerate(truth):
                if n.kind == "requirement" and i not in placed:
                    at = find_start(u.text, first(n.text))
                    if at >= 0 and _norm(n.text) in _norm(u.text[at:]):
                        starts.append((at, i))
            starts.sort()
            if s is not None:
                sections.append(
                    {"key": f"s{s}", "title_unit": u.id, "parent": parent_key(truth[s].parent)}
                )
                emitted.add(f"s{s}")
                state["seen_section"], owner = True, None
            elif u.kind == "heading":  # a section that holds no requirement (context, back matter)
                sections.append({"key": f"h{u.id}", "title_unit": u.id, "parent": None})
                owner = None
            elif starts:
                end = 0
                for at, i in starts:
                    n = truth[i]
                    placed.add(i)
                    end = find_end(u.text, last(n.text), at)
                    reqs.append({"key": f"r{i}", "unit": u.id, "start": first(n.text), "code": n.code, "end_unit": u.id,
                                 "end": last(n.text), "parent": parent_key(n.parent)})  # fmt: skip
                    emitted.add(f"r{i}")
                    owner = (f"r{i}", n)
                rest = u.text[end:].strip(" |")
                if rest.startswith("Note") and owner:
                    attachments.append(
                        {
                            "unit": u.id,
                            "start": first(rest, 2),
                            "end": last(rest),
                            "kind": "note",
                            "owner": owner[0],
                        }
                    )
            elif (
                owner
                and owner[1].trace
                and any(t in u.text for t in owner[1].trace.replace(",", " ").split())
            ):
                attachments.append(
                    {
                        "unit": u.id,
                        "start": first(u.text, 2),
                        "end": last(u.text),
                        "kind": "trace",
                        "owner": owner[0],
                    }
                )
            elif owner and u.text.startswith("Note"):
                attachments.append(
                    {
                        "unit": u.id,
                        "start": first(u.text, 2),
                        "end": last(u.text),
                        "kind": "note",
                        "owner": owner[0],
                    }
                )
            elif not state["seen_section"]:
                left.append({"from_unit": u.id, "to_unit": u.id})
        return {
            "sections": sections,
            "requirements": reqs,
            "attachments": attachments,
            "left_out": left,
        }, {}

    return ask


def clean_units(name: str) -> list[Unit]:
    """The document as its content model writes it, one unit per line, with no reader in between: the diagnostic that separates a
    reading failure from a semantic one."""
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
        rows += [("heading", "Display", 1), ("table_row", "Requirement | Priority", None)]
        rows += [("table_row", " | ".join(r), None) for r in D.D3_DISPLAY]
        rows += [
            ("paragraph", "Reference values used by the display:", None),
            ("table_row", "Parameter | Value", None),
            ("table_row", "Update rate | 10 Hz", None),
            ("table_row", "Accuracy | 2.5 m", None),
        ]
    elif name == "d6_file2_shape":
        rows += [("title", D.D6_TITLE, None), ("heading", "1 SCOPE [SRS-SCP]", 1)]
        rows.append(
            (
                "paragraph",
                "This specification states the software requirements of the flight data function.",
                None,
            )
        )
        rows.append(("heading", "2 ABBREVIATIONS [SRS-ABR]", 1))
        rows += [("table_row", f"{t} | {m}", None) for t, m in D.D6_ABBREVIATIONS]
        for heading, _bar, reqs in D.D6_LINES:
            rows.append(("heading", heading, heading.split()[0].count(".") + 1))
            for code, text, trace, _ in reqs:
                rows += [
                    ("paragraph", f"{code} {text}", None),
                    ("paragraph", f"FDF Requirements: {trace}", None),
                ]
    elif name in ("d5_multi", "d8_heading_coded", "d9_uncoded_after_trace", "d10_uncoded_in_dense_trace"):
        text = {
            "d5_multi": D.D5_MD,
            "d8_heading_coded": D.D8_MD,
            "d9_uncoded_after_trace": D.D9_MD,
            "d10_uncoded_in_dense_trace": D.D10_MD,
        }[name]
        titled = name != "d8_heading_coded"  # D8's top-level "#" lines are headings: it has no title
        for line in text.split("\n\n"):
            line = line.strip()
            if line.startswith("#"):
                hashes = len(line) - len(line.lstrip("#"))
                level = hashes - 1 if titled else hashes
                rows.append(
                    (
                        "title" if titled and hashes == 1 else "heading",
                        line.lstrip("# "),
                        None if titled and hashes == 1 else level,
                    )
                )
            elif line:
                rows.append(("paragraph", line, None))
    else:
        titles = {"d1_uncoded": D.D1_TITLE, "d4_hebrew": D.D4_TITLE, "d7_large_nested": D.D7_TITLE}
        rows.append(("title", titles[name], None))

        def walk(entries, level):
            for e in entries:
                if e[0] in ("P", "S"):
                    rows.append(("heading", e[1], level))
                    rows.extend(("paragraph", p, None) for p in e[2])
                    if e[0] == "S":
                        walk(e[3], level + 1)
                else:
                    rows.append(("paragraph", f"{e[1]} {e[2]}" if e[1] else e[2], None))
                    if name == "d7_large_nested" and e[1] in D.D7_TRACE:
                        rows.append(("paragraph", f"Derived from: {D.D7_TRACE[e[1]]}", None))
                    walk(e[3], level)

        walk(D.TRUTH[name], 1)
    return [Unit(i, kind, text, level, None) for i, (kind, text, level) in enumerate(rows)]


def reader_missing(truth: list[Node], units) -> int:
    """Truth requirements whose statement is not in the units at all: lost before any candidate sees the document."""
    text = _norm(" ".join(u.text for u in units))
    return sum(1 for n in truth if n.kind == "requirement" and _norm(n.text)[:40] not in text)


def failure_kind(exc: Exception) -> str:
    import httpx

    if isinstance(exc, StructureReadFailed):
        return "schema:" + "+".join(exc.problems)
    if isinstance(exc, httpx.HTTPError):
        return "transport"
    return f"other:{type(exc).__name__}"


def client_from_env(model: str | None):
    from app.config import settings
    from app.survey.orchestrator_llm_client import OrchestratorLlmClient

    return OrchestratorLlmClient(
        settings.orchestrator_url, settings.llm_proxy_bearer, model=model, seed=None
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--docs", required=True)
    ap.add_argument("--candidates", default="A,C")
    ap.add_argument("--client", choices=["oracle", "orchestrator"], default="oracle")
    ap.add_argument("--model")
    ap.add_argument("--user-id")
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument(
        "--twin",
        action="store_true",
        help="also run the TV twin PDF (regression fixture, reported separately)",
    )
    ap.add_argument("--only", help="comma-separated document names")
    ap.add_argument(
        "--clean",
        action="store_true",
        help="C reads the content model directly, bypassing the file reader",
    )
    ap.add_argument("--window-chars", type=int, default=None, help="window size in characters (default: the engine's, 12000)")
    ap.add_argument(
        "--large",
        action="store_true",
        help="also read the larger document (multi-window time, tokens, context growth)",
    )
    ap.add_argument("--out")
    a = ap.parse_args()
    folder = Path(a.docs)
    files = {**D.FILES, **D.LARGE}
    names = (
        list(D.FILES)
        + (list(D.LARGE) if a.large else [])
        + (["tv_twin"] if a.twin and not a.clean else [])
    )
    if a.only:
        names = [n for n in names if n in a.only.split(",")]
    client = client_from_env(a.model) if a.client == "orchestrator" else None
    # The model's own answer budget caps the window size, as in the engine's production use (None for the oracle).
    answer_budget = None
    if client is not None:
        from app.leveling.model_caps import output_token_budget

        answer_budget = output_token_budget(a.model)
    report: dict = {
        "client": a.client,
        "model": a.model,
        "runs": a.runs,
        "input": "clean content model" if a.clean else "reader",
        "window_chars": a.window_chars or "engine default",
        "note": "A is the existing engine with no model and no rulebook (a no-model baseline), not the AI-assisted production path",
        "independent_documents": {},
        "regression_tv_twin": {},
    }
    for name in names:
        path = folder / ("tv_twin_spec.pdf" if name == "tv_twin" else files[name])
        truth = truth_of(name)
        doc = load(path)
        units = clean_units(name) if a.clean else units_of(doc)
        source = " ".join(u.text for u in units)
        entry: dict = {
            "units": len(units),
            "reader_missing_requirements": 0 if a.clean else reader_missing(truth, units),
            "units_with_margin_mark": sum(1 for u in units if u.mark),
        }
        for cand in a.candidates.split(","):
            if cand == "A" and a.clean:
                continue  # A has its own reader: a clean-input run does not apply
            runs_out, sigs, outputs, views = [], [], [], []
            for _ in range(a.runs if cand != "A" else 1):
                try:
                    if cand == "A":
                        result = candidate_a(doc)
                    else:
                        ask = (
                            oracle_ask(units, truth)
                            if a.client == "oracle"
                            else client_ask(client, a.user_id)
                        )
                        result = candidate_c(units, ask, a.window_chars, answer_budget)
                except Exception as exc:  # noqa: BLE001 -- classified and reported, never hidden; never the message (it may quote the document)
                    runs_out.append(
                        {
                            "failed": failure_kind(exc),
                            "status": getattr(getattr(exc, "response", None), "status_code", None),
                        }
                    )
                    continue
                metrics = score(truth, result, source)
                metrics["issues"] = sorted({w.split(":")[0] for w in result.warnings})
                runs_out.append(metrics)
                sigs.append(signature(result))
                outputs.append(output_signature(result))
                views.append(run_view(result))
            entry["A_no_model_baseline" if cand == "A" else cand] = {
                "runs": runs_out,
                "failed_calls": sum(1 for r in runs_out if "failed" in r),
                "structure_identical_across_runs": f"{sigs.count(sigs[0])}/{len(sigs)}"
                if sigs
                else "0/0",
                # Identical structure is not identical output: this one also compares statements, Customer IDs, notes and trace.
                "output_identical_across_runs": f"{outputs.count(outputs[0])}/{len(outputs)}" if outputs else "0/0",
                **(run_differences(views) if len(views) > 1 else {}),
            }
        report["regression_tv_twin" if name == "tv_twin" else "independent_documents"][name] = entry
        print(name, json.dumps(entry, ensure_ascii=False), flush=True)
    if a.out:
        Path(a.out).write_text(json.dumps(report, indent=2, ensure_ascii=False))
    # A failed call is a failed probe: the exit code says so, whatever the metrics of the runs that did finish.
    failed = sum(
        candidate.get("failed_calls", 0)
        for group in ("independent_documents", "regression_tv_twin")
        for entry in report[group].values()
        for candidate in entry.values()
        if isinstance(candidate, dict)
    )
    if failed:
        print(f"{failed} failed call(s): see failed_calls in the report", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
