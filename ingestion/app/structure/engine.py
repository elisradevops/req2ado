"""The Semantic Structure Engine (SSE): the model names the document's sections and requirements by reference to its units, code assembles one canonical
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
import logging
import re
import statistics
import time
from collections import Counter
from collections.abc import Callable
from dataclasses import asdict, dataclass, field

from app.canonical.model import BlockKind, CanonicalDoc, DocumentFormat

# --- units --------------------------------------------------------------------------------------------------------------------------

_MARKS = "|¦│‖"
_LEADING_MARK = re.compile(rf"^\s*([{_MARKS}])\s+")

logger = logging.getLogger(__name__)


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

    from app.loaders.bidi_text import logical_order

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
                    # In reading order, like the loader's own lines (app.loaders.bidi_text), so a Hebrew line still matches.
                    line = logical_order("".join(c["text"] for c in same_row))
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

# The instructions live in app/prompts/read_structure.v2.txt (prompt files are the only place prompts are written).
PROMPT = "read_structure"
RETRY_PROMPT = "read_structure_retry"
# Ends the units of a re-ask: what follows is the comma-separated problem codes of the rejected answer (client_ask says them to the model
# through RETRY_PROMPT; a test double sees them as a last line).
RETRY_MARKER = "\n#problems: "


def _system() -> str:
    from app.prompts import load_prompt, resolve_version

    return load_prompt(PROMPT, resolve_version(PROMPT))


SYSTEM = _system()

# null: the words run from the start of the unit, or to its end, so there is nothing to copy.
_SPAN = {"start": {"type": ["string", "null"]}, "end": {"type": ["string", "null"]}}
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


class CallTimedOut(Exception):
    """One part's model call ran past the route's time limit (the orchestrator cuts a structure call inside the proxy's cut, about 300 s
    in production). Not an answer and not a transient failure: the part is read as two smaller ones, never sent again as it was."""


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
        # A structure part is a bounded kind: the orchestrator cuts it inside the proxy's time limit and answers 504, which is not re-sent.
        response = client._post_chat(
            call, {**client._params(schema=schema, max_tokens=max_tokens), "budgetKind": "structure"}, user_id
        )
        if getattr(response, "status_code", 200) == 504:
            raise CallTimedOut()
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


def _search(text: str, phrase: str, after: int) -> re.Match | None:
    """The model's copied words in the text, at or after `after`; whitespace may differ, nothing else. A match on whole words wins.
    Without one, a phrase of several words may start or end inside a word; a lone word never matches inside another ("and" in
    "bandwidth"). Scripts written without spaces are matched as they are."""
    words = phrase.split()
    if not words:
        return None
    body = r"\s+".join(map(re.escape, words))
    before = r"(?<!\w)" if _spaced_letter(words[0][0]) else ""
    behind = r"(?!\w)" if _spaced_letter(words[-1][-1]) else ""
    whole = re.compile(before + body + behind).search(text, after)
    return whole if whole or len(words) == 1 else re.compile(body).search(text, after)


def _spaced_letter(char: str) -> bool:
    return char.isalnum() and ord(char) < 0x2E80


def find_start(text: str, start: str | None, after: int = 0) -> int:
    """Where the model's copy of some first words begins in the unit, at or after `after`; whitespace may differ, nothing else.
    None: the words begin where the unit (or `after`) does."""
    if start is None:
        return after
    match = _search(text, start, after)
    return match.start() if match else -1


def find_end(text: str, end: str | None, after: int = 0) -> int:
    """Where the model's copy of some last words ends in the unit (the first such place at or after `after`); -1 if absent.
    None: the words run to the end of the unit."""
    if end is None:
        return len(text)
    match = _search(text, end, after) or _search(text, end.lstrip(" ,;:"), after)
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


# Parts sized by time (Pace): a model whose speed is not measured yet reads a small first part, so the first call is quick and measures it;
# a part is never smaller than MIN_PART_CHARS (a few paragraphs), however slow the model.
FIRST_PART_CHARS = 3_000
MIN_PART_CHARS = 1_500
# The rest is cut again only when the measured speed changes the part size by more than this share (no churn on small changes).
_REPLAN_SHARE = 0.25


@dataclass
class Pace:
    """How long the model takes to read, for sizing the parts by time. `seconds_per_kchar` is what was measured before (None: nothing yet);
    `record` keeps each part's seconds per 1,000 characters for later readings; `target_seconds` is how long one part is meant to take,
    well inside the time a model call may run."""

    seconds_per_kchar: float | None
    target_seconds: float
    record: Callable[[float], None]
    clock: Callable[[], float] = time.monotonic


def _part_chars(base: int, seconds_per_kchar: float | None, target_seconds: float) -> int:
    if seconds_per_kchar is None:
        return min(base, FIRST_PART_CHARS)
    return max(MIN_PART_CHARS, min(base, int(target_seconds / seconds_per_kchar * 1000)))


def _chars(part: list[Unit]) -> int:
    return sum(len(u.text) + 30 for u in part)


def window_chars_for(max_chars: int | None, answer_budget_tokens: int | None) -> int:
    """The window size to read with: the requested size (default DEFAULT_WINDOW_CHARS), never more than the answer budget allows."""
    chars = max_chars or DEFAULT_WINDOW_CHARS
    if answer_budget_tokens:
        chars = min(chars, int(answer_budget_tokens / OUTPUT_TOKENS_PER_CHAR))
    return max(chars, 1)


def windows(units: list[Unit], max_chars: int) -> list[list[Unit]]:
    """The units in parts of `max_chars` at most. A part ends before a heading, or before a table, when one stands in its second half,
    so a table keeps its header and a requirement keeps the lines under it."""
    out: list[list[Unit]] = [[]]
    size = 0
    for u in units:
        cost = len(u.text) + 30
        if out[-1] and size + cost > max_chars:
            cut = _cut_point(out[-1], u, max_chars)
            carried = out[-1][cut:]
            carried_size = sum(len(c.text) + 30 for c in carried)
            if carried and carried_size + cost > max_chars:
                carried, carried_size = [], 0
            elif carried:
                del out[-1][cut:]
            out.append(carried)
            size = carried_size
        out[-1].append(u)
        size += cost
    return [w for w in out if w]


def _cut_point(part: list[Unit], following: Unit, max_chars: int) -> int:
    """Where a full part is best ended: an index into it, or its length to end it where it is."""
    before = [0]
    for u in part:
        before.append(before[-1] + len(u.text) + 30)
    heading = ("heading", "title")
    if following.kind in heading and part[-1].kind not in heading:
        return len(part)
    for i in range(len(part) - 1, 0, -1):
        if before[i] < max_chars / 2:
            break
        if part[i].kind in heading and part[i - 1].kind not in heading:
            return i
    if following.kind == "table_row":
        i = len(part)
        while i > 0 and part[i - 1].kind == "table_row":
            i -= 1
        if 0 < i < len(part) and before[i] >= max_chars / 2:
            return i
    return len(part)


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
        begin = find_start(unit.text, r.get("start"))
        if begin < 0:
            problems.append("start_not_found")
        elif (
            find_end(end_unit.text, r.get("end"), begin if end_unit.id == unit.id else 0)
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
        begin = find_start(unit.text, a.get("start"))
        if begin < 0 or find_end(unit.text, a.get("end"), begin) < 0:
            problems.append("attachment_not_found")
    if not problems and _overlapping(answer, ids):
        problems.append("overlapping_spans")
    return sorted(set(problems))


@dataclass(frozen=True)
class Claim:
    """One place of an answer that claims characters of a unit: which kind, which item (its index in the answer's list), which range."""

    kind: str  # "title" | "requirement" | "attachment" | "left_out"
    index: int
    unit: int
    start: int
    end: int


@dataclass(frozen=True)
class Overlap:
    """Two claims on the same characters of one unit (text is placed exactly once, so the answer cannot be assembled as it is)."""

    first: Claim
    second: Claim

    def describe(self) -> str:
        """Text-free, for the log and for the model's second try: unit, ranges and the two places."""

        def place(c: Claim) -> str:
            return f"{c.kind} {c.index}" + ("" if c.kind == "left_out" else f" (characters {c.start}-{c.end})")

        return f"unit {self.first.unit}: {place(self.first)} and {place(self.second)}"


def _claims(answer: dict, ids: dict[int, Unit]) -> list[Claim]:
    claims: list[Claim] = []
    for i, s in enumerate(answer["sections"]):
        text = ids[s["title_unit"]].text
        span = _title_span(text, str(s["title"])) if s.get("title") else (0, len(text))
        if span is not None:
            claims.append(Claim("title", i, s["title_unit"], *span))
    for i, r in enumerate(answer["requirements"]):
        unit, end_unit = ids[r["unit"]], ids[r["end_unit"]]
        begin = find_start(unit.text, r.get("start"))
        end = find_end(end_unit.text, r.get("end"), begin if end_unit.id == unit.id else 0)
        if unit.id == end_unit.id:
            claims.append(Claim("requirement", i, unit.id, begin, end))
        else:
            claims.append(Claim("requirement", i, unit.id, begin, len(unit.text)))
            for middle in range(unit.id + 1, end_unit.id):
                if middle in ids:
                    claims.append(Claim("requirement", i, middle, 0, len(ids[middle].text)))
            claims.append(Claim("requirement", i, end_unit.id, 0, end))
    for i, a in enumerate(answer["attachments"]):
        unit = ids[a["unit"]]
        begin = find_start(unit.text, a.get("start"))
        claims.append(Claim("attachment", i, unit.id, begin, find_end(unit.text, a.get("end"), begin)))
    for i, r in enumerate(answer["left_out"]):
        for u in range(int(r.get("from_unit", 0)), int(r.get("to_unit", -1)) + 1):
            if u in ids:
                claims.append(Claim("left_out", i, u, 0, len(ids[u].text)))
    return claims


def overlaps(answer: dict, ids: dict[int, Unit]) -> list[Overlap]:
    """Every pair of places of the answer that claim the same characters of a unit (an attachment that repeats its owner's statement, two
    requirements over one sentence, a section title inside a requirement, a unit left out that something else claims). Called on an answer
    whose places were all found."""
    by_unit: dict[int, list[Claim]] = {}
    for claim in _claims(answer, ids):
        by_unit.setdefault(claim.unit, []).append(claim)
    found: list[Overlap] = []
    for claims in by_unit.values():
        ordered = sorted(claims, key=lambda c: (c.start, c.end))
        for i, earlier in enumerate(ordered):
            for later in ordered[i + 1 :]:
                kinds = (earlier.kind, later.kind)
                if kinds == ("left_out", "left_out"):
                    continue  # the same unit left out twice is still left out once
                if "left_out" in kinds or later.start < earlier.end:  # a unit left out whole conflicts with any claim on it
                    found.append(Overlap(earlier, later))
    return found


def overlap_log_detail(o: Overlap, answer: dict, ids: dict[int, Unit]) -> str:
    """For the log only, text-free: why the resolver left this overlap to the model (the items' keys, parents, codes; the unit's kind)."""

    def item(c: Claim) -> str:
        if c.kind == "title":
            x = answer["sections"][c.index]
            return f"section key={x.get('key')} parent={x.get('parent')} title={'set' if x.get('title') else 'none'}"
        if c.kind == "requirement":
            x = answer["requirements"][c.index]
            return f"requirement key={x.get('key')} parent={x.get('parent')} code={'set' if x.get('code') else 'none'} end_unit={x.get('end_unit')}"
        if c.kind == "attachment":
            x = answer["attachments"][c.index]
            return f"attachment owner={x.get('owner')} kind={x.get('kind')}"
        return "left_out"

    unit = ids.get(o.first.unit)
    shape = f"unit kind={unit.kind} level={unit.level} length={len(unit.text)}" if unit else "unit unknown"
    code_in_text = ""
    if unit and {o.first.kind, o.second.kind} == {"title", "requirement"}:
        req = o.first if o.first.kind == "requirement" else o.second
        code = str(answer["requirements"][req.index].get("code") or "")
        code_in_text = f" code_in_text={bool(code) and code in unit.text}"
    return f"[{shape}{code_in_text}: {item(o.first)} | {item(o.second)}]"


def _bare_keys(open_keys: set[str]) -> dict[str, str]:
    """An open key without the part prefix the engine gave it ("sec_4" for "w0.sec_4"), when exactly one open key has that name."""
    found: dict[str, list[str]] = {}
    for key in open_keys:
        head, dot, rest = key.partition(".")
        if dot and re.fullmatch(r"w\d+", head):
            found.setdefault(rest, []).append(key)
    return {rest: keys[0] for rest, keys in found.items() if len(keys) == 1}


def keep_headings_given_open_keys(answer: dict, open_sections: set[str], ids: dict[int, Unit]) -> tuple[dict, list[int]]:
    """A section listed under a key an earlier part opened, titled on a heading of this part that no other section of the answer titles,
    is a new section the model gave an old key, never a copy (owner run 2026-12-14, the 200-requirement spec on qwen3.6:35b: "2.3 Module
    Group 2.3" came back as "w1.sec_2_2", the 2.2 left open, and dropping it as a copy lost the heading and left 2.3's requirements under
    2.2). One heading titles one section, so it keeps its heading under a key of its own, and what the answer placed under the old key
    after that heading moves under it: a section's text runs from its heading on. Anything before the heading stays where it was put.
    Answers the answer (a new dict when anything changed) and the heading units kept."""
    sections = answer.get("sections") if isinstance(answer, dict) else None
    if not isinstance(sections, list) or not open_sections:
        return answer, []
    titled: Counter[object] = Counter(x.get("title_unit") for x in sections if isinstance(x, dict))
    bare = _bare_keys(open_sections)
    renamed: list[tuple[str, str, int]] = []  # old key, new key, heading unit
    out_sections: list[object] = []
    for x in sections:
        unit = ids.get(x.get("title_unit")) if isinstance(x, dict) else None
        if (
            isinstance(x, dict)
            and (str(x.get("key")) in open_sections or str(x.get("key")) in bare)
            and unit is not None
            and (unit.kind in ("heading", "title") or unit.level is not None)
            and titled[x.get("title_unit")] == 1
        ):
            new_key = f"{x['key']}@u{unit.id}"
            renamed.append((str(x["key"]), new_key, unit.id))
            out_sections.append({**x, "key": new_key})
        else:
            out_sections.append(x)
    if not renamed:
        return answer, []

    still_listed = {str(x.get("key")) for x in out_sections if isinstance(x, dict)}

    def moved(x: object, position: object) -> object:
        if not isinstance(x, dict) or not isinstance(position, int):
            return x
        # The latest kept heading before this item, among those that took the item's parent key.
        under = [(unit, new) for old, new, unit in renamed if str(x.get("parent")) == old and unit < position]
        if under:
            return {**x, "parent": max(under)[1]}
        # Before that heading, the bare key still means the earlier part's section.
        parent = str(x.get("parent"))
        if parent in bare and parent not in still_listed and any(old == parent for old, _, _ in renamed):
            return {**x, "parent": bare[parent]}
        return x

    out = dict(answer)
    out["sections"] = [moved(x, x.get("title_unit") if isinstance(x, dict) else None) for x in out_sections]
    requirements = answer.get("requirements")
    if isinstance(requirements, list):
        out["requirements"] = [moved(r, r.get("unit") if isinstance(r, dict) else None) for r in requirements]
    return out, [unit for _, _, unit in renamed]


def drop_redeclared_sections(
    answer: dict, open_sections: set[str], open_title_units: dict[int, str] | None = None
) -> tuple[dict, list[str]]:
    """Drops the sections a part's answer lists again under a key an earlier part opened (owner finding 2026-12-14, run 6 on qwen3.6:35b).

    The earlier part placed that section's title; this part is given the key only as a parent to use. Listed again, it needs a title in
    this part, and whatever unit it takes belongs to something else (here the part's first requirement, and a heading the part's own new
    section claimed). The key is the section's identity, so this is certain: the copy goes, and anything naming the key as parent keeps
    the earlier part's section, as carried keys always do when parts merge. Answers the answer (a new dict when anything was dropped)
    and the dropped keys.

    The same section listed under a new key, titled on the heading an earlier part already placed for an open section (owner run
    2026-12-14, the 200-requirement spec, part 5: section_unit_outside_window on both tries): that heading unit is the open section's
    identity, since one heading titles one section, so the copy goes too, and whatever in this answer names the new key as parent names
    the open section's key instead. A title unit outside the part that is not an open section's heading stays for the validator."""
    sections = answer.get("sections") if isinstance(answer, dict) else None
    if not isinstance(sections, list) or not open_sections:
        return answer, []  # a malformed answer is the validator's to report, as it was
    titled = open_title_units or {}
    renamed: dict[str, str] = {}  # the new key a copy was given -> the open section's key
    # An open key written without the part prefix the engine gave it ("sec_4" for "w0.sec_4", owner real-model run 2026-12-14, the
    # customer spec, part 2 retry): the prefix is the engine's own namespace, so the bare key names that open section when exactly one has it.
    bare: dict[str, list[str]] = {}
    for key in open_sections:
        head, dot, rest = key.partition(".")
        if dot and re.fullmatch(r"w\d+", head):
            bare.setdefault(rest, []).append(key)

    def redeclared(x: object) -> bool:
        if not isinstance(x, dict):
            return False
        if str(x.get("key")) in open_sections:
            return True
        same = bare.get(str(x.get("key")))
        if same is not None and len(same) == 1:
            renamed[str(x.get("key"))] = same[0]
            return True
        carried = titled.get(x.get("title_unit")) if isinstance(x.get("title_unit"), int) else None
        if carried is not None and carried in open_sections:
            renamed[str(x.get("key"))] = carried
            return True
        return False

    dropped = [str(x["key"]) for x in sections if redeclared(x)]
    if not dropped:
        return answer, []
    kept = [x for x in sections if not (isinstance(x, dict) and str(x.get("key")) in dropped)]
    if renamed:

        def reparent(x: object) -> object:
            if isinstance(x, dict) and str(x.get("parent")) in renamed:
                return {**x, "parent": renamed[str(x["parent"])]}
            return x

        kept = [reparent(x) for x in kept]
        requirements = answer.get("requirements")
        if isinstance(requirements, list):
            return {**answer, "sections": kept, "requirements": [reparent(r) for r in requirements]}, dropped
    return {**answer, "sections": kept}, dropped


def drop_redeclared_requirements(answer: dict, open_requirements: set[str], ids: dict[int, Unit]) -> tuple[dict, list[str]]:
    """Drops the requirements a part's answer lists again from an earlier part: an open requirement's key on a unit outside this part.
    The earlier part already holds that text, and the key is given here only as a parent or owner, which it stays. A requirement on a
    unit of this part is never dropped. Answers the answer (a new dict when anything was dropped) and the dropped keys."""
    requirements = answer.get("requirements") if isinstance(answer, dict) else None
    if not isinstance(requirements, list) or not open_requirements:
        return answer, []
    bare = _bare_keys(open_requirements)
    kept, dropped = [], []
    for r in requirements:
        key = str(r.get("key")) if isinstance(r, dict) else None
        if key is not None and (key in open_requirements or key in bare) and r.get("unit") not in ids:
            dropped.append(key)
        else:
            kept.append(r)
    if not dropped:
        return answer, []
    out = {**answer, "requirements": kept}
    renamed = {key: bare[key] for key in dropped if key in bare}
    if renamed:
        # Whatever named the dropped copy by its bare key names the earlier part's requirement.
        for name, field_name in (("requirements", "parent"), ("attachments", "owner")):
            if isinstance(out.get(name), list):
                out[name] = [{**x, field_name: renamed[str(x[field_name])]} if isinstance(x, dict) and str(x.get(field_name)) in renamed else x for x in out[name]]
    return out, dropped


def keep_requirements_given_open_keys(answer: dict, open_requirements: set[str], ids: dict[int, Unit]) -> tuple[dict, list[int]]:
    """A requirement on a unit of this part, listed under a key an earlier part opened, is a requirement of its own the model gave an old
    key (owner run 2026-12-28: "bit_1" came back under the key of "tst_2"). Two requirements under one key leave one with its identifier
    only and give the other both texts. It gets a key of its own, and what this part places on it from its unit on follows it. Answers
    the answer (a new dict when anything changed) and the units concerned."""
    requirements = answer.get("requirements") if isinstance(answer, dict) else None
    if not isinstance(requirements, list) or not open_requirements:
        return answer, []
    bare = _bare_keys(open_requirements)
    renamed: list[tuple[str, str, int]] = []  # old key, new key, unit
    kept: list[object] = []
    for r in requirements:
        key = str(r.get("key")) if isinstance(r, dict) else None
        if key is not None and (key in open_requirements or key in bare) and r.get("unit") in ids:
            new_key = f"{key}@u{r['unit']}"
            renamed.append((key, new_key, r["unit"]))
            kept.append({**r, "key": new_key})
        else:
            kept.append(r)
    if not renamed:
        return answer, []

    def moved(x: object, field_name: str) -> object:
        if not isinstance(x, dict) or not isinstance(x.get("unit"), int):
            return x
        under = [(unit, new) for old, new, unit in renamed if str(x.get(field_name)) == old and unit <= x["unit"]]
        return {**x, field_name: max(under)[1]} if under else x

    out = {**answer, "requirements": [moved(r, "parent") for r in kept]}
    if isinstance(out.get("attachments"), list):
        out["attachments"] = [moved(a, "owner") for a in out["attachments"]]
    return out, [unit for _, _, unit in renamed]


def drop_identifier_only_requirements(answer: dict, ids: dict[int, Unit]) -> tuple[dict, list[int]]:
    """Drops the requirements whose whole text is one word: an id from a table that only maps ids ("| vts_gen_1"), a label
    ("Satisfies:"), a list entry ("Home;"). One word says nothing to satisfy. Its text stays section text; what it held moves to its parent. Answers the answer (a new dict when anything
    was dropped) and the units concerned."""
    requirements = answer.get("requirements") if isinstance(answer, dict) else None
    if not isinstance(requirements, list):
        return answer, []

    # An ID on its own line whose sentence the model attached as the statement is a whole requirement: dropping it would lose the sentence.
    states = {
        str(a.get("owner"))
        for a in (answer.get("attachments") if isinstance(answer.get("attachments"), list) else [])
        if isinstance(a, dict) and a.get("kind") == "statement"
    }

    def identifier_only(r: object) -> bool:
        if isinstance(r, dict) and str(r.get("key")) in states:
            return False
        if not isinstance(r, dict) or r.get("unit") != r.get("end_unit") or r.get("unit") not in ids:
            return False
        text = ids[r["unit"]].text
        begin = find_start(text, r.get("start"))
        end = find_end(text, r.get("end"), begin) if begin >= 0 else -1
        if end < 0:
            return False  # words not found: the validator's to report
        words = text[begin:end].replace("|", " ").split()
        return len(words) == 1

    dropped = [r for r in requirements if identifier_only(r)]
    if not dropped:
        return answer, []
    moved = {str(r.get("key")): r.get("parent") for r in dropped}

    def above(key: object) -> object:
        seen: set[str] = set()
        while key is not None and str(key) in moved and str(key) not in seen:
            seen.add(str(key))
            key = moved[str(key)]
        return key

    out = {**answer, "requirements": [{**r, "parent": above(r.get("parent"))} for r in requirements if not identifier_only(r)]}
    if isinstance(out.get("attachments"), list):
        out["attachments"] = [a for a in out["attachments"] if not (isinstance(a, dict) and str(a.get("owner")) in moved)]
    return out, [r["unit"] for r in dropped]


def _overlapping(answer: dict, ids: dict[int, Unit]) -> bool:
    return bool(overlaps(answer, ids))


def _same_place(a: Claim, b: Claim) -> bool:
    return a.unit == b.unit and a.start == b.start and a.end == b.end


# A line of a table of contents: dot leaders before a page number, or a numbered line ending in a tab and a page number.
_CONTENTS_LINE = re.compile(r"(?:(?:\.\s?){4,}|…{2,})\s*\d{1,4}\s*$|^\s*\d{1,3}(?:\.\d{1,3})*\.?\s[^\t]*\t\s*\d{1,4}\s*$")


def _contents_entries(answer: dict, ids: dict[int, Unit]) -> set[int]:
    """The sections that are lines of a table of contents: titled on such a line that the answer also leaves out, with no requirement and no other section under them. The text stays left out, so nothing is lost. Answers their indexes."""
    left = {u for r in answer["left_out"] for u in range(int(r.get("from_unit", 0)), int(r.get("to_unit", -1)) + 1)}
    sections = answer["sections"]
    entries = {
        i for i, s in enumerate(sections)
        if s.get("title_unit") in left and s["title_unit"] in ids
        and _CONTENTS_LINE.search(ids[s["title_unit"]].text)
    }
    while entries:
        used = {str(r.get("parent")) for r in answer["requirements"]}
        used |= {str(s.get("parent")) for i, s in enumerate(sections) if i not in entries}
        holding = {i for i in entries if str(sections[i].get("key")) in used}
        if not holding:
            break
        entries -= holding
    return entries


def resolve_overlaps(answer: dict, ids: dict[int, Unit]) -> tuple[dict, list[str]]:
    """Resolves the overlaps whose owner is not in doubt, and only those (owner finding 2026-12-14, seen live on qwen3.6:35b); answers the
    answer (a new dict when anything changed) and what was resolved, text-free. Anything else stays for the model's second try.

    - The same section (or requirement) listed twice: same unit, same characters, same parent (and code): one is kept, and whatever named
      the other as parent names the one kept. Nothing is lost: both were the same text.
    - A section titled with a unit that is not a heading (no heading kind or level), whose whole text a requirement also claims, with the
      requirement's own code in that text: the text is that requirement's, so the section goes and what it held moves to its parent.
    - A heading (heading kind or level) that a section titles whole and that the answer also lists as left out (owner run 2026-12-14, the
      240-requirement fixture, part 10 on both tries): one heading titles one section, so the heading is the section's, and only that
      unit leaves the left-out range (the rest of the range stays left out).
    - A table row that a requirement claims (whole or in part) and that the answer also lists as left out (owner run and decision
      2026-12-23, qwen3.6:35b-mlx): the requirement keeps the text, which is the document's own, so nothing is invented and nothing is
      skipped; only that row leaves the left-out range, as for a titled heading.
    The caller validates the result again: a resolution that breaks any placement rule is not used."""
    overlaps_found = overlaps(answer, ids)
    if not overlaps_found:
        return answer, []
    sections = [dict(x) for x in answer["sections"]]
    requirements = [dict(x) for x in answer["requirements"]]
    drop_sections: set[int] = set()
    drop_requirements: set[int] = set()
    renamed: dict[str, str] = {}  # a dropped item's key -> the key its children now name
    resolved: list[str] = []
    leave_left_out: set[int] = set()  # units that leave the left-out ranges: headings a section titles whole, table rows a requirement claims
    for index in _contents_entries(answer, ids):
        drop_sections.add(index)
        renamed[str(sections[index].get("key"))] = sections[index].get("parent")
        resolved.append(f"contents entry given as a section on unit {sections[index]['title_unit']}")
    for o in overlaps_found:
        a, b = o.first, o.second
        if {a.kind, b.kind} == {"title", "left_out"} and (a if a.kind == "title" else b).index in drop_sections:
            continue
        if {a.kind, b.kind} == {"title", "left_out"}:
            title = a if a.kind == "title" else b
            unit = ids[title.unit]
            heading = unit.kind in ("heading", "title") or unit.level is not None
            if heading and title.start == 0 and title.end == len(unit.text) and title.unit not in leave_left_out:
                leave_left_out.add(title.unit)
                resolved.append(f"heading titled by a section and left out on unit {title.unit}")
            continue
        if {a.kind, b.kind} == {"requirement", "left_out"}:
            req = a if a.kind == "requirement" else b
            if ids[req.unit].kind == "table_row" and req.unit not in leave_left_out:
                leave_left_out.add(req.unit)
                resolved.append(f"table row claimed by a requirement and left out on unit {req.unit}")
            continue
        if not _same_place(a, b):
            continue
        if a.kind == b.kind == "title":
            first, second = sorted((a.index, b.index))
            if second in drop_sections or first in drop_sections:
                continue
            s1, s2 = sections[first], sections[second]
            if s1.get("parent") == s2.get("parent") and str(s1.get("title") or "") == str(s2.get("title") or ""):
                drop_sections.add(second)
                renamed[str(s2.get("key"))] = str(s1.get("key"))
                resolved.append(f"duplicate section on unit {a.unit}")
        elif a.kind == b.kind == "requirement":
            first, second = sorted((a.index, b.index))
            if second in drop_requirements or first in drop_requirements:
                continue
            r1, r2 = requirements[first], requirements[second]
            if (r1.get("parent"), r1.get("code"), r1.get("end_unit")) == (r2.get("parent"), r2.get("code"), r2.get("end_unit")):
                drop_requirements.add(second)
                renamed[str(r2.get("key"))] = str(r1.get("key"))
                resolved.append(f"duplicate requirement on unit {a.unit}")
        elif {a.kind, b.kind} == {"title", "requirement"}:
            title = a if a.kind == "title" else b
            req = b if title is a else a
            unit = ids[title.unit]
            requirement = requirements[req.index]
            code = str(requirement.get("code") or "")
            whole = title.start == 0 and title.end == len(unit.text)
            if unit.kind in ("heading", "title") or unit.level is not None or not whole or not code or code not in unit.text:
                continue  # a heading, or no code to say it is a statement: not certain whose it is
            if title.index in drop_sections:
                continue
            section = sections[title.index]
            drop_sections.add(title.index)
            renamed[str(section.get("key"))] = section.get("parent")  # its children move up to its parent (None: top level)
            resolved.append(f"section titled with requirement text on unit {title.unit}")
    if not resolved:
        return answer, []

    def follow(key):
        seen = set()
        while key is not None and str(key) in renamed and str(key) not in seen:
            seen.add(str(key))
            key = renamed[str(key)]
        return key

    out = dict(answer)
    out["sections"] = [{**x, "parent": follow(x.get("parent"))} for i, x in enumerate(sections) if i not in drop_sections]
    out["requirements"] = [{**x, "parent": follow(x.get("parent"))} for i, x in enumerate(requirements) if i not in drop_requirements]
    out["attachments"] = [{**x, "owner": follow(x.get("owner"))} for x in answer["attachments"]]
    if leave_left_out:
        # Each left-out range without the headings a section titles: split around them, the rest of the range still left out.
        left_out: list[dict] = []
        for r in answer["left_out"]:
            run: list[int] = []
            for u in range(int(r["from_unit"]), int(r["to_unit"]) + 1):
                if u in leave_left_out:
                    if run:
                        left_out.append({**r, "from_unit": run[0], "to_unit": run[-1]})
                    run = []
                else:
                    run.append(u)
            if run:
                left_out.append({**r, "from_unit": run[0], "to_unit": run[-1]})
        out["left_out"] = left_out
    return out, resolved


def missing_words_note(answer: dict, ids: dict[int, Unit]) -> str:
    """What to tell the model on its second try when copied words were not found: which items, by unit id (text-free)."""
    found: list[str] = []
    for r in answer.get("requirements") or []:
        unit, end_unit = ids.get(r.get("unit")), ids.get(r.get("end_unit"))
        if unit is None or end_unit is None:
            continue
        begin = find_start(unit.text, r.get("start"))
        if begin < 0:
            found.append(f"requirement at unit {unit.id}: 'start'")
        elif find_end(end_unit.text, r.get("end"), begin if end_unit.id == unit.id else 0) < 0:
            found.append(f"requirement at unit {unit.id}: 'end' in unit {end_unit.id}")
    for a in answer.get("attachments") or []:
        unit = ids.get(a.get("unit"))
        if unit is None:
            continue
        begin = find_start(unit.text, a.get("start"))
        if begin < 0 or find_end(unit.text, a.get("end"), begin) < 0:
            found.append(f"attachment at unit {unit.id}")
    if not found:
        return ""
    return " (words not found in the unit named: " + "; ".join(found[:8]) + ". Give null instead of words where the text runs to the start or end of the unit.)"


def overlap_retry_note(answer: dict, ids: dict[int, Unit]) -> str:
    """What to tell the model on its second try when places overlap: which, by unit and character range (text-free)."""
    found = overlaps(answer, ids)
    if not found:
        return ""
    return (
        " (" + "; ".join(o.describe() for o in found[:8]) + ". Each character is placed once: a unit's text is a section title, a "
        "requirement, an attachment or left out, never two of them. Do not list an item twice.)"
    )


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


def _heading_level(unit: Unit | None) -> int | None:
    return unit.level if unit is not None and unit.kind in ("heading", "title") and unit.level else None


def _titles_onto_their_headings(merged: dict, by_id: dict[int, Unit]) -> list[int]:
    """A section titled on a paragraph that directly follows a levelled heading nothing claims is that heading's section, titled one unit
    late (owner run 2026-12-14, the 240-requirement fixture on qwen3.6:35b: chapter 10 titled on "This chapter specifies subsystem 10:
    ...", its heading "10 Subsystem 10" left out). The title moves to the heading; the paragraph is left out, as the other chapters'
    introductions were. A heading some other place claims, or a paragraph not right after a heading, is left as read. Answers the
    headings now titled."""
    titled = {sec["title_unit"] for sec in merged["sections"]}
    claimed = {u for r in merged["requirements"] for u in range(int(r["unit"]), int(r["end_unit"]) + 1)}
    claimed |= {int(a["unit"]) for a in merged["attachments"] if isinstance(a.get("unit"), int)}
    moved: list[int] = []
    for sec in merged["sections"]:
        unit, heading = by_id.get(sec["title_unit"]), by_id.get(sec["title_unit"] - 1)
        if (
            unit is not None
            and heading is not None
            and _heading_level(unit) is None
            and heading.kind == "heading"
            and heading.level
            and heading.id not in titled
            and heading.id not in claimed
            and unit.id not in claimed
        ):
            merged["left_out"] = [r for r in merged["left_out"] if not (int(r["from_unit"]) <= heading.id <= int(r["to_unit"]))]
            merged["left_out"].append({"from_unit": unit.id, "to_unit": unit.id})
            sec["title_unit"], sec["title"] = heading.id, None
            titled.add(heading.id)
            moved.append(heading.id)
    return moved


def _restore_document_headings(merged: dict, by_id: dict[int, Unit]) -> list[int]:
    """A heading the document styles with a level is part of the file's own tree (owner rule: the file's tree is the output tree). One
    the reading left out and no section titles is a section it missed (owner run 2026-12-14, the 200-requirement spec: "4.2 Module Group
    4.2" left out, its requirements put under the next heading's section). It becomes a section again, under the nearest earlier heading of
    a higher level (the top level when none). Only with every section titled on a levelled heading: otherwise the levels say nothing
    certain. Answers the units restored."""
    sections = merged["sections"]
    if not sections or any(_heading_level(by_id.get(sec["title_unit"])) is None for sec in sections):
        return []
    titled = {sec["title_unit"] for sec in sections}
    # Claimed by nothing else: no requirement runs over it, nothing is attached on it (left out, or placed nowhere at all).
    claimed = {u for r in merged["requirements"] for u in range(int(r["unit"]), int(r["end_unit"]) + 1)}
    claimed |= {int(a["unit"]) for a in merged["attachments"] if isinstance(a.get("unit"), int)}
    restored = [
        u for u, unit in sorted(by_id.items())
        # A Title is no section, nor a heading before the first section (the document's own title, a cover): only one between sections.
        if unit.kind == "heading" and unit.level and u > min(titled) and u not in titled and u not in claimed and unit.text.strip()
    ]
    if not restored:
        return []
    merged["left_out"] = [r for r in merged["left_out"] if not (int(r["from_unit"]) == int(r["to_unit"]) and int(r["from_unit"]) in restored)]
    for u in restored:
        sections.append({"key": f"doc_heading_{u}", "title_unit": u, "title": None, "parent": None})
    sections.sort(key=lambda sec: sec["title_unit"])
    for index, sec in enumerate(sections):
        if sec["key"].startswith("doc_heading_"):
            level = _heading_level(by_id[sec["title_unit"]])
            above = [earlier for earlier in sections[:index] if _heading_level(by_id[earlier["title_unit"]]) < level]
            sec["parent"] = above[-1]["key"] if above else None
    return restored


def _requirements_in_open_sections(merged: dict, by_id: dict[int, Unit]) -> int:
    """A section's text runs from its heading to the next heading of its level or higher, so a requirement is in the innermost section
    open at its place. One put under another section moves there: a section that has not started yet or has closed (owner run 2026-12-14:
    2.3's requirements under the section titled on the 2.4 heading after them), or an enclosing one (the same run, final code: 1.3.6 to
    1.3.10 under chapter 1 while "1.3" was open, given as a parent after a part break), or none at all. One under another requirement
    is not touched, and one before the first heading keeps no section.
    Only with every section titled on a levelled heading. Answers how many moved."""
    sections = sorted(merged["sections"], key=lambda sec: sec["title_unit"])
    if not sections or any(_heading_level(by_id.get(sec["title_unit"])) is None for sec in sections):
        return 0
    keys = {sec["key"] for sec in sections}
    moved = 0
    for r in merged["requirements"]:
        # Under another requirement: not touched. Under no section at all while one is open at its place (the same run: chapter 7 listed
        # again on a requirement, dropped in code, its requirements left with no section): it goes into the one open there too.
        if r.get("parent") is not None and r.get("parent") not in keys:
            continue
        stack: list[dict] = []
        for sec in sections:
            if sec["title_unit"] >= r["unit"]:
                break
            level = _heading_level(by_id[sec["title_unit"]])
            while stack and _heading_level(by_id[stack[-1]["title_unit"]]) >= level:
                stack.pop()
            stack.append(sec)
        if stack and r["parent"] != stack[-1]["key"]:
            r["parent"] = stack[-1]["key"]
            moved += 1
    return moved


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

    # Too high (owner run 2026-12-14: "3.1" read as a top-level section after "3"): the nearest earlier section numbered as the child's
    # own prefix ("3" for "3.1", "3.1" for "3.1.2") is its parent when the reading put it at the top level or under a shorter prefix.
    order = sorted(sections, key=lambda sec: sec.get("title_unit") if isinstance(sec.get("title_unit"), int) else -1)
    latest: dict[tuple[int, ...], str] = {}  # number -> the key of the latest section with it, in document order
    for s in order:
        key, parent = str(s["key"]), s.get("parent")
        child = number.get(key)
        if child is not None and key not in stated and len(child) > 1:
            prefix = next((latest[child[:k]] for k in range(len(child) - 1, 0, -1) if child[:k] in latest), None)
            given = number.get(str(parent)) if parent is not None else ()
            too_high = parent is None or (given is not None and extends(child, given) and prefix is not None and len(number[prefix]) > len(given))
            if prefix is not None and too_high:
                s["parent"] = prefix
                parent_of[key] = prefix
        if child is not None:
            latest[child] = key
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


_SHOWN_TITLES = 3
_SHOWN_TITLE_CHARS = 80


def _shown(text: str) -> str:
    """A heading as the live screen shows it: one line, cut to a readable length."""
    line = " ".join(text.split())
    return line if len(line) <= _SHOWN_TITLE_CHARS else line[: _SHOWN_TITLE_CHARS - 1].rstrip() + "…"


def read_structure(
    units: list[Unit],
    ask: Ask,
    max_chars: int | None = None,
    answer_budget_tokens: int | None = None,
    preset=None,  # noqa: ANN001 -- an app.structure.explicit.Preset: the units code already read, and what it read
    on_progress: Callable[..., None] | None = None,
    pace: Pace | None = None,
    on_call: Callable[[dict], None] | None = None,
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
    base_chars = window_chars_for(max_chars, answer_budget_tokens)
    measured: list[float] = []  # this reading's seconds per 1,000 characters, part by part

    def speed() -> float | None:
        if measured:
            return statistics.median(measured)
        return pace.seconds_per_kchar if pace is not None else None

    part_chars = _part_chars(base_chars, speed(), pace.target_seconds) if pace is not None else base_chars
    queue: list[tuple[list[Unit], int]] = [(part, 0) for part in windows(to_read, part_chars)] if to_read else []

    def seconds_left() -> float | None:
        known = speed()
        return None if known is None else round(known * sum(_chars(p) for p, _ in queue) / 1000)

    def report(done: int) -> None:
        # How far the reading is: parts read of the parts known so far (a part cut off is read as two, so the total can grow), and the
        # time the rest should take at the measured speed (None while nothing is measured).
        if on_progress is not None:
            # The work done so far, in the file's own terms: sections and requirements found up to here.
            on_progress(done, done + len(queue), seconds_left(), (len(merged["sections"]), len(merged["requirements"])))

    total_chars = _chars(to_read)

    def call_info(part: list[Unit], attempt: int, problems: list[str]) -> dict:
        # What the call about to be sent is reading, for the live screen: the part's first and last heading, the latest
        # sections found, how much of the file the accepted parts cover, and why it is asked again.
        headings = [u.text for u in part if u.kind in ("heading", "title")]
        titles = [by_id[s["title_unit"]].text for s in merged["sections"][-_SHOWN_TITLES:] if s.get("title_unit") in by_id]
        known = speed()
        return {
            "fromHeading": _shown(headings[0]) if headings else None,
            "toHeading": _shown(headings[-1]) if headings else None,
            "sectionTitles": [_shown(t) for t in titles],
            "attempt": attempt + 1,
            "retryReason": problems[0] if attempt and problems else None,
            "charsRead": max(total_chars - _chars(part) - sum(_chars(p) for p, _ in queue), 0),
            "charsTotal": total_chars,
            "expectedSeconds": None if known is None else known * _chars(part) / 1000,
        }

    calls = tokens_in = tokens_out = 0
    w = -1
    if queue:
        report(0)
    while queue:
        part, depth = queue.pop(0)
        w += 1
        open_sections, open_requirements = _open_chains(merged, by_id)
        known_sections, known_requirements = (
            {k for k, _ in open_sections},
            {k for k, _ in open_requirements},
        )
        # The heading unit each open section was titled on: a copy of it under a new key is known by that unit.
        open_title_units = {s["title_unit"]: s["key"] for s in merged["sections"] if s["key"] in known_sections}
        problems: list[str] = []
        retry_note = ""  # on the second try: which places overlapped (overlap_retry_note)
        for _attempt in range(2):  # asked once more when invalid, with what was wrong; never another model
            text = window_text(part, open_sections, open_requirements)
            if on_call is not None:
                on_call(call_info(part, _attempt, problems))
            started = pace.clock() if pace is not None else 0.0
            try:
                answer, usage = ask(SYSTEM, text + (RETRY_MARKER + ", ".join(problems) + retry_note if problems else ""), SCHEMA)
            except CallTimedOut:
                calls += 1
                problems = ["too_slow"]
                if pace is not None:  # it took at least this long: what the next parts are sized by
                    measured.append((pace.clock() - started) / max(_chars(part), 1) * 1000)
                    pace.record(measured[-1])
                break
            calls += 1
            # Cover and contents pages are read many times faster than requirements: they never size the parts after them.
            if pace is not None and answer.get("requirements"):
                measured.append((pace.clock() - started) / max(_chars(part), 1) * 1000)
                pace.record(measured[-1])
            tokens_in += int(usage.get("promptTokens") or 0)
            tokens_out += int(usage.get("completionTokens") or 0)
            cut_off = usage.get("finishReason") == "length"
            answer, kept_headings = keep_headings_given_open_keys(answer, known_sections, {u.id: u for u in part})
            if kept_headings:
                logger.info("structure part %d (units %d-%d): headings given an earlier part's key kept as new sections: units %s", w, part[0].id, part[-1].id, ", ".join(map(str, kept_headings)))
            answer, redeclared = drop_redeclared_sections(answer, known_sections, open_title_units)
            if redeclared:
                logger.info("structure part %d (units %d-%d): dropped sections re-declared from earlier parts: %s", w, part[0].id, part[-1].id, ", ".join(redeclared))
            answer, relisted = drop_redeclared_requirements(answer, known_requirements, {u.id: u for u in part})
            if relisted:
                logger.info("structure part %d (units %d-%d): dropped requirements listed again from earlier parts: %s", w, part[0].id, part[-1].id, ", ".join(relisted))
            answer, kept_requirements = keep_requirements_given_open_keys(answer, known_requirements, {u.id: u for u in part})
            if kept_requirements:
                logger.info("structure part %d (units %d-%d): requirements given an earlier part's key kept as new items: units %s", w, part[0].id, part[-1].id, ", ".join(map(str, kept_requirements)))
            answer, id_rows = drop_identifier_only_requirements(answer, {u.id: u for u in part})
            if id_rows:
                logger.info("structure part %d (units %d-%d): dropped %d requirement(s) of a single word", w, part[0].id, part[-1].id, len(id_rows))
            problems = (["cut_off"] if cut_off else []) + validate(
                answer, part, known_sections, known_requirements
            )
            retry_note = ""
            if {"start_not_found", "end_not_found", "attachment_not_found"} & set(problems):
                retry_note = missing_words_note(answer, {u.id: u for u in part})
            if problems == ["overlapping_spans"]:
                # The overlaps whose owner is certain are resolved here; the result must pass every placement rule again to be used.
                fixed, resolved = resolve_overlaps(answer, {u.id: u for u in part})
                if resolved and not validate(fixed, part, known_sections, known_requirements):
                    logger.info("structure part %d (units %d-%d): resolved in code: %s", w, part[0].id, part[-1].id, "; ".join(resolved))
                    answer, problems = fixed, []
                    break
            if "overlapping_spans" in problems:
                # Which places claim the same text: unit ids, character ranges and item kinds, never the text itself.
                found = overlaps(answer, {u.id: u for u in part})
                retry_note += overlap_retry_note(answer, {u.id: u for u in part})
                logger.warning(
                    "structure part %d (units %d-%d, attempt %d): %d overlap(s): %s",
                    w,
                    part[0].id,
                    part[-1].id,
                    _attempt + 1,
                    len(found),
                    "; ".join(f"{o.describe()} {overlap_log_detail(o, answer, {u.id: u for u in part})}" for o in found[:12]),
                )
            if not problems or (cut_off and depth < MAX_SPLIT_DEPTH and len(part) > 1):
                break
            logger.info("structure part %d (units %d-%d, attempt %d): answer not used: %s", w, part[0].id, part[-1].id, _attempt + 1, ", ".join(problems[:5]))
        if problems and ("cut_off" in problems or "too_slow" in problems) and depth < MAX_SPLIT_DEPTH and len(part) > 1:
            # Too much answer, or too much time, for one window: read it as two, in order, so the second half sees what the first opened.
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
        if pace is not None and queue and all(depth == 0 for _, depth in queue):
            # The measured speed sizes the rest: cut again when it changes the part size by more than a quarter.
            wanted = _part_chars(base_chars, speed(), pace.target_seconds)
            if abs(wanted - part_chars) > _REPLAN_SHARE * part_chars:
                part_chars = wanted
                queue = [(p, 0) for p in windows([u for q, _ in queue for u in q], part_chars)]
        report(w + 1)
    if preset is not None:
        for name in ("sections", "requirements", "attachments", "left_out"):
            merged[name] += preset.answer.get(name, [])
        # Document order, whoever read each part (both lists were already in order on their own).
        merged["sections"].sort(key=lambda sec: sec["title_unit"])
        merged["requirements"].sort(key=lambda req: req["unit"])
    _header_rows_to_headings(merged, by_id)
    if preset is None:  # a table that states its structure has no heading levels to go by
        retitled = _titles_onto_their_headings(merged, by_id)
        if retitled:
            logger.info("structure: sections titled one unit after their heading moved onto it: units %s", ", ".join(map(str, retitled)))
        restored = _restore_document_headings(merged, by_id)
        if restored:
            logger.info("structure: headings the reading left out restored as sections: units %s", ", ".join(map(str, restored)))
    _numbered_section_parents(merged["sections"], by_id, set(preset.explicit) if preset is not None else set())
    if preset is None:
        moved = _requirements_in_open_sections(merged, by_id)
        if moved:
            logger.info("structure: %d requirement(s) moved into the section open at their place", moved)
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


_HEADER_ROW = re.compile(r"^table:[^:]+:row:0$")


def _header_rows_to_headings(merged: dict, by_id: dict[int, Unit]) -> None:
    """Seen live (2026-12-13, qwen3.6:35b): the model took each table's header row ("Requirement ID | Requirement | Status/owner") as the
    title of the section above it, so every real heading after it became the previous section's text. A section the model titled with a
    table's header row is titled by the document's heading just before that table instead, when one stands there that no other section
    has and that is not left out or a requirement. Without such a heading the model's title stays (a table can name a section). A title
    read by code (explicit structure) is never changed."""
    taken = {sec["title_unit"] for sec in merged["sections"]}
    unavailable = taken | {r["unit"] for r in merged["requirements"]} | {
        i for r in merged["left_out"] for i in range(int(r["from_unit"]), int(r["to_unit"]) + 1)
    }
    ordered = sorted(merged["sections"], key=lambda sec: sec["title_unit"])
    for index, sec in enumerate(ordered):
        unit = by_id.get(sec["title_unit"])
        if "title_start" in sec or unit is None or not _HEADER_ROW.match(unit.source):
            continue
        floor = ordered[index - 1]["title_unit"] if index else -1
        # The nearest heading above the table, after the previous section's title: table rows and paragraphs between them are passed over.
        for candidate in range(sec["title_unit"] - 1, floor, -1):
            heading = by_id.get(candidate)
            if heading is None or heading.kind != "heading":
                continue
            if candidate not in unavailable:
                taken.discard(sec["title_unit"])
                sec["title_unit"], sec["title"] = candidate, None
                unavailable.add(candidate)
            break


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
        if sec.get("synthetic"):
            # Synthetic container (e.g. "Section 4.1.3" from a dotted section column):
            # keep a valid 0-length title_ref on the first member's unit, and emit NO
            # title/context markers so the member row's text stays untouched for its Requirement.
            s.sections.append(Section(sec["key"], sec["title_unit"], sec.get("parent"), (0, 0)))
            continue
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
    # The section whose opening paragraphs are being read: set at its title, cleared at its first requirement or subsection. A paragraph
    # the model left out there is that section's own text when the section is written (decided below, once the whole reading is known).
    intro_of: str | None = None
    intros: list[tuple[Span, str]] = []
    for u in units:
        if u.id in left:
            if u.text.strip():
                if intro_of is not None:
                    intros.append((Span(u.id, 0, len(u.text)), intro_of))
                else:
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
                intro_of = key
            elif kind == "context":
                state = ("context", key)
            elif kind == "after":
                state = ("context", current_section)
            else:
                state = (kind, key)
                intro_of = None
    _keep_written_intros(s, intros)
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


def _keep_written_intros(s: Structure, intros: list[tuple[Span, str]]) -> None:
    """Seen live (2026-12-13, qwen3.6:35b): the model marked a section's opening paragraph as left out, as it does boilerplate. A section
    with a requirement under it is written as an item, so that text reached neither the item nor the left-out report. Such a section keeps
    the paragraphs between its heading and its first requirement or subsection as its own text; a section that is not written leaves them
    left out, reported as before."""
    if not intros:
        return
    parent = {sec.key: sec.parent for sec in s.sections}
    requirement_parent = {r.key: r.parent for r in s.requirements}
    written: set[str] = set()
    for r in s.requirements:
        key, seen = r.parent, set()
        while key is not None and key not in seen:
            seen.add(key)
            if key in parent:
                written.add(key)
                key = parent[key]
            else:
                key = requirement_parent.get(key)
    for span, key in intros:
        if key in written:
            s.context.append((span, key))
        else:
            s.left_out.append(span)
    s.context.sort(key=lambda entry: (entry[0].unit, entry[0].start))
    s.left_out.sort(key=lambda span: (span.unit, span.start))


def _assert_accounted(s: Structure) -> None:
    """Every non-blank character of every unit is in exactly one place (a bug if not)."""
    claims: dict[int, list[tuple[int, int]]] = {}
    by_id = {u.id: u for u in s.units}
    for sec in {(sec.title_unit, sec.span(by_id)) for sec in s.sections}:
        claims.setdefault(sec[0], []).append(sec[1])
    titles = {(sec.title_unit, sec.span(by_id)) for sec in s.sections}
    for r in s.requirements:
        if r.code_span:
            first = min(
                (sp.start for sp in r.statement_spans if sp.unit == r.code_span.unit),
                default=r.code_span.end,
            )
            # The identifier's part ends where a section title in the same unit begins (a table row "ID | Section | Requirement": the
            # Section cell is the section's title, read in the marker walk as such, not as part of the identifier).
            first = min([first, *(span[0] for unit, span in titles if unit == r.code_span.unit and r.code_span.start < span[0] < first)])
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
    code family: "men_3" and "men_3.a" are two) and that holds no requirement start is a finding that blocks write-back, also when the
    model left it out (F-HF4: a coded requirement put in a left-out range was dropped without any finding)."""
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
    for u in s.units:
        if u.id not in starts and any(shape.leading(u.text) for shape in shapes):
            s.findings.append(Finding("coded_unit_not_a_requirement", u.id, True))
    _check_lines_beside(s)


_LETTERED_LINE = re.compile(r"^\s*(?:[a-z]|\d{1,2})[.)]\t")  # "a.<tab>Standard;": a list typed as plain paragraphs


def _check_lines_beside(s: Structure) -> None:
    """A list item or a lone reference id ("SYS_33") that directly follows a requirement's text and belongs to nothing is a finding.
    It does not block write-back: the line may well be section text."""
    held = {span.unit for r in s.requirements for span in (*r.statement_spans, *r.notes, *r.trace)}
    titled = {sec.title_unit for sec in s.sections}
    previous_belongs = False
    for u in s.units:
        if u.id in held or u.id in titled:
            previous_belongs = u.id in held
            continue
        loose = u.kind == "list_item" or bool(_LETTERED_LINE.match(u.text)) or (len(u.text.split()) == 1 and any(c.isdigit() for c in u.text) and any(c.isalpha() for c in u.text))
        if previous_belongs and loose:
            s.findings.append(Finding("line_beside_requirement", u.id, False))
        else:
            previous_belongs = False
