"""Stage 1 structure experiment. Three candidates produce one canonical structure from the same parsed document and are scored
against truth written independently (docs.py, the TV twin gold tree):

    A  the existing engine, unchanged (build_baseline_tree, no rulebook), adapted to the canonical structure
    B  the model labels every unit; code assembles
    C  the model names sections and requirements with source references and parents; code assembles

B and C read the same units (one per parsed block or table row). Nothing in app/ imports this module.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
import unicodedata
from dataclasses import dataclass, field

from app.canonical.model import BlockKind, CanonicalDoc

# --- canonical structure ------------------------------------------------------------------------------------------------------------


@dataclass
class Node:
    kind: str  # "section" | "requirement"
    text: str  # a section's title; a requirement's verbatim text
    code: str | None = None
    parent: int | None = None  # index into the node list


@dataclass
class Result:
    nodes: list[Node]
    warnings: list[str] = field(default_factory=list)
    unaccounted: list[int] = field(default_factory=list)  # unit ids no part of the answer covers
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    seconds: float = 0.0


# --- units: the one input B and C share ---------------------------------------------------------------------------------------------


@dataclass
class Unit:
    id: int
    kind: str
    text: str
    level: int | None
    page: int | None


def units_of(doc: CanonicalDoc) -> list[Unit]:
    """Every parsed block, in the parser's own reading order, with every table's rows placed after the last block that comes before the
    table. Text verbatim; the only hints are what the parse states."""
    kinds = {
        BlockKind.HEADING: "heading",
        BlockKind.TITLE: "title",
        BlockKind.LIST_ITEM: "list_item",
    }
    blocks = [b for b in doc.blocks if b.kind != BlockKind.NOTE and b.text.strip()]
    rows_after: dict[int, list[tuple[str, int | None]]] = {}
    for t in doc.tables:
        key = (t.source_ref.page or 0, t.source_ref.start_offset)
        at = max(
            (
                i
                for i, b in enumerate(blocks)
                if (b.source_ref.page or 0, b.source_ref.start_offset) <= key
            ),
            default=-1,
        )
        for row in t.cells:
            cells = [c.text.strip() for c in row if c is not None]
            if any(cells):
                rows_after.setdefault(at, []).append((" | ".join(cells), t.source_ref.page))
    out: list[Unit] = []

    def add(kind: str, text: str, level: int | None, page: int | None) -> None:
        out.append(Unit(len(out), kind, text, level, page))

    for text, page in rows_after.get(-1, []):
        add("table_row", text, None, page)
    for i, b in enumerate(blocks):
        add(kinds.get(b.kind, "paragraph"), b.text, b.heading_level, b.source_ref.page)
        for text, page in rows_after.get(i, []):
            add("table_row", text, None, page)
    return out


def units_text(units: list[Unit]) -> str:
    return "\n".join(
        f"[{u.id}] {u.kind}{f' level={u.level}' if u.level else ''}{f' p={u.page}' if u.page else ''}: {u.text}"
        for u in units
    )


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


# --- candidates B and C: prompts and portable schemas -------------------------------------------------------------------------------

_COMMON = (
    "The units are the document's own text, in reading order, one per line: [id] kind (heading/title/paragraph/list_item/table_row), the "
    "heading level the file states if any, the page, then the text. Hints can be wrong or missing (lost headings, skipped numbers); decide by "
    "the document's meaning and its own numbering. A requirement is a statement the product must satisfy, coded or not. Never invent, "
    "rewrite or translate text: everything you return that refers to text is copied exactly from a unit."
)

B_SYSTEM = (
    "You label every unit of a document so that code can rebuild the document's own structure. "
    + _COMMON
    + " Return one label per unit "
    "id, every id exactly once, in order. role: 'heading' (a section title; level 1 = top level, 2 = its sub-section, ...); 'requirement' "
    "(the unit begins one or more requirements: in 'parts' give each requirement's first words exactly as written, starting at its "
    "identifier if it has one, and the identifier in 'code' or null; level 1 = directly under the current section, 2 = under the "
    "requirement before it); 'continuation' (more text of the requirement before it); 'context' (describes a section or the document); "
    "'leave_out' (title page, contents, revision history, page furniture, anything that is not content). Use level null and parts [] "
    "where they do not apply."
)
B_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["labels"],
    "properties": {
        "labels": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["id", "role", "level", "parts"],
                "properties": {
                    "id": {"type": "integer"},
                    "role": {
                        "type": "string",
                        "enum": ["heading", "requirement", "continuation", "context", "leave_out"],
                    },
                    "level": {"type": ["integer", "null"]},
                    "parts": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["start", "code"],
                            "properties": {
                                "start": {"type": "string"},
                                "code": {"type": ["string", "null"]},
                            },
                        },
                    },
                },
            },
        }
    },
}

C_SYSTEM = (
    "You extract the structure of a document as sections and requirements with references to its units, so that code can rebuild it. "
    + _COMMON
    + " sections: every section title the document has, with a key you choose, the unit id of its title, and the key of the "
    "section it belongs to (null at the top level; a section whose numbered parent heading is missing stays at the level its own "
    "number gives). requirements: every requirement in order, with a key, the unit id where it starts, its first words exactly as "
    "written in 'start' (starting at its identifier if it has one), its identifier in 'code' or null, the unit id where its text ends "
    "in 'end_unit' (the same unit when it is one unit; text after it that is not part of it, such as a reference table, is not), and its "
    "parent: the key of the section it is in, or of the requirement it refines. left_out: "
    "ranges of units that are not content (title page, contents, revision history, furniture)."
)
C_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["sections", "requirements", "left_out"],
    "properties": {
        "sections": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["key", "title_unit", "parent"],
                "properties": {
                    "key": {"type": "string"},
                    "title_unit": {"type": "integer"},
                    "parent": {"type": ["string", "null"]},
                },
            },
        },
        "requirements": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["key", "unit", "start", "code", "end_unit", "parent"],
                "properties": {
                    "key": {"type": "string"},
                    "unit": {"type": "integer"},
                    "start": {"type": "string"},
                    "end_unit": {"type": ["integer", "null"]},
                    "code": {"type": ["string", "null"]},
                    "parent": {"type": ["string", "null"]},
                },
            },
        },
        "left_out": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["from_unit", "to_unit"],
                "properties": {"from_unit": {"type": "integer"}, "to_unit": {"type": "integer"}},
            },
        },
    },
}


def _find(text: str, start: str, after: int) -> int:
    """Where `start` (the model's copy of a requirement's first words) begins in `text` at or after `after`; -1 when absent.
    Whitespace may differ (a line break in the parse); nothing else may."""
    words = start.split()
    if not words:
        return -1
    match = re.compile(r"\s+".join(map(re.escape, words))).search(text, after)
    return match.start() if match else -1


def _clean_code(code: str | None, text: str, warnings: list[str]) -> str | None:
    if code and code not in text:
        warnings.append(f"code_not_in_text:{code}")
        return None
    return code or None


def _strip_code(text: str, code: str | None) -> str:
    return text[len(code) :].lstrip(" :.-–—|") if code and text.startswith(code) else text


def assemble_b(units: list[Unit], answer: dict) -> Result:
    by_id = {u.id: u for u in units}
    labels = {
        lab["id"]: lab
        for lab in answer.get("labels", [])
        if isinstance(lab, dict) and lab.get("id") in by_id
    }
    nodes: list[Node] = []
    warnings: list[str] = []
    unaccounted = [u.id for u in units if u.id not in labels]
    sections: list[tuple[int, int]] = []  # (level, node index)
    top_reqs: list[int] = []  # node index of the last level-1 requirement, for level-2 ones
    current: int | None = None
    for u in units:
        lab = labels.get(u.id)
        if lab is None:
            continue
        role = lab.get("role")
        if role == "heading":
            level = lab.get("level") or 1
            while sections and sections[-1][0] >= level:
                sections.pop()
            nodes.append(Node("section", u.text, None, sections[-1][1] if sections else None))
            sections.append((level, len(nodes) - 1))
            current, top_reqs = None, []
        elif role == "requirement":
            parts = [p for p in lab.get("parts") or [] if isinstance(p, dict) and p.get("start")]
            positions, after = [], 0
            for p in parts:
                i = _find(u.text, p["start"], after)
                if i < 0:
                    warnings.append(f"start_not_found:{u.id}")
                    continue
                positions.append((i, p.get("code")))
                after = i + 1
            if not positions:
                positions = [(0, None)]
            if positions[0][0] > 0 and current is not None:
                nodes[current].text += " " + u.text[: positions[0][0]].strip()
            for k, (i, code) in enumerate(positions):
                end = positions[k + 1][0] if k + 1 < len(positions) else len(u.text)
                piece = u.text[i:end].strip()
                code = _clean_code(code, piece, warnings)
                level = lab.get("level") or 1
                parent = (
                    top_reqs[-1]
                    if level >= 2 and top_reqs
                    else (sections[-1][1] if sections else None)
                )
                nodes.append(Node("requirement", _strip_code(piece, code), code, parent))
                current = len(nodes) - 1
                if level < 2:
                    top_reqs = [current]
        elif role == "continuation":
            if current is None:
                warnings.append(f"continuation_without_requirement:{u.id}")
            else:
                nodes[current].text += " " + u.text
    return Result(nodes, warnings, unaccounted)


def assemble_c(units: list[Unit], answer: dict) -> Result:
    by_id = {u.id: u for u in units}
    warnings: list[str] = []
    secs = [
        s
        for s in answer.get("sections", [])
        if isinstance(s, dict) and s.get("title_unit") in by_id
    ]
    reqs = [
        r for r in answer.get("requirements", []) if isinstance(r, dict) and r.get("unit") in by_id
    ]
    left = {
        i
        for rng in answer.get("left_out", [])
        if isinstance(rng, dict)
        for i in range(int(rng.get("from_unit", 0)), int(rng.get("to_unit", -1)) + 1)
    }
    # Starting points in reading order: (unit, offset, kind, entry)
    starts = [(s["title_unit"], 0, "section", s) for s in secs]
    for r in reqs:
        i = _find(by_id[r["unit"]].text, r.get("start") or "", 0) if r.get("start") else 0
        if i < 0:
            warnings.append(f"start_not_found:{r['unit']}")
            i = 0
        starts.append((r["unit"], i, "requirement", r))
    starts.sort(key=lambda s: (s[0], s[1], s[2] != "section"))
    covered: set[int] = set(left)
    nodes: list[Node] = []
    key_index: dict[str, int] = {}
    for k, (unit, offset, kind, entry) in enumerate(starts):
        covered.add(unit)
        if kind == "section":
            nodes.append(Node("section", by_id[unit].text))
        else:
            nxt = starts[k + 1] if k + 1 < len(starts) else None
            end_unit = nxt[0] if nxt else max(by_id) + 1
            if isinstance(entry.get("end_unit"), int) and unit <= entry["end_unit"] < end_unit:
                end_unit = (
                    entry["end_unit"] + 1
                )  # the model says where it ends; units after it are context
            text = by_id[unit].text[offset : (nxt[1] if nxt and nxt[0] == unit else None)]
            for uid in range(unit + 1, end_unit):
                if uid in by_id and uid not in left:
                    text += " " + by_id[uid].text
                    covered.add(uid)
            text = text.strip()
            code = _clean_code(entry.get("code"), text, warnings)
            nodes.append(Node("requirement", _strip_code(text, code), code))
        key_index.setdefault(str(entry.get("key")), len(nodes) - 1)
    for idx, (_, _, _, entry) in enumerate(starts):
        parent = entry.get("parent")
        if parent is not None:
            if parent in key_index and key_index[parent] != idx:
                nodes[idx].parent = key_index[parent]
            else:
                warnings.append(f"unknown_parent:{parent}")
    # Units between a section title and its first requirement are context: accounted, not items.
    first_start = min((s[0] for s in starts), default=len(units))
    unaccounted = [
        u.id for u in units if u.id not in covered and u.id < first_start and u.id not in left
    ]
    return Result(nodes, warnings, unaccounted)


# --- model calls (through the orchestrator's /llm/chat: the production route and its capability table) ------------------------------


def ask(
    client, system: str, user: str, schema: dict, user_id: str | None, max_tokens: int
) -> tuple[dict, dict]:
    """One structured call through the existing client; returns (answer, usage). No retries beyond the client's own, no voting."""
    from app.prompts.assembly import PromptCall, PromptIdentity
    from app.survey.orchestrator_llm_client import _parse_json_object, _strip_json_fence

    call = PromptCall(
        identity=PromptIdentity("structure_eval", 1, hashlib.sha256(system.encode()).hexdigest()),
        system=system,
        user=user,
    )
    params = client._params(schema={"name": "structure", "schema": schema}, max_tokens=max_tokens)
    response = client._post_chat(call, params, user_id)
    response.raise_for_status()
    body = response.json()
    answer = _parse_json_object(_strip_json_fence(body["content"]))
    return (answer if isinstance(answer, dict) else {}), {
        **(body.get("usage") or {}),
        "finishReason": body.get("finishReason"),
    }


