"""Structure evaluation: candidates produce one canonical structure and are scored against truth written independently (docs.py,
the TV twin gold tree):

    A  the existing engine, unchanged (build_baseline_tree, no rulebook): a no-model baseline
    C  the new engine (app.structure.engine): the model names sections and requirements by reference, code assembles and checks

Nothing in app/ imports this module.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
import unicodedata
from dataclasses import dataclass, field

from app.canonical.model import CanonicalDoc

# --- canonical structure ------------------------------------------------------------------------------------------------------------


@dataclass
class Node:
    kind: str  # "section" | "requirement"
    text: str  # a section's title; a requirement's verbatim text
    code: str | None = None
    parent: int | None = None  # index into the node list
    trace: str = ""  # a requirement's trace references (truth: the referenced codes; prediction: its trace units' text)
    notes: str = ""  # a requirement's notes (predictions only): kept apart from trace, so a note is never compared as a trace reference
    unit: int | None = None  # where it starts (predictions only), for diagnostics


@dataclass
class Result:
    nodes: list[Node]
    warnings: list[str] = field(default_factory=list)
    unaccounted: list[int] = field(default_factory=list)  # unit ids no part of the answer covers
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    seconds: float = 0.0
    windows: int = 0


# --- candidate A: the existing engine -----------------------------------------------------------------------------------------------


def candidate_a(doc: CanonicalDoc) -> Result:
    from app.leveling.tree_builder import build_baseline_tree

    start = time.monotonic()
    tree = build_baseline_tree(doc, None)
    index = {n.local_id: i for i, n in enumerate(tree.nodes)}
    nodes = [
        Node(
            "requirement" if n.type.value == "Requirement" else "section",
            n.description if n.type.value == "Requirement" else (n.source_title or n.title),
            n.customer_id,
            index.get(n.parent_local_id) if n.parent_local_id else None,
        )
        for n in tree.nodes
    ]
    return Result(
        nodes, sorted({w.kind.value for w in tree.warnings}), seconds=time.monotonic() - start
    )


def _strip_code(text: str, code: str | None) -> str:
    return text[len(code) :].lstrip(" :.-–—|") if code and text.startswith(code) else text


def candidate_c(doc_units, ask_fn, max_chars: int | None = None, answer_budget_tokens: int | None = None) -> Result:
    """Candidate C through the real engine (app.structure.engine): the same code that would run in production once activated."""
    from app.structure.engine import read_structure

    start = time.monotonic()
    st = read_structure(doc_units, ask_fn, max_chars=max_chars, answer_budget_tokens=answer_budget_tokens)
    by_unit = {u.id: u for u in doc_units}
    nodes: list[Node] = []
    index: dict[str, int] = {}
    for sec in st.sections:
        index[sec.key] = len(nodes)
        nodes.append(Node("section", by_unit[sec.title_unit].text[slice(*sec.span(by_unit))], None, None, unit=sec.title_unit))
    for req in st.requirements:
        index[req.key] = len(nodes)
        trace = " ".join(st.text(span) for span in req.trace)
        notes = " ".join(st.text(span) for span in req.notes)
        nodes.append(Node("requirement", req.statement, req.code, None, trace=trace, notes=notes, unit=req.unit))
    for entry in [*st.sections, *st.requirements]:
        if entry.parent in index:
            nodes[index[entry.key]].parent = index[entry.parent]
    result = Result(
        nodes, list(st.issues), [], st.calls, st.input_tokens, st.output_tokens, windows=st.windows
    )
    result.seconds = time.monotonic() - start
    return result


# --- scoring ------------------------------------------------------------------------------------------------------------------------

_NUMBER = re.compile(r"^\s*(?:\d+(?:\.\d+)*|[A-Za-z](?:\.\d+)+)[.)]?\s+")
_TAGS = re.compile(r"<[^>]+>")


def _norm(text: str) -> str:
    text = unicodedata.normalize("NFKC", _TAGS.sub(" ", text or ""))
    return " ".join(text.replace("|", " ").split()).casefold()


def _title(text: str) -> str:
    return _norm(_NUMBER.sub("", text or "", count=1))


def truth_nodes(entries: list) -> list[Node]:
    """docs.py truth (or the twin gold) as canonical nodes; sections holding no requirement are dropped."""
    nodes: list[Node] = []

    def holds(entry) -> bool:
        return entry[0] == "R" or (entry[0] == "S" and any(holds(c) for c in entry[3]))

    def walk(entries, parent):
        for e in entries:
            if e[0] == "S" and holds(e):
                nodes.append(Node("section", e[1], None, parent))
                walk(e[3], len(nodes) - 1)
            elif e[0] == "R":
                nodes.append(Node("requirement", e[2], e[1], parent))
                walk(e[3], len(nodes) - 1)

    walk(entries, None)
    return nodes


def _gold_trace(description: str) -> str:
    """The codes the gold lists under "Satisfies:" (the trace references), space-separated."""
    lines = description.split("\n")
    if "Satisfies:" not in lines:
        return ""
    out = []
    for line in lines[lines.index("Satisfies:") + 1 :]:
        if not line.strip() or line.strip().endswith(":"):
            break
        out.append(line.strip())
    return " ".join(out)


def twin_truth(gold: dict) -> list[Node]:
    index = {n["id"]: i for i, n in enumerate(gold["nodes"])}
    return [
        Node(
            "requirement" if n["type"] == "Requirement" else "section",
            # The gold descriptions are the current engine's output (parts reordered, dashes normalised): only their first line, the
            # requirement's own statement, is verbatim source text, so that is what is scored as the statement.
            n["description"].split("\n")[0]
            if n["type"] == "Requirement"
            else _NUMBER.sub(
                "", n.get("source_section") or n.get("original_title") or n["title"], count=1
            ),
            n.get("customer_id"),
            index.get(n["parent"]) if n.get("parent") else None,
            trace=_gold_trace(n["description"]) if n["type"] == "Requirement" else "",
        )
        for n in gold["nodes"]
    ]


def _label(nodes: list[Node], i: int | None) -> str | None:
    if i is None:
        return None
    n = nodes[i]
    return (
        ("S:" + _title(n.text))
        if n.kind == "section"
        else ("R:" + _norm(_strip_code(n.text, n.code)))
    )


def _req_match(truth: str, pred: str) -> str | None:
    """'exact', 'match' (the prediction starts with the truth text, or holds it with bounded extra text: an identifier, a table cell, a
    note, a trace line) or None. A prediction that swallows the next requirement still matches its own, but the next one is then missed."""
    t, p = _norm(truth), _norm(pred)
    if not t:
        return None
    if t == p:
        return "exact"
    if p.startswith(t) or (t in p and len(p) <= 1.6 * len(t) + 25):
        return "match"
    return None


def _section_hierarchy(truth: list[Node], pred: list[Node]) -> dict:
    """The section tree itself, scored against the truth (requirement parents alone can be right while the tree is wrong: "2 Power"
    under "1 General"). Sections are matched by title. section_parent_accuracy: matched sections whose parent section is the truth's;
    section_depth_accuracy: whose depth is; root_accuracy: agreement on which sections are at the top (Jaccard); section_order_accuracy:
    matched sections in the truth's order; empty_sections: predicted sections with no requirement below (they are not Azure DevOps items)."""

    def info(nodes: list[Node]) -> dict[str, tuple[str | None, int]]:
        out: dict[str, tuple[str | None, int]] = {}
        for i, n in enumerate(nodes):
            if n.kind != "section":
                continue
            parent, depth, seen = n.parent, 0, {i}
            while parent is not None and nodes[parent].kind != "section" and parent not in seen:
                seen.add(parent)
                parent = nodes[parent].parent
            title = _title(nodes[parent].text) if parent is not None and nodes[parent].kind == "section" else None
            up = parent
            while up is not None and up not in seen:
                seen.add(up)
                depth += 1
                up = nodes[up].parent
            out.setdefault(_title(n.text), (title, depth))
        return out

    t, p = info(truth), info(pred)
    matched = [k for k in t if k in p]
    roots_t, roots_p = {k for k in matched if t[k][0] is None}, {k for k in matched if p[k][0] is None}
    order_t = [k for k in t if k in p]
    order_p = [k for k in p if k in t]
    has_req: set[int] = set()
    for i, n in enumerate(pred):
        if n.kind == "requirement":
            up, seen = n.parent, set()
            while up is not None and up not in seen:
                seen.add(up)
                has_req.add(up)
                up = pred[up].parent
    return {
        "section_parent_accuracy": round(sum(t[k][0] == p[k][0] for k in matched) / len(matched), 3) if matched else None,
        "section_depth_accuracy": round(sum(t[k][1] == p[k][1] for k in matched) / len(matched), 3) if matched else None,
        "root_accuracy": round(len(roots_t & roots_p) / len(roots_t | roots_p), 3) if roots_t | roots_p else None,
        "section_order_accuracy": round(sum(a == b for a, b in zip(order_t, order_p)) / len(order_t), 3) if order_t else None,
        "empty_sections": sum(1 for i, n in enumerate(pred) if n.kind == "section" and i not in has_req),
    }


