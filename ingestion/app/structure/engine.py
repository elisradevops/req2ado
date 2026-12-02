"""Candidate C: the model names the document's sections and requirements by reference to its units, code assembles one canonical
source structure and checks it. Isolated and inactive (no route, no job step calls it).

    units_of(doc)                     every parsed block and table row, verbatim, in reading order, with its source (block or table
                                      row); a revision bar beside a PDF line is a signal, removed from the text only when the page's
                                      layout shows it in the margin
    read_structure(units, ask, ...)   windows -> one model answer per window (validated, asked once more if invalid) -> one structure
    Structure.contract()              the canonical source structure as plain data, for the consumers (dedup, scoring, trace links)

One prompt and one portable schema for every model; `ask` goes through the existing client and its capability handling. Nothing here
falls back to another model or to the old engine.

Source spans are character ranges inside a unit, so a statement inside a table cell, a note in the statement's own paragraph,
several requirements in one paragraph and a trace line next to a statement each have their own exact reference. Every non-blank
character of every unit is assigned to exactly one place: a section title, a requirement's identifier, statement, note or trace, the
context of a section (or of the document), or left out.

Integrity policy (never delete, invent or re-parent silently):
- an answer with an unknown parent, a reference outside its window, a start or end that is not in the unit's text, a code that is
  not in the text, an attachment without its requirement, or a cut-off response is invalid: asked once more, then the reading stops
  (StructureReadFailed). No structure, so nothing can be written.
- a unit opening with one of the document's own code shapes that is not a requirement start is a finding that blocks write-back
  until a person confirms it (`blocks_write`).
- content no answer claims stays in place as context of its section: kept, shown, never dropped. Trace the model did not attach is
  therefore context, not lost; the evaluation measures how much trace is attached.
- unaccounted content is impossible by construction; the builder asserts it (a violation is a bug and raises).
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable
from dataclasses import asdict, dataclass, field

from app.canonical.model import BlockKind, CanonicalDoc, DocumentFormat

# --- units --------------------------------------------------------------------------------------------------------------------------

_MARKS = "|¦│‖"
_LEADING_MARK = re.compile(rf"^\s*([{_MARKS}])\s+")


@dataclass
class Unit:
    id: int
    kind: str  # heading | title | paragraph | list_item | table_row
    text: str  # verbatim; without a revision bar the page layout puts in the margin
    level: int | None  # the heading level the file states, if any
    page: int | None
    source: str = ""  # "block:<id>" or "table:<id>:row:<n>"
    mark: str | None = None  # a revision bar printed in the margin beside this unit
    offset: int = 0  # characters of the source text before `text` (the removed bar and its spacing)
    hints: tuple[str, ...] = ()  # the block's formatting evidence (Block.hints): bold, a style name


def _margin_lines(path: str) -> dict[int, list[str]]:
    """Per page, the text of each line that has a revision-bar glyph printed left of the page's text column (layout evidence, from
    the PDF itself). A bar inside the text column, or any other pipe, is not a revision mark."""
    import pdfplumber

    out: dict[int, list[str]] = {}
    try:
        with pdfplumber.open(path) as pdf:
            for number, page in enumerate(pdf.pages, start=1):
                chars = page.chars
                body = [c for c in chars if c["text"].strip() and c["text"] not in _MARKS]
                if not body:
                    continue
                column = min(c["x0"] for c in body)
                bars = [c for c in chars if c["text"] in _MARKS and c["x1"] < column - 4]
                for bar in bars:
                    same_row = sorted(
                        (c for c in body if abs(c["top"] - bar["top"]) < 2 and c["x0"] > bar["x1"]),
                        key=lambda c: c["x0"],
                    )
                    line = "".join(c["text"] for c in same_row)
                    if line:
                        out.setdefault(number, []).append(line)
    except Exception:  # noqa: BLE001 -- no layout evidence: no bar is removed, the text stays as read
        return {}
    return out


def cell_text(cell) -> str:  # noqa: ANN001 -- a TableCell
    """A table cell as a unit shows it: its text, with a tracker's rich-text markup read as plain text (the tags are not content and
    would only cost the model's context). The explicit reader (app.structure.explicit) computes its spans on the same text."""
    from app.canonical.markup import html_to_plain, looks_like_html

    text = cell.text.strip()
    return " ".join(html_to_plain(text).split()) if looks_like_html(text) else text


def row_text(row: list) -> tuple[str, list[tuple[int, int] | None]]:
    """A table row as one unit's text (its cells joined by " | ", a merged cell's covered positions left out) and each column's
    (start, end) in that text, None for a covered position."""
    parts: list[str] = []
    spans: list[tuple[int, int] | None] = []
    at = 0
    for cell in row:
        if cell is None:
            spans.append(None)
            continue
        text = cell_text(cell)
        if parts:
            at += 3  # " | "
        spans.append((at, at + len(text)))
        parts.append(text)
        at += len(text)
    return " | ".join(parts), spans


