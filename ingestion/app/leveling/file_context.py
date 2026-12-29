"""What a SURVEY job's AI is told about the whole file, and what the job page shows.

Everything here is read off the parsed tables by code: no model call, and the same file gives the same text. The parts only a model can write
(purpose, system, themes, names for numbered sections) are fields a caller fills in; without them the text says what it can and no more.
The shape is shared/schemas/file-context.schema.json. File text enters a prompt through this, so every value taken from the file is put on one
line, without control characters, and cut to a bound.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal

from pydantic import BaseModel, Field

from app.canonical.model import BlockKind, CanonicalDoc, Table
from app.leveling.sheet_study import SheetPlan, infer_sheet_plan
from app.study.file_rules import TableRule, _grid

VERSION = 1
TEXT_MAX_CHARS = 3000
SCORING_TEXT_MAX_CHARS = 1200
MAX_SHEETS = 20
MAX_COLUMNS = 30
MAX_SECTIONS = 60
MAX_TERMS = 40
MAX_STANDARDS = 30

_DOTTED = re.compile(r"^\s*(\d+(?:\.\d+)+)\.?\s*$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+")
_HEBREW = re.compile(r"[\u0590-\u05ff]")
_LATIN = re.compile(r"[A-Za-z]")
_STANDARD = re.compile(r"\b(?:MIL-STD|MIL-HDBK|MIL-DTL|IEEE|ISO/IEC|ISO|IEC|STANAG|ASTM|SAE|RTCA DO|DO)[- ]?\d[\w-]*(?:\.\d+)*")
_ACRONYM = re.compile(r"(?<![\w-])[A-Z]{2,6}(?![\w-])")  # not a piece of an ID such as TGT-001
_DEFINED = re.compile(r"((?:[A-Z][A-Za-z]*[ -]){1,6}[A-Z][A-Za-z]*)\s*\(([A-Z]{2,6})\)")
# Capitalised words that are not terms of this system: units, document words, and the names standards are published under.
_NOT_TERMS = frozenset(
    "AC DC VAC VDC IEEE MIL STD ISO IEC SAE ASTM STANAG HDBK DTL RTCA DO ID NA TBD TBC TBR REQ SHALL MUST NOT AND OR THE ALL MAY".split()
)

Language = Literal["en", "he", "mixed"]
Role = Literal["id", "title", "text", "section", "group", "type", "parent", "tags", "requirement_type", "unused"]
Origin = Literal["file", "ai"]


class Column(BaseModel):
    header: str
    role: Role
    readBy: Literal["code", "ai"]
    example: str | None = None


class Section(BaseModel):
    number: str | None
    name: str | None = None
    nameOrigin: Origin | None = None
    rows: int = 0


class LeftOut(BaseModel):
    type: str  # the item type the file wrote, or "" when the row could not be read as an item
    rows: int


class Sheet(BaseModel):
    name: str | None
    rows: int
    columns: list[Column]
    sections: list[Section] = Field(default_factory=list)
    idPattern: str | None = None
    leftOut: list[LeftOut] = Field(default_factory=list)  # rows of an export that are not imported


class Term(BaseModel):
    term: str
    definition: str | None = None
    origin: Origin = "file"


class Theme(BaseModel):
    title: str
    detail: str
    sections: list[str] = Field(default_factory=list)


class OutlineEntry(BaseModel):
    number: str | None
    name: str
    level: int


class FileContext(BaseModel):
    version: int = VERSION
    aiStatus: Literal["not_run", "complete", "unavailable"] = "not_run"
    format: str
    headerLanguage: Language | None = None
    contentLanguage: Language | None = None
    sheets: list[Sheet] = Field(default_factory=list)
    outline: list[OutlineEntry] = Field(default_factory=list)  # a text document's headings
    tableCount: int = 0
    conventions: str | None = None
    terms: list[Term] = Field(default_factory=list)
    standards: list[str] = Field(default_factory=list)
    purpose: str | None = None
    system: str | None = None
    themes: list[Theme] = Field(default_factory=list)
    notes: str | None = None  # the uploader's own words about the file
    text: str = ""
    scoringText: str = ""
    hash: str = ""


def _clean(value: str, limit: int) -> str:
    line = " ".join(_CONTROL.sub(" ", value).split())
    return line if len(line) <= limit else line[: limit - 1].rstrip() + "…"


def _language(texts: Iterable[str]) -> Language | None:
    joined = " ".join(texts)
    hebrew, latin = len(_HEBREW.findall(joined)), len(_LATIN.findall(joined))
    if not hebrew and not latin:
        return None
    share = hebrew / (hebrew + latin)
    return "he" if share >= 0.8 else "en" if share <= 0.2 else "mixed"


def _role(column: int, plan: SheetPlan | None) -> Role:
    if plan is None:
        return "unused"
    if column == plan.id_column:
        return "id"
    if column == plan.title_column:
        return "title"
    if column in plan.text_columns:
        return "text"
    if column == plan.section_column:
        return "section"
    return "group" if column in plan.group_columns else "unused"


def _number_order(number: str) -> tuple[int, ...]:
    return tuple(int(part) for part in number.split("."))


def _sections(rows: list[list[str]], plan: SheetPlan | None) -> list[Section]:
    """The sheet's own hierarchy: titled group columns when it has them, else the dotted numbers of its section column."""
    if plan is None:
        return []
    if plan.group_columns:
        counts: dict[tuple[str, ...], int] = {}
        for row in rows:
            path = tuple(v for v in (_clean(row[c], 60) for c in plan.group_columns if c < len(row)) if v)
            if path:
                for depth in range(1, len(path)):
                    counts.setdefault(path[:depth], 0)
                counts[path] = counts.get(path, 0) + 1
        return [Section(number=None, name=_clean(" / ".join(p), 200), nameOrigin="file", rows=n) for p, n in list(counts.items())[:MAX_SECTIONS]]
    if plan.section_column is None:
        return []
    numbered: dict[str, int] = {}
    for row in rows:
        match = _DOTTED.match(row[plan.section_column]) if plan.section_column < len(row) else None
        if match is None:
            continue
        parts = match.group(1).split(".")
        # The row's own number is a leaf; what precedes it are the sections, each a level even with no row of its own.
        for depth in range(1, len(parts)):
            numbered.setdefault(".".join(parts[:depth]), 0)
        numbered[".".join(parts[:-1])] += 1
    return [Section(number=n[:40], rows=numbered[n]) for n in sorted(numbered, key=_number_order)[:MAX_SECTIONS]]