def score(truth: list[Node], pred: Result, source_text: str) -> dict:
    t_reqs = [i for i, n in enumerate(truth) if n.kind == "requirement"]
    p_reqs = [i for i, n in enumerate(pred.nodes) if n.kind == "requirement"]
    pairs: dict[int, int] = {}
    exact = 0
    used: set[int] = set()
    for ti in t_reqs:
        for pi in p_reqs:
            if pi in used:
                continue
            m = _req_match(
                _strip_code(truth[ti].text, truth[ti].code),
                _strip_code(pred.nodes[pi].text, pred.nodes[pi].code),
            )
            if m:
                pairs[ti] = pi
                used.add(pi)
                exact += m == "exact"
                break
    found = len(pairs)

    def parent_ok(ti: int, pi: int) -> bool:
        tl, pl = _label(truth, truth[ti].parent), _label(pred.nodes, pred.nodes[pi].parent)
        if tl is None or pl is None:
            return tl == pl
        if tl.startswith("R:") and pl.startswith("R:"):
            return bool(_req_match(tl[2:], pl[2:]))
        return tl == pl

    parent_correct = sum(parent_ok(t, p) for t, p in pairs.items())
    with_code = [t for t in pairs if truth[t].code]
    code_ok = sum(1 for t in with_code if (pred.nodes[pairs[t]].code or "") == truth[t].code)
    invented_codes = sum(
        1
        for p in p_reqs
        if pred.nodes[p].code and _norm(pred.nodes[p].code) not in _norm(source_text)
    )
    src = _norm(source_text)
    not_in_source = sum(
        1
        for p in p_reqs
        if _norm(_strip_code(pred.nodes[p].text, pred.nodes[p].code))[:60] not in src
    )
    with_trace = [t for t in pairs if truth[t].trace]
    # A trace given where the source has none (a table's Verification cell read as a trace reference, say): reported, never scored as
    # a trace that was found.
    trace_where_source_has_none = sum(1 for t in pairs if not truth[t].trace and pred.nodes[pairs[t]].trace.strip())
    # Independent of the gold annotation: trace text the reading attached that is not in the document (invented trace).
    trace_text_not_in_source = sum(
        1 for p in p_reqs if pred.nodes[p].trace.strip() and _norm(pred.nodes[p].trace)[:60] not in src
    )
    trace_ok = sum(
        1
        for t in with_trace
        if all(tok in _norm(pred.nodes[pairs[t]].trace) for tok in _norm(truth[t].trace).split())
    )
    # Diagnostics: identifiers only (synthetic codes, unit ids), never text.
    missed = [truth[t].code or f"uncoded#{k}" for k, t in enumerate(t_reqs) if t not in pairs]
    extra = [
        pred.nodes[p].code or f"unit{pred.nodes[p].unit}"
        for p in p_reqs
        if p not in set(pairs.values())
    ]
    # Statements read with extra text (a match that is not exact always holds the whole truth): which, and where the extra text is.
    def extra_where(ti: int, pi: int) -> str:
        t, pr = _norm(_strip_code(truth[ti].text, truth[ti].code)), _norm(_strip_code(pred.nodes[pi].text, pred.nodes[pi].code))
        at = pr.find(t)
        return "after" if at == 0 else "before" if at + len(t) == len(pr) else "before_and_after"

    inexact = [
        {"id": truth[t].code or f"uncoded#{t_reqs.index(t)}", "extra": extra_where(t, p)}
        for t, p in pairs.items()
        if _req_match(_strip_code(truth[t].text, truth[t].code), _strip_code(pred.nodes[p].text, pred.nodes[p].code)) != "exact"
    ]
    order = [pairs[t] for t in t_reqs if t in pairs]
    in_order = sum(1 for a, b in zip(order, order[1:]) if a < b)
    t_secs = {_title(n.text) for n in truth if n.kind == "section"}
    p_secs = {_title(n.text) for n in pred.nodes if n.kind == "section"}
    hierarchy = _section_hierarchy(truth, pred.nodes)
    return {
        **hierarchy,
        "truth_requirements": len(t_reqs),
        "predicted_requirements": len(p_reqs),
        "recall": round(found / len(t_reqs), 3) if t_reqs else None,
        "precision": round(found / len(p_reqs), 3) if p_reqs else 0.0,
        "statement_exact": round(exact / len(t_reqs), 3) if t_reqs else None,
        "trace_attached": round(trace_ok / len(with_trace), 3) if with_trace else None,
        "trace_where_source_has_none": trace_where_source_has_none,
        "trace_text_not_in_source": trace_text_not_in_source,
        "parent_accuracy": round(parent_correct / found, 3) if found else None,
        "code_fidelity": round(code_ok / len(with_code), 3) if with_code else None,
        "invented_codes": invented_codes,
        "text_not_in_source": not_in_source,
        "order": round(in_order / (len(order) - 1), 3) if len(order) > 1 else None,
        "section_recall": round(len(t_secs & p_secs) / len(t_secs), 3) if t_secs else None,
        "unaccounted_units": len(pred.unaccounted),
        "warnings": len(pred.warnings),
        "calls": pred.calls,
        "input_tokens": pred.input_tokens,
        "output_tokens": pred.output_tokens,
        "seconds": round(pred.seconds, 2),
        "windows": pred.windows,
        "missed": missed,
        "inexact_statements": inexact,
        "extra": extra,
    }