def row_hints(table, r: int, first: bool, named_sheets: bool = False) -> tuple[str, ...]:  # noqa: ANN001 -- a Table
    """A table row's structural evidence, as facts the reader may weigh (a row's text alone loses them): on the table's first row, the
    sheet or table name and whether the sheet is hidden; "bold" when every filled cell of the row is bold (a heading row in a sheet);
    "header" for a row the file marks as a header; "spans:<column>x<rows>" for a cell that covers the rows below it (a merged category:
    its value applies to them); "hidden" for a row its author hid."""
    hints: list[str] = []
    if first and t_caption(table) and not named_sheets:
        hints.append(f"sheet:{t_caption(table)}")
    if first and getattr(table, "hidden", False):
        hints.append("hidden_sheet")
    filled = [c for c in table.cells[r] if c is not None and c.text.strip()]
    if filled and all(c.bold for c in filled):
        hints.append("bold")
    if filled and all(c.is_header for c in filled):
        hints.append("header")
    column = 0
    for cell in table.cells[r]:
        column += 1
        if cell is not None and cell.rowspan > 1 and cell.text.strip():
            hints.append(f"spans:col{column}x{cell.rowspan}")
    if r in (getattr(table, "hidden_rows", None) or []):
        hints.append("hidden")
    return tuple(hints)


def t_caption(table) -> str:  # noqa: ANN001
    return " ".join((table.caption or "").split())


def units_of(doc: CanonicalDoc, margin_marks: bool = True) -> list[Unit]:
    """Every parsed block in the parser's reading order, each table's rows after the last block that comes before the table.
    `margin_marks=False` skips the PDF layout pass (revision bars) for a caller that needs only the order, not the text."""
    kinds = {
        BlockKind.HEADING: "heading",
        BlockKind.TITLE: "title",
        BlockKind.LIST_ITEM: "list_item",
    }
    blocks = [b for b in doc.blocks if b.kind != BlockKind.NOTE and b.text.strip()]
    # A workbook of several sheets: each sheet's name is a unit of its own ("table:<id>:caption"), before its rows, so a sheet that stands
    # for a system or subsystem can be a section like any heading. One sheet, or a CSV (its caption is the file's name): a hint only.
    named_sheets = doc.document.format == DocumentFormat.XLSX and sum(1 for t in doc.tables if t_caption(t)) > 1
    margin = _margin_lines(doc.document.path) if margin_marks and doc.document.format == DocumentFormat.PDF else {}
    rows_after: dict[int, list[tuple[str, int | None, str, tuple[str, ...]]]] = {}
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
        first = True
        if named_sheets and t_caption(t):
            rows_after.setdefault(at, []).append((t_caption(t), t.source_ref.page, f"table:{t.id}:caption",
                                                  ("sheet", *(("hidden_sheet",) if t.hidden else ()))))  # fmt: skip
        for r, row in enumerate(t.cells):
            text, _ = row_text(row)
            if text.replace("|", "").strip():
                hints = row_hints(t, r, first, named_sheets)
                first = False
                rows_after.setdefault(at, []).append((text, t.source_ref.page, f"table:{t.id}:row:{r}", hints))
    out: list[Unit] = []

    def add(kind: str, text: str, level: int | None, page: int | None, source: str, hints: tuple[str, ...] = ()) -> None:
        unit = Unit(len(out), kind, text, level, page, source, hints=hints)
        found = _LEADING_MARK.match(text) if kind != "table_row" else None
        if found:
            rest = "".join(text[found.end() :].split())
            if any(
                rest.startswith("".join(line.split())[:20]) for line in margin.get(page or 0, [])
            ):
                unit.text, unit.mark, unit.offset = text[found.end() :], found.group(1), found.end()
        out.append(unit)

    def kind_of(source: str) -> str:
        return "heading" if source.endswith(":caption") else "table_row"

    for text, page, source, hints in rows_after.get(-1, []):
        add(kind_of(source), text, None, page, source, hints)
    for i, b in enumerate(blocks):
        add(
            kinds.get(b.kind, "paragraph"),
            b.text,
            b.heading_level,
            b.source_ref.page,
            f"block:{b.id}",
            tuple(b.hints),
        )
        for text, page, source, hints in rows_after.get(i, []):
            add(kind_of(source), text, None, page, source, hints)
    return out


# --- the model contract -------------------------------------------------------------------------------------------------------------

# The instructions live in app/prompts/read_structure.v1.txt (prompt files are the only place prompts are written).
PROMPT = "read_structure"
RETRY_PROMPT = "read_structure_retry"
# Ends the units of a re-ask: what follows is the comma-separated problem codes of the rejected answer (client_ask says them to the model
# through RETRY_PROMPT; a test double sees them as a last line).
RETRY_MARKER = "\n#problems: "


def _system() -> str:
    from app.prompts import load_prompt, resolve_version

    return load_prompt(PROMPT, resolve_version(PROMPT))


SYSTEM = _system()