class SchemaFailure(Exception):
    """The answer is not the object the schema asks for (unparseable, cut off, or missing its top-level fields)."""


def run_model(
    kind: str, units: list[Unit], client, user_id: str | None, max_tokens: int = 16000
) -> Result:
    system, schema, assemble = (
        (B_SYSTEM, B_SCHEMA, assemble_b) if kind == "B" else (C_SYSTEM, C_SCHEMA, assemble_c)
    )
    start = time.monotonic()
    try:
        answer, usage = ask(client, system, units_text(units), schema, user_id, max_tokens)
    except (
        ValueError
    ) as exc:  # the client's own "malformed JSON" (a JSONDecodeError is a ValueError too)
        raise SchemaFailure("unparseable") from exc
    if usage.get("finishReason") == "length":
        raise SchemaFailure("cut_off")
    if not all(isinstance(answer.get(k), list) for k in schema["required"]):
        raise SchemaFailure("missing_fields")
    result = assemble(units, answer)
    result.calls, result.seconds = 1, time.monotonic() - start
    result.input_tokens = int(
        usage.get("promptTokens") or usage.get("prompt_tokens") or usage.get("inputTokens") or 0
    )
    result.output_tokens = int(
        usage.get("completionTokens")
        or usage.get("completion_tokens")
        or usage.get("outputTokens")
        or 0
    )
    if usage.get("finishReason") not in (None, "stop", "tool_calls"):
        result.warnings.append(f"finish:{usage.get('finishReason')}")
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