def _identity(nodes: list[Node], i: int | None) -> str | None:
    """A node's identity for run-to-run comparison: a section's title, a requirement's code or the first words of its statement."""
    if i is None:
        return None
    n = nodes[i]
    if n.kind == "section":
        return "S:" + _title(n.text)
    return "R:" + (n.code or " ".join(_norm(_strip_code(n.text, n.code)).split()[:8]))


def run_view(result: Result) -> dict:
    """What a run decided, by identity: the requirement set, the sections, each node's parent, each requirement's statement and trace."""
    nodes = result.nodes
    return {
        "requirements": sorted(
            _identity(nodes, i) for i, n in enumerate(nodes) if n.kind == "requirement"
        ),
        "sections": sorted(_identity(nodes, i) for i, n in enumerate(nodes) if n.kind == "section"),
        "parents": {_identity(nodes, i): _identity(nodes, n.parent) for i, n in enumerate(nodes)},
        "statements": {
            _identity(nodes, i): _norm(n.text)
            for i, n in enumerate(nodes)
            if n.kind == "requirement"
        },
        "trace": {
            _identity(nodes, i): _norm(n.trace)
            for i, n in enumerate(nodes)
            if n.kind == "requirement"
        },
        "notes": {
            _identity(nodes, i): _norm(n.notes)
            for i, n in enumerate(nodes)
            if n.kind == "requirement"
        },
        # Keyed by the statement's first words (not by the code, which is what is compared): a Customer ID read differently.
        "customer_ids": {
            " ".join(_norm(_strip_code(n.text, n.code)).split()[:8]): n.code or ""
            for n in nodes
            if n.kind == "requirement"
        },
    }