_SPAN = {"start": {"type": "string"}, "end": {"type": "string"}}
SCHEMA = {
    "name": "document_structure",
    "schema": {
        "type": "object",
        "additionalProperties": False,
        "required": ["sections", "requirements", "attachments", "left_out"],
        "properties": {
            "sections": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["key", "title_unit", "title", "parent"],
                "properties": {"key": {"type": "string"}, "title_unit": {"type": "integer"}, "title": {"type": ["string", "null"]},
                               "parent": {"type": ["string", "null"]}}}},
            "requirements": {"type": "array", "items": {
                "type": "object", "additionalProperties": False,
                "required": ["key", "unit", "start", "code", "end_unit", "end", "parent"],
                "properties": {"key": {"type": "string"}, "unit": {"type": "integer"}, **_SPAN, "code": {"type": ["string", "null"]},
                               "end_unit": {"type": "integer"}, "parent": {"type": ["string", "null"]}}}},
            "attachments": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["unit", "start", "end", "kind", "owner"],
                "properties": {"unit": {"type": "integer"}, **_SPAN,
                               "kind": {"type": "string", "enum": ["statement", "note", "trace"]}, "owner": {"type": "string"}}}},
            "left_out": {"type": "array", "items": {
                "type": "object", "additionalProperties": False, "required": ["from_unit", "to_unit"],
                "properties": {"from_unit": {"type": "integer"}, "to_unit": {"type": "integer"}}}},
        },
    },
}  # fmt: skip

def _retry_text() -> str:
    from app.prompts import load_prompt

    return load_prompt(RETRY_PROMPT, problems="")


PROMPT_VERSION = hashlib.sha256((SYSTEM + repr(SCHEMA) + _retry_text()).encode()).hexdigest()[
    :12
]  # with the schema, for stored readings


def window_text(
    units: list[Unit],
    open_sections: list[tuple[str, str]],
    open_requirements: list[tuple[str, str]],
) -> str:
    head = ""
    if open_sections:
        head += "Open sections from earlier parts, outermost first (key | title):\n"
        head += "\n".join(f"{k} | {t}" for k, t in open_sections) + "\n\n"
    if open_requirements:
        head += "Open requirements from earlier parts, outermost first (key | first words):\n"
        head += "\n".join(f"{k} | {t}" for k, t in open_requirements) + "\n\n"
    lines = (
        f"[{u.id}] {u.kind}{f' level={u.level}' if u.level else ''}{''.join(f' {h}' for h in u.hints)}{' changed' if u.mark else ''}"
        f"{f' p={u.page}' if u.page else ''}: {u.text}"
        for u in units
    )
    return (head + "Units:\n" if head else "") + "\n".join(lines)


# The caller's model call: (system, user text, schema) -> (answer, usage). See client_ask for the production one.
Ask = Callable[[str, str, dict], tuple[dict, dict]]


def client_ask(client, user_id: str | None, max_tokens: int | None = None) -> Ask:  # noqa: ANN001 -- an OrchestratorLlmClient
    """One structured call through the existing orchestrator client (its model, capability table, negotiation and retries), unchanged.
    `max_tokens` defaults to the model's own answer budget (app.leveling.model_caps.output_token_budget): never above what the model
    can write, so a long window is split (read_structure) instead of being cut off by a ceiling the request could not reach."""
    if max_tokens is None:
        from app.leveling.model_caps import output_token_budget

        max_tokens = output_token_budget(getattr(client, "_model", None))
    from app.prompts import load_prompt
    from app.prompts.assembly import DataBlock, build_call
    from app.survey.orchestrator_llm_client import _parse_json_object, _strip_json_fence

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        # A re-ask carries the codes of what was wrong (read_structure): said to the model as the user's own text, from its prompt file.
        user, _, problems = user.partition(RETRY_MARKER)
        retry = load_prompt(RETRY_PROMPT, problems=problems.strip()) if problems.strip() else None
        call = build_call(
            PROMPT, blocks=[DataBlock("source", user.rstrip())], user_text=retry
        )  # `system` is this same prompt file's text
        response = client._post_chat(
            call, client._params(schema=schema, max_tokens=max_tokens), user_id
        )
        response.raise_for_status()
        body = response.json()
        try:
            answer = _parse_json_object(_strip_json_fence(body.get("content") or ""))
        except ValueError:
            answer = None
        return (answer if isinstance(answer, dict) else {}), {
            **(body.get("usage") or {}),
            "finishReason": body.get("finishReason"),
        }

    return ask


# --- locating the model's copies in the text ----------------------------------------------------------------------------------------


def _words(text: str) -> re.Pattern | None:
    words = text.split()
    return re.compile(r"\s+".join(map(re.escape, words))) if words else None


def find_start(text: str, start: str, after: int = 0) -> int:
    """Where the model's copy of some first words begins in the unit, at or after `after`; whitespace may differ, nothing else."""
    pattern = _words(start)
    match = pattern.search(text, after) if pattern else None
    return match.start() if match else -1


def find_end(text: str, end: str, after: int = 0) -> int:
    """Where the model's copy of some last words ends in the unit (the first such place at or after `after`); -1 if absent."""
    pattern = _words(end)
    match = pattern.search(text, after) if pattern else None
    return match.end() if match else -1


# --- windows, validation, reading ---------------------------------------------------------------------------------------------------


class StructureReadFailed(Exception):
    """The model could not produce a valid structure for a window, twice. Stops the reading; never replaced by another engine."""

    def __init__(self, window: int, problems: list[str]) -> None:
        super().__init__(f"window {window}: {', '.join(problems[:5])}")
        self.window, self.problems = window, problems