def twin_truth(gold: dict) -> list[Node]:
    index = {n["id"]: i for i, n in enumerate(gold["nodes"])}
    return [
        Node(
            "requirement" if n["type"] == "Requirement" else "section",
            # The gold descriptions are the current engine's output (parts reordered, dashes normalised): only their first line, the
            # requirement's own statement, is verbatim source text, so that is what is scored.
            n["description"].split("\n")[0]
            if n["type"] == "Requirement"
            else _NUMBER.sub(
                "", n.get("source_section") or n.get("original_title") or n["title"], count=1
            ),
            n.get("customer_id"),
            index.get(n["parent"]) if n.get("parent") else None,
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
    order = [pairs[t] for t in t_reqs if t in pairs]
    in_order = sum(1 for a, b in zip(order, order[1:]) if a < b)
    t_secs = {_title(n.text) for n in truth if n.kind == "section"}
    p_secs = {_title(n.text) for n in pred.nodes if n.kind == "section"}
    return {
        "truth_requirements": len(t_reqs),
        "predicted_requirements": len(p_reqs),
        "recall": round(found / len(t_reqs), 3) if t_reqs else None,
        "precision": round(found / len(p_reqs), 3) if p_reqs else 0.0,
        "exact_text": round(exact / len(t_reqs), 3) if t_reqs else None,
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
    }


def signature(result: Result) -> str:
    """The structure only (kinds, normalised text, parent label): equal signatures = the same structure."""
    return hashlib.sha256(
        json.dumps(
            [
                (n.kind, _label(result.nodes, i), _label(result.nodes, n.parent))
                for i, n in enumerate(result.nodes)
            ]
        ).encode()
    ).hexdigest()[:16]