def run_differences(views: list[dict]) -> dict:
    """Per later run, which kinds of decision differ from the first run (counts, no text)."""
    out = []
    first = views[0]
    for v in views[1:]:
        common = set(first["statements"]) & set(v["statements"])
        out.append(
            {
                "requirement_set": len(set(first["requirements"]) ^ set(v["requirements"])),
                "sections": len(set(first["sections"]) ^ set(v["sections"])),
                "parents": sum(
                    1
                    for k in set(first["parents"]) & set(v["parents"])
                    if first["parents"][k] != v["parents"][k]
                ),
                "statement_bounds": sum(
                    1 for k in common if first["statements"][k] != v["statements"][k]
                ),
                "customer_ids": sum(
                    1
                    for k in set(first["customer_ids"]) & set(v["customer_ids"])
                    if first["customer_ids"][k] != v["customer_ids"][k]
                ),
                "notes": sum(1 for k in common if first["notes"][k] != v["notes"][k]),
                "trace": sum(1 for k in common if first["trace"][k] != v["trace"][k]),
            }
        )
    return {"vs_first_run": out}


def output_signature(result: Result) -> str:
    """Everything a run decided (structure, statements, Customer IDs, notes, trace): equal only when the outputs are the same, unlike
    `signature`, which compares the structure alone."""
    v = run_view(result)
    return hashlib.sha256(json.dumps(v, sort_keys=True, default=str).encode()).hexdigest()[:16]


def signature(result: Result) -> str:
    """The structure only (requirement set, sections, parents): equal signatures = the same structure, whatever the text ends."""
    v = run_view(result)
    return hashlib.sha256(
        json.dumps(
            [v["requirements"], v["sections"], sorted(v["parents"].items(), key=str)]
        ).encode()
    ).hexdigest()[:16]