# A window of the source, in characters. 12,000 is the size both production models read without being cut off, the TV twin
# (121 requirements) and the 400-requirement document included (validation of 2026-12-01; at 40,000 the twin's answer was cut off).
DEFAULT_WINDOW_CHARS = 12_000
# Answer tokens a window needs per source character, at most (measured: about 0.5 on the twin, about 0.9 on the dense nested
# document). A window is never larger than the model's answer budget allows at this rate.
OUTPUT_TOKENS_PER_CHAR = 1.0
# A window whose answer was cut off by the length limit is split in half and its halves read in order, at most this many times
# over (one window becomes at most 4). Bounded: a window still cut off after that stops the reading, as any invalid answer does.
MAX_SPLIT_DEPTH = 2


def window_chars_for(max_chars: int | None, answer_budget_tokens: int | None) -> int:
    """The window size to read with: the requested size (default DEFAULT_WINDOW_CHARS), never more than the answer budget allows."""
    chars = max_chars or DEFAULT_WINDOW_CHARS
    if answer_budget_tokens:
        chars = min(chars, int(answer_budget_tokens / OUTPUT_TOKENS_PER_CHAR))
    return max(chars, 1)


def windows(units: list[Unit], max_chars: int) -> list[list[Unit]]:
    out: list[list[Unit]] = [[]]
    size = 0
    for u in units:
        cost = len(u.text) + 30
        if out[-1] and size + cost > max_chars:
            out.append([])
            size = 0
        out[-1].append(u)
        size += cost
    return [w for w in out if w]


def validate(
    answer: dict, window: list[Unit], open_sections: set[str], open_requirements: set[str]
) -> list[str]:
    """The answer's problems (codes, no text); empty when it can be assembled."""
    if not all(isinstance(answer.get(k), list) for k in SCHEMA["schema"]["required"]):
        return ["missing_fields"]
    problems: list[str] = []
    ids = {u.id: u for u in window}
    keys = [str(s.get("key")) for s in answer["sections"]] + [
        str(r.get("key")) for r in answer["requirements"]
    ]
    if len(keys) != len(set(keys)):
        problems.append("duplicate_key")
    section_keys = {str(s.get("key")) for s in answer["sections"]} | open_sections
    requirement_keys = {str(r.get("key")) for r in answer["requirements"]} | open_requirements
    for s in answer["sections"]:
        if s.get("title_unit") not in ids:
            problems.append("section_unit_outside_window")
        elif s.get("title") and _title_span(ids[s["title_unit"]].text, str(s["title"])) is None:
            problems.append("title_not_found")
        if s.get("parent") is not None and s.get("parent") not in section_keys:
            problems.append("unknown_parent")
    for r in answer["requirements"]:
        unit, end_unit = ids.get(r.get("unit")), ids.get(r.get("end_unit"))
        if unit is None or end_unit is None or end_unit.id < unit.id:
            problems.append("requirement_unit_outside_window")
            continue
        begin = find_start(unit.text, str(r.get("start") or ""))
        if begin < 0:
            problems.append("start_not_found")
        elif (
            find_end(end_unit.text, str(r.get("end") or ""), begin if end_unit.id == unit.id else 0)
            < 0
        ):
            problems.append("end_not_found")
        if r.get("code") and str(r["code"]) not in unit.text:
            problems.append("code_not_in_text")
        if r.get("parent") is not None and r.get("parent") not in section_keys | requirement_keys:
            problems.append("unknown_parent")
    for a in answer["attachments"]:
        unit = ids.get(a.get("unit"))
        if unit is None or a.get("owner") not in requirement_keys:
            problems.append("bad_attachment")
            continue
        begin = find_start(unit.text, str(a.get("start") or ""))
        if begin < 0 or find_end(unit.text, str(a.get("end") or ""), begin) < 0:
            problems.append("attachment_not_found")
    if not problems and _overlapping(answer, ids):
        problems.append("overlapping_spans")
    return sorted(set(problems))


def _overlapping(answer: dict, ids: dict[int, Unit]) -> bool:
    """Whether two places of the answer claim the same characters of a unit (an attachment that repeats its owner's statement, two
    requirements over one sentence, a section title inside a range left out): text is placed exactly once, so such an answer cannot be
    assembled. Called on an answer whose places were all found."""
    claims: dict[int, list[tuple[int, int]]] = {}
    for s in answer["sections"]:
        text = ids[s["title_unit"]].text
        span = _title_span(text, str(s["title"])) if s.get("title") else (0, len(text))
        if span is not None:
            claims.setdefault(s["title_unit"], []).append(span)
    for r in answer["requirements"]:
        unit, end_unit = ids[r["unit"]], ids[r["end_unit"]]
        begin = find_start(unit.text, str(r.get("start") or ""))
        end = find_end(end_unit.text, str(r.get("end") or ""), begin if end_unit.id == unit.id else 0)
        if unit.id == end_unit.id:
            claims.setdefault(unit.id, []).append((begin, end))
        else:
            claims.setdefault(unit.id, []).append((begin, len(unit.text)))
            for middle in range(unit.id + 1, end_unit.id):
                if middle in ids:
                    claims.setdefault(middle, []).append((0, len(ids[middle].text)))
            claims.setdefault(end_unit.id, []).append((0, end))
    for a in answer["attachments"]:
        unit = ids[a["unit"]]
        begin = find_start(unit.text, str(a.get("start") or ""))
        claims.setdefault(unit.id, []).append((begin, find_end(unit.text, str(a.get("end") or ""), begin)))
    left_out = {u for r in answer["left_out"] for u in range(int(r.get("from_unit", 0)), int(r.get("to_unit", -1)) + 1)}
    if left_out & set(claims):
        return True  # a unit left out whole is also a title, a statement or an attachment
    for spans in claims.values():
        ordered = sorted(spans)
        if any(later[0] < earlier[1] for earlier, later in zip(ordered, ordered[1:])):
            return True
    return False