def _id_pattern(rows: list[list[str]], plan: SheetPlan | None) -> str | None:
    if plan is None or plan.id_column is None:
        return None
    first = next((row[plan.id_column].strip() for row in rows if plan.id_column < len(row) and row[plan.id_column].strip()), "")
    return _clean(re.sub(r"\d", "#", first), 40) or None


def _terms(texts: list[str], glossary: Mapping[str, str]) -> list[Term]:
    """Acronyms the file uses, with the definition the glossary or the file itself gives (never a guessed one)."""
    joined = "\n".join(texts)
    defined: dict[str, str] = {}
    for words, acronym in _DEFINED.findall(joined):
        parts = re.split(r"[ -]", words)
        for start in range(len(parts)):
            if "".join(p[0] for p in parts[start:]).upper() == acronym:
                defined[acronym] = words[sum(len(p) + 1 for p in parts[:start]) :]
                break
    used: dict[str, int] = {}
    for match in _ACRONYM.findall(joined):
        if match not in _NOT_TERMS:
            used[match] = used.get(match, 0) + 1
    # Defined ones first: they are what a length limit should keep.
    ordered = sorted(used, key=lambda a: (not (glossary.get(a) or defined.get(a)), -used[a], a))
    return [
        Term(term=a, definition=_clean(d, 200) if (d := glossary.get(a) or defined.get(a)) else None)
        for a in ordered[:MAX_TERMS]
    ]


_ROLE_MEANING: dict[Role, str] = {
    "id": "requirement ID",
    "title": "title",
    "text": "requirement text",
    "section": "section number",
    "group": "section name",
    "type": "item type",
    "parent": "parent link",
    "tags": "tags",
    "requirement_type": "requirement type",
    "unused": "not used",
}
_LANGUAGE_NAME = {"en": "English", "he": "Hebrew", "mixed": "Hebrew and English"}