@dataclass
class Span:
    unit: int
    start: int  # character offsets in the unit's text; add Unit.offset for the source text
    end: int


@dataclass
class Section:
    key: str
    title_unit: int
    parent: str | None
    # The title's characters in its unit when it is only part of it (a category cell in a table row that also holds a requirement);
    # None: the whole unit is the title.
    title_span: tuple[int, int] | None = None

    def span(self, units_by_id: dict) -> tuple[int, int]:  # noqa: ANN001
        return self.title_span or (0, len(units_by_id[self.title_unit].text))


@dataclass
class Requirement:
    key: str
    unit: int
    code: str | None
    parent: str | None
    statement: str = ""
    code_span: Span | None = None
    statement_spans: list[Span] = field(default_factory=list)
    notes: list[Span] = field(default_factory=list)
    trace: list[Span] = field(default_factory=list)


@dataclass
class Finding:
    code: str  # e.g. "coded_unit_not_a_requirement"
    unit: int
    blocks_write: bool  # write-back waits until a person has confirmed it


@dataclass
class Structure:
    units: list[Unit]
    sections: list[Section] = field(default_factory=list)
    requirements: list[Requirement] = field(default_factory=list)
    context: list[tuple[Span, str | None]] = field(
        default_factory=list
    )  # (span, the section it describes; None: the document)
    left_out: list[Span] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)
    # Read by code from a table that states its own structure (app.structure.explicit): per section/requirement key, the fields the
    # file states (type, title, description, tags, ...); the warnings about that table; and its id (a structure source, not an asset).
    explicit: dict[str, dict] = field(default_factory=dict)
    notices: list[dict] = field(default_factory=list)
    explicit_tables: list[str] = field(default_factory=list)
    windows: int = 0
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0

    @property
    def issues(self) -> list[str]:
        return [f.code for f in self.findings]

    def text(self, span: Span) -> str:
        return self.units[span.unit].text[span.start : span.end]

    def contract(self) -> dict:
        """The canonical source structure as plain data (the contract the dedup, scoring and trace consumers read)."""
        by_unit = {u.id: u for u in self.units}

        def ref(span: Span) -> dict:
            u = by_unit[span.unit]
            return {"source": u.source, "page": u.page, "start": span.start + u.offset, "end": span.end + u.offset,
                    "text": self.text(span)}  # fmt: skip

        section_title = {s.key: by_unit[s.title_unit].text[slice(*s.span(by_unit))] for s in self.sections}
        parent_of = {s.key: s.parent for s in self.sections} | {
            r.key: r.parent for r in self.requirements
        }
        requirement_keys = {r.key for r in self.requirements}

        def section_path(key: str | None) -> list[str]:
            path: list[str] = []
            while key is not None:
                if key in section_title:
                    path.insert(0, section_title[key])
                key = parent_of.get(key)
            return path

        def stated(key: str) -> dict:
            """The fields a table states for this item (explicit structure), with its own title span; {} otherwise."""
            meta = dict(self.explicit.get(key) or {})
            span = meta.pop("title_span", None)
            if span is not None:
                meta["title_ref"] = ref(Span(*span))
            return meta

        for key, meta in self.explicit.items():
            if key in section_title and meta.get("title"):
                section_title[key] = meta["title"]
        return {
            "sections": [{"key": s.key, "title": section_title[s.key], "parent": s.parent,
                          "title_ref": ref(Span(s.title_unit, *s.span(by_unit))), **stated(s.key)}
                         for s in self.sections],
            "requirements": [
                {
                    "key": r.key, "customer_id": r.code, "customer_id_ref": ref(r.code_span) if r.code_span else None,
                    "statement": r.statement, "statement_refs": [ref(s) for s in r.statement_spans],
                    "notes": [ref(s) for s in r.notes], "trace": [ref(s) for s in r.trace],
                    "parent": r.parent,
                    "parent_kind": "requirement" if r.parent in requirement_keys else ("section" if r.parent else None),
                    "section_path": section_path(r.parent),
                    **stated(r.key),
                }
                for r in self.requirements
            ],
            "context": [{"section": key, **ref(span)} for span, key in self.context],
            "left_out": [ref(s) for s in self.left_out],
            "findings": [asdict(f) for f in self.findings],
            "notices": list(self.notices),
            "explicit_tables": list(self.explicit_tables),
        }  # fmt: skip


def _title_span(text: str, title: str) -> tuple[int, int] | None:
    """Where a section title the model copied (part of a unit) is in the unit's text: exactly, else by its words."""
    at = text.find(title)
    if at >= 0:
        return at, at + len(title)
    begin = find_start(text, title)
    if begin < 0:
        return None
    end = find_end(text, title, begin)
    return (begin, end) if end > begin else None


def _section_text(section: dict, text: str) -> str:
    if "title_start" in section:
        return text[section["title_start"] : section["title_end"]]
    span = _title_span(text, section["title"]) if section.get("title") else None
    return text[slice(*span)] if span else text


def _open_chains(
    merged: dict, by_id: dict[int, Unit]
) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """The active hierarchy after the windows read so far: the last section and its ancestors, and the last requirement and its
    requirement ancestors (outermost first). Bounded by the document's depth, never the whole document."""
    parents = {s["key"]: s.get("parent") for s in merged["sections"]} | {
        r["key"]: r.get("parent") for r in merged["requirements"]
    }
    titles = {s["key"]: _section_text(s, by_id[s["title_unit"]].text) for s in merged["sections"]}
    firsts = {}
    for r in merged["requirements"]:
        text = by_id[r["unit"]].text
        firsts[r["key"]] = " ".join(text[max(find_start(text, r["start"]), 0) :].split()[:8])
    sections: list[tuple[str, str]] = []
    key = merged["sections"][-1]["key"] if merged["sections"] else None
    while key in titles:
        sections.insert(0, (key, titles[key]))
        key = parents.get(key)
    requirements: list[tuple[str, str]] = []
    key = merged["requirements"][-1]["key"] if merged["requirements"] else None
    while key in firsts:
        requirements.insert(0, (key, firsts[key]))
        key = parents.get(key)
    return sections, requirements


_SECTION_NUMBER = re.compile(r"^\s*(\d{1,3}(?:\.\d{1,3})*)\.?\s+\S")


def _section_number(section: dict, by_id: dict[int, Unit]) -> tuple[int, ...] | None:
    """A section title's own number ("2", "2.1.3"), or None (no number, a letter, a year: "2024 edition" has four digits)."""
    unit = by_id.get(section.get("title_unit"))
    text = str(section.get("title") or (unit.text if unit is not None else ""))
    match = _SECTION_NUMBER.match(text)
    return tuple(int(part) for part in match.group(1).split(".")) if match else None


def _numbered_section_parents(sections: list[dict], by_id: dict[int, Unit], stated: set[str]) -> None:
    """Section numbering is evidence a reading cannot contradict: a section numbered "2" is never inside "1", and "3.1" is inside "3",
    not "2.4". When a section and the parent a reading gave it are both numbered and the child's number does not extend the parent's, the
    section moves up to the nearest ancestor whose number it extends (the top level when none does), in place. Only numbered titles are
    compared; an unnumbered ancestor ends the walk (the reading's own judgement stands there), and sections a table states are never moved.
    Requirements keep their sections; only the section tree changes."""
    number = {str(s["key"]): _section_number(s, by_id) for s in sections}
    parent_of = {str(s["key"]): s.get("parent") for s in sections}

    def extends(child: tuple[int, ...], parent: tuple[int, ...]) -> bool:
        return len(child) > len(parent) and child[: len(parent)] == parent

    for s in sections:
        key, parent = str(s["key"]), s.get("parent")
        child = number.get(key)
        if key in stated or child is None or parent is None or number.get(str(parent)) is None or extends(child, number[str(parent)]):
            continue
        up = parent_of.get(str(parent))
        while up is not None and number.get(str(up)) is not None and not extends(child, number[str(up)]):
            up = parent_of.get(str(up))
        s["parent"] = up
        parent_of[key] = up