def _count(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _render(context: FileContext, *, terms: int, depth: int) -> str:
    """The text the model is given, keeping at most `terms` terms and sections at most `depth` levels deep."""
    if context.format not in SPREADSHEET_FORMATS:
        return _render_document(context, terms=terms, depth=depth)
    rows = sum(s.rows for s in context.sheets)
    has_ids = any(s.idPattern for s in context.sheets)
    document = [context.purpose] if context.purpose else []
    document.append(f"Spreadsheet, {_count(rows, 'requirement' if has_ids else 'row')}.")
    left = [x for sheet in context.sheets for x in sheet.leftOut]
    if left:
        document.append("Not imported: " + ", ".join(_count(x.rows, f"{x.type or 'untyped'} row") for x in left) + ".")
    header, content = context.headerLanguage, context.contentLanguage
    if header and content and header != content:
        document.append(f"Headers are in {_LANGUAGE_NAME[header]}, the text is in {_LANGUAGE_NAME[content]}.")
    if content in ("en", "he"):
        document.append(f"Write all output in {_LANGUAGE_NAME[content]}.")
    blocks = ["DOCUMENT\n" + "\n".join(f"  {line}" for line in document)]
    if context.system:
        blocks.append(f"SYSTEM\n  {context.system}")
    if context.notes:
        blocks.append(f"NOTES FROM THE UPLOADER (not written in the file)\n  {context.notes}")

    columns = []
    for sheet in context.sheets:
        if len(context.sheets) > 1:
            columns.append(f'  Sheet "{sheet.name or "unnamed"}": {_count(sheet.rows, "row")}')
        columns += [f"  {c.header} = {_ROLE_MEANING[c.role]}" for c in sheet.columns]
    blocks.append("COLUMNS\n" + "\n".join(columns))

    numbered = any(s.number for sheet in context.sheets for s in sheet.sections)
    suggested = any(s.nameOrigin == "ai" for sheet in context.sheets for s in sheet.sections)
    listed: list[str] = []
    for sheet in context.sheets:
        for section in sheet.sections:
            level = section.number.count(".") + 1 if section.number else (section.name or "").count(" / ") + 1
            if level <= depth:
                label = " ".join(part for part in (section.number, section.name) if part)
                listed.append(f"  {label}" + (f" ({_count(section.rows, 'row')})" if section.rows else ""))
    if listed:
        note = " (names are AI suggestions; the file only numbers them)" if suggested else " (numbered only, the file does not name them)"
        blocks.append(f"SECTIONS{note if numbered else ''}\n" + "\n".join(listed))

    if context.terms[:terms]:
        blocks.append(
            "TERMS USED IN THE FILE\n"
            + "\n".join(f"  {t.term}: {t.definition or 'not defined in the file'}" for t in context.terms[:terms])
        )
    if context.standards:
        blocks.append("STANDARDS NAMED\n  " + ", ".join(context.standards))

    reading = [
        "Each row is one customer requirement with its own ID" + f" ({next(s.idPattern for s in context.sheets if s.idPattern)})."
        if has_ids
        else "Each row is one item."
    ]
    if not any(s.role == "group" for sheet in context.sheets for s in sheet.columns):
        reading.append("The file defines no Epics or Features.")
    blocks.append("HOW TO READ\n" + "\n".join(f"  {line}" for line in reading))
    blocks.append("LIMITS\n  Context only. Never take a value from here into a requirement.")
    return "\n\n".join(blocks)


_DOCUMENT_KIND = {"docx": "Word document", "doc": "Word document", "pdf": "PDF document", "pptx": "Presentation"}


def _render_document(context: FileContext, *, terms: int, depth: int) -> str:
    """_render for a text document: its headings stand where a spreadsheet's columns and section numbers do."""
    document = [context.purpose] if context.purpose else []
    tables = f" with {_count(context.tableCount, 'table')}" if context.tableCount else ""
    document.append(f"{_DOCUMENT_KIND.get(context.format, 'Document')}{tables}.")
    if context.contentLanguage in ("en", "he"):
        document.append(f"Write all output in {_LANGUAGE_NAME[context.contentLanguage]}.")
    blocks = ["DOCUMENT\n" + "\n".join(f"  {line}" for line in document)]
    if context.system:
        blocks.append(f"SYSTEM\n  {context.system}")
    if context.notes:
        blocks.append(f"NOTES FROM THE UPLOADER (not written in the file)\n  {context.notes}")
    listed = [
        "  " * entry.level + " ".join(part for part in (entry.number, entry.name) if part)
        for entry in context.outline
        if entry.level <= depth
    ]
    if listed:
        blocks.append("SECTIONS (the file's own headings)\n" + "\n".join(listed))
    if context.terms[:terms]:
        blocks.append(
            "TERMS USED IN THE FILE\n"
            + "\n".join(f"  {t.term}: {t.definition or 'not defined in the file'}" for t in context.terms[:terms])
        )
    if context.standards:
        blocks.append("STANDARDS NAMED\n  " + ", ".join(context.standards))
    if context.conventions:
        blocks.append(f"HOW TO READ\n  {context.conventions}")
    blocks.append("LIMITS\n  Context only. Never take a value from here into a requirement.")
    return "\n\n".join(blocks)


def _bounded_text(context: FileContext) -> str:
    """The text within its bound: terms are dropped first, then the deepest section levels; the reading rules are never cut."""
    terms, depth = len(context.terms), 12
    text = _render(context, terms=terms, depth=depth)
    while len(text) > TEXT_MAX_CHARS and (terms > 0 or depth > 0):
        terms, depth = (terms // 2, depth) if terms > 0 else (0, depth - 1)
        text = _render(context, terms=terms, depth=depth)
    if len(text) <= TEXT_MAX_CHARS:
        return text
    marker = "\n\nHOW TO READ" if "\n\nHOW TO READ" in text else "\n\nLIMITS"
    head, _, tail = text.rpartition(marker)
    tail = marker + tail
    return head[: TEXT_MAX_CHARS - len(tail) - 1].rstrip() + "…" + tail


def _scoring_text(context: FileContext) -> str:
    """The short form for quality scoring: what the system is, what its terms mean, and that this background is not evidence."""
    lines = [f"System: {context.system}"] if context.system else []
    defined = [f"{t.term} = {t.definition}" for t in context.terms if t.definition]
    if defined:
        lines.append("Terms: " + "; ".join(defined) + ".")
    if context.notes:
        lines.insert(1 if context.system else 0, f"Uploader's notes: {context.notes}")
    if not lines:
        return ""
    limit = "Background only: it explains terms and is never evidence that a requirement says something."
    return _clean(" ".join(lines), SCORING_TEXT_MAX_CHARS - len(limit) - 1) + " " + limit


def finish(context: FileContext) -> FileContext:
    """Writes `text`, `scoringText` and `hash` from the fields; call again after filling in the model-written ones."""
    text, scoring = _bounded_text(context), _scoring_text(context)
    digest = hashlib.sha256(f"{context.version}\x00{text}\x00{scoring}".encode()).hexdigest()
    return context.model_copy(update={"text": text, "scoringText": scoring, "hash": digest})


SPREADSHEET_FORMATS = frozenset({"xlsx", "xls", "csv"})
REQUEST_MAX_CHARS = 6000
_TITLES_PER_SECTION = 8
_FACTS = re.compile(r"\d+(?:\.\d+)?|\b[A-Z]{2,}\b")


def orientation_request(context: FileContext, tables: list[Table], plans: Mapping[str, SheetPlan] | None = None) -> str:
    """What the model is shown besides the first rows: the facts code read, and for each numbered section the titles of its own rows and
    the numbers of the sections directly under it. A parent is named for both together, so neither may hide the other."""
    own: dict[str, list[str]] = {}
    under: dict[str, set[str]] = {}
    for table in tables[:MAX_SHEETS]:
        # The model's reading of the sheet, where there is one; code's own reading only when the model gave none.
        plan = (plans or {}).get(table.id) or infer_sheet_plan(table)
        if plan is None or plan.section_column is None:
            continue
        column = plan.title_column if plan.title_column is not None else next(iter(plan.text_columns), None)
        for cells in table.cells[plan.header_rows :]:
            row = [c.text if c is not None else "" for c in cells]
            match = _DOTTED.match(row[plan.section_column]) if plan.section_column < len(row) else None
            if match and column is not None and column < len(row) and row[column].strip():
                levels = match.group(1).split(".")[:-1]
                if not levels:
                    continue
                own.setdefault(".".join(levels), []).append(_clean(row[column], 80))
                for depth in range(1, len(levels)):
                    under.setdefault(".".join(levels[:depth]), set()).add(".".join(levels[: depth + 1]))
    lines = []
    for number in sorted(own.keys() | under.keys(), key=_number_order):
        parts = []
        if found := own.get(number):
            step = max(1, len(found) // _TITLES_PER_SECTION)
            parts.append("own rows: " + "; ".join(found[::step][:_TITLES_PER_SECTION]))
        if below := under.get(number):
            parts.append("subsections: " + ", ".join(sorted(below, key=_number_order)))
        lines.append(f"{number} | " + " | ".join(parts))
    return (context.text + "\n\nROW TITLES BY SECTION\n" + "\n".join(lines))[:REQUEST_MAX_CHARS]


def add_ai(context: FileContext, answer: object, tables: list[Table], text: str = "") -> FileContext:
    """The model-written parts, kept only where the file bears them out: a sentence naming a number or an abbreviation that is nowhere in
    the file is dropped. An answer with nothing usable leaves the code-read context, marked as without its AI part."""
    source = " ".join([context.text, text, *(cell.text for t in tables for row in t.cells for cell in row if cell is not None)])
    known = set(_FACTS.findall(source))

    def grounded(value: object, limit: int) -> str | None:
        if not isinstance(value, str) or not value.strip():
            return None
        line = _clean(value, limit)
        return line if set(_FACTS.findall(line)) <= known else None

    given = answer if isinstance(answer, dict) else {}
    numbers = {s.number for sheet in context.sheets for s in sheet.sections if s.number}
    numbers |= {entry.number for entry in context.outline if entry.number}
    themes = []
    for theme in given.get("themes") or []:
        if not isinstance(theme, dict):
            continue
        title, detail = grounded(theme.get("title"), 80), grounded(theme.get("detail"), 240)
        if title and detail:
            listed = [str(n).removeprefix("Section ").strip() for n in theme.get("sections") or []]
            themes.append(Theme(title=title, detail=detail, sections=[n for n in listed if n in numbers][:12]))

    names: dict[str, str] = {}
    for entry in given.get("section_names") or []:
        if isinstance(entry, dict) and str(entry.get("number")) in numbers:
            number = str(entry.get("number"))
            label = strip_own_number(str(entry.get("name") or ""), number)
            if name := grounded(label, 200):
                names[number] = name
    # A number used on two sheets would not say which section a name is for.
    numbered = [sheet for sheet in context.sheets if any(s.number for s in sheet.sections)]
    sheets = list(context.sheets)
    if len(numbered) == 1:
        sheets = [
            sheet.model_copy(
                update={
                    "sections": [
                        s.model_copy(update={"name": names[s.number], "nameOrigin": "ai"}) if s.number in names else s for s in sheet.sections
                    ]
                }
            )
            for sheet in sheets
        ]
    purpose, system = grounded(given.get("purpose"), 600), grounded(given.get("system"), 600)
    if system and len(system.split()) < 4:
        system = None  # "The system" names nothing
    conventions = grounded(given.get("conventions"), 300)
    usable = bool(purpose or system or themes or names)
    return finish(
        context.model_copy(
            update={
                "purpose": purpose,
                "system": system,
                "conventions": conventions,
                "themes": themes[:8],
                "sheets": sheets,
                "aiStatus": "complete" if usable else "unavailable",
            }
        )
    )


def strip_own_number(label: str, number: str) -> str:
    """A section's name without that section's own number, so a name that merely starts with a figure ("28 VDC Input") stays whole."""
    own = rf"^(?:Section\s+)?{re.escape(number)}(?!\w|\.\w)[\s.:)\-–—]*"
    return re.sub(own, "", label.strip(), flags=re.IGNORECASE)


def section_names(context: FileContext | None) -> dict[str, str]:
    """Section number -> the name the model gave it."""
    return {
        s.number: s.name
        for sheet in (context.sheets if context else [])
        for s in sheet.sections
        if s.number and s.name and s.nameOrigin == "ai"
    }


_NUMBERED_HEADING = re.compile(r"^(\d+(?:\.\d+)*)[.)]?\s+(\S.*)$")
_OUTLINE_LEVELS = 3
MAX_OUTLINE = 200


def build_document_context(
    doc: CanonicalDoc, *, glossary: Mapping[str, str] | None = None, notes: str | None = None
) -> FileContext | None:
    """The code-only context of a text document (Word, PDF and the like), or None when there is nothing in it to describe."""
    outline: list[OutlineEntry] = []
    body: list[str] = []
    for block in doc.blocks:
        if block.kind != BlockKind.HEADING:
            body.append(block.text)
            continue
        level, heading = block.heading_level or 1, _clean(block.text, 200)
        if level <= _OUTLINE_LEVELS and heading and len(outline) < MAX_OUTLINE:
            numbered = _NUMBERED_HEADING.match(heading)
            number, name = numbered.groups() if numbered else (None, heading)
            outline.append(OutlineEntry(number=number, name=name, level=level))
    body += [cell.text for table in doc.tables for row in table.cells for cell in row if cell is not None]
    body = [b for b in body if b.strip()]
    if not body and not outline:
        return None
    standards = sorted({_clean(m.group(0), 60) for text in body for m in _STANDARD.finditer(text)})
    return finish(
        FileContext(
            format=str(doc.document.format)[:20],
            contentLanguage=_language(body),
            outline=outline,
            tableCount=len(doc.tables),
            terms=_terms([_clean(t, 2000) for t in body], glossary or {}),
            standards=standards[:MAX_STANDARDS],
            notes=_clean(notes, 1000) or None if notes else None,
        )
    )


def _rule_role(column: int, rule: TableRule) -> Role:
    """A column's part in an export whose own headings say what each item is (app.study.file_rules)."""
    if column == rule.type_col:
        return "type"
    if column in rule.level_cols or column == rule.title_col:
        return "title"
    if column == rule.customer_id_col:
        return "id"
    if column in rule.description_cols:
        return "text"
    if column == rule.tags_col:
        return "tags"
    if column == rule.requirement_type_col:
        return "requirement_type"
    if rule.nesting == "id_parent" and column in (rule.id_col, rule.parent_col):
        return "parent"
    return "unused"


def _rule_sheet(table: Table, rule: TableRule) -> tuple[Sheet, list[str], list[str]]:
    """The sheet as the rule that builds its items reads it, with its headers and the text of its imported rows. Read this way and no
    other: a second guess at the columns would tell the reader, and the model, something the items do not show."""
    grid = _grid(table)
    headers = grid[rule.header_row]
    body = grid[rule.header_row + 1 :]
    columns = [
        Column(
            header=_clean(headers[index], 200) or f"Column {index + 1}",
            role=_rule_role(index, rule),
            readBy="code",
            example=_clean(next((r[index] for r in body if r[index].strip()), ""), 120) or None,
        )
        for index in range(min(len(headers), MAX_COLUMNS))
    ]
    kept = rule.kept
    by_position = dict(enumerate(rule.rows))
    paths: dict[int, str] = {}
    under: dict[int, int] = {}
    for position, row in by_position.items():
        if row.type is None or row.skipped is not None:
            continue
        if row.type == "Requirement":
            if row.parent is not None:
                under[row.parent] = under.get(row.parent, 0) + 1
            continue
        names, at, seen = [], position, set()
        while at is not None and at not in seen:
            seen.add(at)
            names.append(_clean(by_position[at].title, 60))
            at = by_position[at].parent
        paths[position] = _clean(" / ".join(reversed(names)), 200)
    skipped: dict[str, int] = {}
    for row in rule.rows:
        if row.skipped:
            label = _clean(row.raw_type, 40)
            skipped[label] = skipped.get(label, 0) + 1
    codes = [grid[r.row][rule.customer_id_col].strip() for r in kept] if rule.customer_id_col is not None else []
    first_code = next((c for c in codes if c), "")
    sheet = Sheet(
        name=_clean(table.caption, 200) if table.caption else None,
        rows=sum(1 for r in kept if r.type == "Requirement"),
        columns=columns,
        sections=[Section(number=None, name=name, nameOrigin="file", rows=under.get(at, 0)) for at, name in list(paths.items())[:MAX_SECTIONS]],
        idPattern=_clean(re.sub(r"\d", "#", first_code), 40) or None,
        leftOut=[LeftOut(type=t, rows=n) for t, n in list(skipped.items())[:10]],
    )
    texts = [r.title for r in kept] + [grid[r.row][c] for r in kept for c in rule.description_cols if grid[r.row][c]]
    return sheet, headers, texts


def build_file_context(
    tables: list[Table],
    *,
    document_format: str,
    plans: Mapping[str, SheetPlan] | None = None,
    glossary: Mapping[str, str] | None = None,
    notes: str | None = None,
    rules: Mapping[str, TableRule] | None = None,
) -> FileContext | None:
    """The code-only context of a table-based file, or None when no table has rows. `plans` (table id -> plan) are the model's reading of
    the columns where it gave one; other tables are read by the deterministic rules. A table with a rule in `rules` is read by that rule."""
    sheets: list[Sheet] = []
    headers_seen: list[str] = []
    body_seen: list[str] = []
    for table in tables[:MAX_SHEETS]:
        grid = [[cell.text if cell is not None else "" for cell in row] for row in table.cells]
        rule = (rules or {}).get(table.id)
        if rule is not None:
            sheet, headers, texts = _rule_sheet(table, rule)
            headers_seen += headers
            body_seen += texts
            sheets.append(sheet)
            continue
        ai_plan = (plans or {}).get(table.id)
        plan = ai_plan or infer_sheet_plan(table)
        header_rows = plan.header_rows if plan else 1
        rows = [row for row in grid[header_rows:] if any(c.strip() for c in row)]
        if not rows:
            continue
        headers = grid[header_rows - 1] if header_rows else []
        columns = []
        for index in range(min(len(grid[0]), MAX_COLUMNS)):
            header = _clean(headers[index], 200) if index < len(headers) else ""
            example = next((row[index] for row in rows if index < len(row) and row[index].strip()), "")
            columns.append(
                Column(
                    header=header or f"Column {index + 1}",
                    role=_role(index, plan),
                    readBy="ai" if ai_plan else "code",
                    example=_clean(example, 120) or None,
                )
            )
        headers_seen += headers
        text_columns = set(plan.text_columns) | ({plan.title_column} if plan and plan.title_column is not None else set()) if plan else None
        body_seen += [c for row in rows for i, c in enumerate(row) if c and (not text_columns or i in text_columns)]
        sheets.append(
            Sheet(
                name=_clean(table.caption, 200) if table.caption else None,
                rows=len(rows),
                columns=columns,
                sections=_sections(rows, plan),
                idPattern=_id_pattern(rows, plan),
            )
        )
    if not sheets:
        return None
    standards = sorted({_clean(m.group(0), 60) for text in body_seen for m in _STANDARD.finditer(text)})
    return finish(
        FileContext(
            format=document_format[:20],
            headerLanguage=_language(headers_seen),
            contentLanguage=_language(body_seen),
            sheets=sheets,
            terms=_terms([_clean(t, 2000) for t in body_seen], glossary or {}),
            standards=standards[:MAX_STANDARDS],
            notes=_clean(notes, 1000) or None if notes else None,
        )
    )


# The background quality scoring is given while a job (or one rescore) runs. A context variable, so it reaches the checks call through the
# scoring passes and their worker threads (app.job_cancel.submit_in_context) without every one of them passing it on.
_SCORING_BACKGROUND: ContextVar[str] = ContextVar("scoring_background", default="")


@contextmanager
def scoring_background(text: str | None) -> Iterator[None]:
    token = _SCORING_BACKGROUND.set(_clean(text or "", SCORING_TEXT_MAX_CHARS))
    try:
        yield
    finally:
        _SCORING_BACKGROUND.reset(token)


def current_scoring_background() -> str:
    return _SCORING_BACKGROUND.get()