def read_structure(
    units: list[Unit],
    ask: Ask,
    max_chars: int | None = None,
    answer_budget_tokens: int | None = None,
    preset=None,  # noqa: ANN001 -- an app.structure.explicit.Preset: the units code already read, and what it read
) -> Structure:
    """Reads the structure window by window; each window gets the active hierarchy (open sections and requirements) as parents.

    Windows are `max_chars` (default DEFAULT_WINDOW_CHARS) at most, smaller when the model's answer budget needs it. An answer cut off
    by the length limit is not asked again as it was: its window is split in half and the halves are read in order, each with the
    hierarchy open at its start (MAX_SPLIT_DEPTH times at most). Any other invalid answer is asked once more, then stops the reading."""
    merged: dict[str, list] = {
        "sections": [],
        "requirements": [],
        "attachments": [],
        "left_out": [],
    }
    by_id = {u.id: u for u in units}
    # A table that states its own structure was read by code (explicit structure): the model reads only the rest, and nothing when
    # there is no rest. Both go through the same assembly below, so there is one builder and one contract.
    covered: set[int] = set(preset.units) if preset is not None else set()
    to_read = [u for u in units if u.id not in covered]
    queue: list[tuple[list[Unit], int]] = [
        (part, 0) for part in windows(to_read, window_chars_for(max_chars, answer_budget_tokens))
    ] if to_read else []
    calls = tokens_in = tokens_out = 0
    w = -1
    while queue:
        part, depth = queue.pop(0)
        w += 1
        open_sections, open_requirements = _open_chains(merged, by_id)
        known_sections, known_requirements = (
            {k for k, _ in open_sections},
            {k for k, _ in open_requirements},
        )
        problems: list[str] = []
        for _attempt in range(2):  # asked once more when invalid, with what was wrong; never another model
            text = window_text(part, open_sections, open_requirements)
            answer, usage = ask(SYSTEM, text + (RETRY_MARKER + ", ".join(problems) if problems else ""), SCHEMA)
            calls += 1
            tokens_in += int(usage.get("promptTokens") or 0)
            tokens_out += int(usage.get("completionTokens") or 0)
            cut_off = usage.get("finishReason") == "length"
            problems = (["cut_off"] if cut_off else []) + validate(
                answer, part, known_sections, known_requirements
            )
            if not problems or (cut_off and depth < MAX_SPLIT_DEPTH and len(part) > 1):
                break
        if problems and "cut_off" in problems and depth < MAX_SPLIT_DEPTH and len(part) > 1:
            # Too much answer for one window: read it as two, in order, so the second half sees what the first opened.
            half = len(part) // 2
            queue[:0] = [(part[:half], depth + 1), (part[half:], depth + 1)]
            continue
        if problems:
            raise StructureReadFailed(w, problems)
        carried = known_sections | known_requirements

        def scoped(
            key: str | None, prefix: str = f"w{w}.", carried: set[str] = carried
        ) -> str | None:
            return None if key is None else (key if key in carried else prefix + str(key))

        merged["sections"] += [
            {**s, "key": scoped(s["key"]), "parent": scoped(s.get("parent"))}
            for s in answer["sections"]
        ]
        merged["requirements"] += [
            {**r, "key": scoped(r["key"]), "parent": scoped(r.get("parent"))}
            for r in answer["requirements"]
        ]
        merged["attachments"] += [{**a, "owner": scoped(a["owner"])} for a in answer["attachments"]]
        # A left-out range the model gave never reaches a unit code read (the range is over the model's units only).
        merged["left_out"] += [
            {"from_unit": i, "to_unit": i}
            for r in answer["left_out"]
            for i in range(int(r["from_unit"]), int(r["to_unit"]) + 1)
            if i in by_id and i not in covered
        ]
    if preset is not None:
        for name in ("sections", "requirements", "attachments", "left_out"):
            merged[name] += preset.answer.get(name, [])
        # Document order, whoever read each part (both lists were already in order on their own).
        merged["sections"].sort(key=lambda sec: sec["title_unit"])
        merged["requirements"].sort(key=lambda req: req["unit"])
    _numbered_section_parents(merged["sections"], by_id, set(preset.explicit) if preset is not None else set())
    try:
        structure = assemble(units, merged)
    except AssertionError as exc:
        # Answers that each passed validation but do not place every character exactly once together: an explicit failed reading, never
        # a crash and never a partial structure.
        raise StructureReadFailed(w, ["placement_conflict"]) from exc
    if preset is not None:
        structure.explicit, structure.notices, structure.explicit_tables = dict(preset.explicit), list(preset.notices), list(preset.tables)
    structure.windows, structure.calls, structure.input_tokens, structure.output_tokens = (
        w + 1,
        calls,
        tokens_in,
        tokens_out,
    )
    return structure


# --- the one builder ----------------------------------------------------------------------------------------------------------------


def assemble(units: list[Unit], answer: dict) -> Structure:
    """Deterministic. Markers (a section title, a requirement's identifier, its statement start and end, an attachment's start and end)
    cut the units' text into segments; each segment belongs to the state the last marker opened: section title, identifier, statement,
    note or trace of a requirement, or context of the current section. Left-out units are left out whole."""
    s = Structure(units)
    by_id = {u.id: u for u in units}
    left = {
        i
        for r in answer["left_out"]
        for i in range(int(r["from_unit"]), int(r["to_unit"]) + 1)
        if i in by_id
    }
    reqs: dict[str, Requirement] = {}
    markers: list[
        tuple[int, int, int, tuple]
    ] = []  # (unit, offset, order at one place: closing first, then opening, state)
    for sec in answer["sections"]:
        text = by_id[sec["title_unit"]].text
        if "title_start" in sec:  # read by code (explicit structure): exact offsets
            span = (sec["title_start"], sec["title_end"])
        else:
            span = _title_span(text, sec["title"]) if sec.get("title") else None
        s.sections.append(Section(sec["key"], sec["title_unit"], sec.get("parent"), span))
        begin, end = span or (0, len(text))
        markers.append((sec["title_unit"], begin, 1, ("title", sec["key"])))
        markers.append((sec["title_unit"], end, 0, ("context", sec["key"])))
    for r in answer["requirements"]:
        unit, end_unit = by_id[r["unit"]], by_id[r["end_unit"]]
        # A requirement read by code (explicit structure) gives exact offsets; a model gives start and end words.
        begin = r["start_at"] if "start_at" in r else find_start(unit.text, r["start"])
        end = r["end_at"] if "end_at" in r else find_end(end_unit.text, r["end"], begin if end_unit.id == unit.id else 0)
        req = Requirement(r["key"], unit.id, r.get("code") or None, r.get("parent"))
        reqs[req.key] = req
        s.requirements.append(req)
        if "code_at" in r:
            code_at = r["code_at"] if r["code_at"] is not None else -1
        else:
            code_at = unit.text.rfind(req.code, 0, begin + len(req.code)) if req.code else -1
        if (
            0 <= code_at < begin
        ):  # the identifier printed before the statement (another cell, a label)
            markers.append((unit.id, code_at, 1, ("identifier", req.key)))
        if req.code and code_at >= 0:
            req.code_span = Span(unit.id, code_at, code_at + len(req.code))
        markers.append((unit.id, begin, 1, ("statement", req.key)))
        markers.append((end_unit.id, end, 0, ("after", req.key)))
    for a in answer["attachments"]:
        unit = by_id[a["unit"]]
        begin = a["start_at"] if "start_at" in a else find_start(unit.text, a["start"])
        end = a["end_at"] if "end_at" in a else find_end(unit.text, a["end"], begin)
        markers.append((unit.id, begin, 2, (a["kind"], a["owner"])))
        markers.append((unit.id, end, 0, ("after", a["owner"])))
    markers.sort(key=lambda m: (m[0], m[1], m[2]))
    current_section: str | None = None
    state: tuple = ("context", None)
    k = 0
    for u in units:
        if u.id in left:
            if u.text.strip():
                s.left_out.append(Span(u.id, 0, len(u.text)))
            while k < len(markers) and markers[k][0] == u.id:
                k += 1  # a left-out unit carries no structure
            continue
        pos = 0
        while True:
            nxt = markers[k] if k < len(markers) and markers[k][0] == u.id else None
            cut = nxt[1] if nxt else len(u.text)
            _place(s, reqs, state, Span(u.id, pos, cut), current_section)
            if nxt is None:
                break
            pos, k = cut, k + 1
            kind, key = nxt[3]
            if kind == "title":
                current_section = key
                state = ("title", key)
            elif kind == "context":
                state = ("context", key)
            elif kind == "after":
                state = ("context", current_section)
            else:
                state = (kind, key)
    for req in s.requirements:
        req.statement = " ".join(t for span in req.statement_spans if (t := s.text(span).strip()))
    _assert_accounted(s)
    _check(s)
    return s


def _place(
    s: Structure,
    reqs: dict[str, Requirement],
    state: tuple,
    span: Span,
    current_section: str | None,
) -> None:
    if span.end <= span.start or not s.text(span).strip():
        return
    kind, key = state
    req = reqs.get(key) if key is not None else None
    if kind in ("title", "identifier"):
        return  # a section's title unit (the section is its reference); an identifier (the requirement's code_span)
    if kind == "statement" and req:
        req.statement_spans.append(span)
    elif kind == "note" and req:
        req.notes.append(span)
    elif kind == "trace" and req:
        req.trace.append(span)
    else:
        s.context.append((span, key if kind == "context" else current_section))


def _assert_accounted(s: Structure) -> None:
    """Every non-blank character of every unit is in exactly one place (a bug if not)."""
    claims: dict[int, list[tuple[int, int]]] = {}
    by_id = {u.id: u for u in s.units}
    for sec in {(sec.title_unit, sec.span(by_id)) for sec in s.sections}:
        claims.setdefault(sec[0], []).append(sec[1])
    for r in s.requirements:
        if r.code_span:
            first = min(
                (sp.start for sp in r.statement_spans if sp.unit == r.code_span.unit),
                default=r.code_span.end,
            )
            if r.code_span.start < first:
                claims.setdefault(r.code_span.unit, []).append((r.code_span.start, first))
    for sp in [
        *(x for r in s.requirements for x in (*r.statement_spans, *r.notes, *r.trace)),
        *(x for x, _ in s.context),
        *s.left_out,
    ]:
        claims.setdefault(sp.unit, []).append((sp.start, sp.end))
    for u in s.units:
        count = [0] * len(u.text)
        for a, b in claims.get(u.id, []):
            for i in range(a, b):
                count[i] += 1
        bad = [i for i, ch in enumerate(u.text) if ch.strip() and count[i] != 1]
        if bad:
            raise AssertionError(f"unit {u.id}: {len(bad)} characters not placed exactly once")


def _check(s: Structure) -> None:
    """Every unit that opens with one of the document's own code shapes (learned from the codes the model returned, one shape per
    code family: "men_3" and "men_3.a" are two) and that holds no requirement start is a finding that blocks write-back."""
    from app.leveling.code_shape import CodeShape, token_shape

    families: dict[str, list[str]] = {}
    for r in s.requirements:
        if r.code:
            families.setdefault(token_shape(r.code), []).append(r.code)
    shapes = [
        shape
        for codes in families.values()
        if (shape := CodeShape.from_examples(codes)) is not None
    ]
    starts = {r.unit for r in s.requirements}
    left = {sp.unit for sp in s.left_out}
    for u in s.units:
        if (
            u.id not in starts
            and u.id not in left
            and any(shape.leading(u.text) for shape in shapes)
        ):
            s.findings.append(Finding("coded_unit_not_a_requirement", u.id, True))
