# ingestion/app/leveling/sheet_study.py
"""Spreadsheets as lists of requirements, read by the model and applied by code.

A sheet of 2,000 rows used to reach the model as ONE call (SURVEY) or become ONE work item with the whole table as its description
(BASELINE): the call failed or kept a few hundred rows, and nothing said which. What a row means depends on the file (a requirements
list, a lookup table, a test matrix), so the model is asked to STUDY the sheet, once, from a bounded sample: which rows are headers, which
column holds each requirement's id, title and text, which low-cardinality columns are the sections the rows fall under. Code then applies
that plan to EVERY row, word for word, so no row is skipped and no cell value is rewritten, and the cost no longer grows with the row count.

The plan is checked against the sheet before it is used (columns in range, the chosen text columns actually filled, section columns
that really group). A plan that fails the check, a model that says the sheet is not a list of requirements, or a failed call leaves the
sheet where it was (the model-driven path as before) and says so in a warning: never a half-mapped sheet.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Protocol

from app.canonical.model import SourceRef, Table
from app.job_cancel import JobCancelled
from app.leveling.customer_id import extract_customer_requirement_code
from app.leveling.id_hierarchy import HierarchyRow
from app.workitem.model import IntegrityWarning, WarningKind

logger = logging.getLogger(__name__)

# What the model is shown: enough rows to see the shape of the sheet, never the sheet.
SAMPLE_HEAD_ROWS = 40
SAMPLE_TAIL_ROWS = 5
SAMPLE_CELL_CHARS = 160
SAMPLE_MAX_CHARS = 14_000

# The most section levels a plan may use (as many title levels as an Azure DevOps tree export carries: the sheet's own tree is kept, every
# level of it; owner, 2026-11-29), and how much of the data a chosen column must fill to be believed.
MAX_GROUP_COLUMNS = 6
MIN_FILLED_FRACTION = 0.3
# A column whose values are nearly all different is an identifier or free text, not a section a row falls under.
MAX_GROUP_DISTINCT_FRACTION = 0.5
MAX_HEADER_ROWS = 5

_SHALL = re.compile(r"\bshall\b", re.IGNORECASE)
_OBLIGATION = re.compile(r"\b(?:shall|must)\b", re.IGNORECASE)
_PLAIN_INT = re.compile(r"^\d+$")
_DOTTED_SECTION = re.compile(r"^\s*(\d+(?:\.\d+)+)\.?\s*$")
MIN_SECTION_MATCH_FRACTION = 0.6


def infer_sheet_plan(table: Table) -> SheetPlan | None:
    """Deterministic fallback plan when the model declines a sheet (e.g. Hebrew headers
    with English cells) that clearly holds requirements (coded IDs or >=50% obligation
    statements). Language-independent: relies only on cell shapes and statistics."""
    grid = _grid(table)
    if len(grid) < 2 or not grid[0]:
        return None
    width = len(grid[0])
    header_rows = 1
    data = [row for row in grid[header_rows:] if any(c.strip() for c in row)]
    if len(data) < 2:
        return None

    # 1. Coded customer requirement ID column (e.g. RR-REQ-104)
    id_column: int | None = None
    best_id_share = 0.0
    for col in range(width):
        vals = [row[col].strip() for row in data if col < len(row) and row[col].strip()]
        if not vals:
            continue
        matched = sum(1 for v in vals if extract_customer_requirement_code(v) == v)
        share = matched / len(vals)
        if share >= 0.5 and share > best_id_share:
            best_id_share = share
            id_column = col

    # 2. Dotted section column (e.g. 4.1.1, 4.1.3.1)
    section_column = _detect_section_column(data, width, {id_column} if id_column is not None else set())

    # 3. Obligation / long-text statement column
    taken = {c for c in (id_column, section_column) if c is not None}
    details_col: int | None = None
    best_details_avg = 0.0
    obligation_rows = sum(1 for row in data if any(_OBLIGATION.search(c) for c in row))
    for col in range(width):
        if col in taken:
            continue
        vals = [row[col].strip() for row in data if col < len(row) and row[col].strip()]
        if not vals:
            continue
        avg_len = sum(len(v) for v in vals) / len(vals)
        ob_share = sum(1 for v in vals if _OBLIGATION.search(v)) / len(vals)
        if (avg_len >= 50 or ob_share >= 0.5) and avg_len > best_details_avg:
            best_details_avg = avg_len
            details_col = col

    if id_column is None and obligation_rows / len(data) < 0.5:
        return None

    # 4. Short title column (non-integer, distinct, medium length)
    taken_with_details = taken | ({details_col} if details_col is not None else set())
    title_column: int | None = None
    best_title_avg = 0.0
    for col in range(width):
        if col in taken_with_details:
            continue
        vals = [row[col].strip() for row in data if col < len(row) and row[col].strip()]
        if not vals or all(_PLAIN_INT.match(v) for v in vals):
            continue
        avg_len = sum(len(v) for v in vals) / len(vals)
        distinct_ratio = len(set(vals)) / len(vals)
        if 6 <= avg_len <= 80 and distinct_ratio >= 0.5 and avg_len > best_title_avg:
            best_title_avg = avg_len
            title_column = col

    text_columns = (details_col,) if details_col is not None else ()
    if title_column is None and not text_columns:
        return None

    # 5. Low-cardinality group columns (only when no dotted section column was found)
    group_columns: list[int] = []
    if section_column is None:
        used = taken_with_details | ({title_column} if title_column is not None else set())
        for col in range(width):
            if col in used:
                continue
            vals = [row[col].strip() for row in data if col < len(row) and row[col].strip()]
            if not vals or all(_PLAIN_INT.match(v) for v in vals):
                continue
            distinct = len(set(vals))
            if 1 <= distinct <= max(2, int(len(data) * MAX_GROUP_DISTINCT_FRACTION)):
                group_columns.append(col)

    return SheetPlan(
        header_rows=header_rows,
        id_column=id_column,
        title_column=title_column,
        text_columns=text_columns,
        group_columns=tuple(group_columns[:MAX_GROUP_COLUMNS]),
        summary=f"Requirements sheet ({len(data)} rows)",
        section_column=section_column,
    )


def _prefix_chain(code: str) -> list[str]:
    """Parent prefixes of a dotted section number, outermost first:
    '4.1.1' -> ['4', '4.1'], '4.1.3.1' -> ['4', '4.1', '4.1.3']."""
    parts = code.strip().rstrip(".").split(".")
    return [".".join(parts[:i]) for i in range(1, len(parts))]


def _detect_section_column(data: list[list[str]], width: int, excluded: set[int]) -> int | None:
    """Finds a column of dotted leaf section numbers (e.g. 4.1.1, 4.1.3.1) that was not
    chosen as a group_column (typically because every row is unique). Requires at least one
    dot so plain row counters (1, 2, 3...) never match."""
    best: tuple[float, int] | None = None
    for column in range(width):
        if column in excluded:
            continue
        values = [row[column].strip() for row in data if column < len(row) and row[column].strip()]
        if not values:
            continue
        matched = [m.group(1) for v in values if (m := _DOTTED_SECTION.match(v))]
        fraction = len(matched) / len(values)
        if fraction < MIN_SECTION_MATCH_FRACTION:
            continue
        parent_counts: dict[str, int] = {}
        for code in matched:
            chain = _prefix_chain(code)
            if chain:
                parent_counts[chain[-1]] = parent_counts.get(chain[-1], 0) + 1
        has_shared_parent = any(c >= 2 for c in parent_counts.values())
        if not has_shared_parent and len(parent_counts) < 2:
            continue
        if best is None or fraction > best[0]:
            best = (fraction, column)
    return best[1] if best is not None else None


class SheetStudyClient(Protocol):
    def study_spreadsheet(self, sample: dict, user_id: str | None = None) -> dict: ...


@dataclass(frozen=True)
class SheetPlan:
    """How the model read one sheet. Column numbers count from 0, as in the sample it was shown."""

    header_rows: int
    id_column: int | None
    title_column: int | None
    text_columns: tuple[int, ...]
    group_columns: tuple[int, ...]  # outermost section first
    summary: str  # the model's one-line reading of the sheet, shown to the reviewer
    section_column: int | None = None
    section_rows: str = "none"  # how rows that only name a section are marked; see SECTION_ROW_MARKS


SECTION_ROW_MARKS = ("only_one_cell_filled", "id_without_text")
_NUMBERED_HEADING = re.compile(r"^\s*(\d+(?:\.\d+)*)\.?(?=\s|$)")


def section_row_label(plan: SheetPlan, row: list[str]) -> str | None:
    """The heading a row states when it only names the section for the rows below (marked the way the model said), else None."""
    filled = [c for c, value in enumerate(row) if value.strip()]
    if plan.section_rows == "only_one_cell_filled":
        return row[filled[0]].strip() if len(filled) == 1 else None
    if plan.section_rows == "id_without_text" and plan.id_column in filled and not any(row[c].strip() for c in plan.text_columns):
        title = row[plan.title_column].strip() if plan.title_column is not None else ""
        return f"{row[plan.id_column].strip()} {title}".strip()
    return None


def nest_heading(path: list[tuple[str | None, str]], label: str) -> None:
    """Puts a section row into the headings in force: a numbered one sits under those whose numbers it extends, any other replaces them."""
    match = _NUMBERED_HEADING.match(label)
    number = match.group(1) if match else None
    above = [(n, text) for n, text in path if number and n and number.startswith(f"{n}.")]
    path[:] = [*above, (number, label)]


def unused_columns(table: Table, plan: SheetPlan) -> list[str]:
    """The headings of columns that hold something but were given no role, so the reviewer can see what was not read."""
    grid = _grid(table)
    width = len(grid[0]) if grid else 0
    labels = _header_labels(grid, plan.header_rows, width)
    used = {plan.id_column, plan.title_column, plan.section_column, *plan.text_columns, *plan.group_columns}
    return [
        labels[c] or f"column {c}"
        for c in range(width)
        if c not in used and any(row[c].strip() for row in grid[plan.header_rows :])
    ]


def mapped_message(table: Table, plan: SheetPlan, items: int) -> str:
    skipped = unused_columns(table, plan)
    note = f" Columns not read: {', '.join(skipped)}." if skipped else ""
    return f'Sheet "{table.caption or table.id}" was read row by row: {items} item(s).{note}'


@dataclass(frozen=True)
class SheetMapping:
    """What came of studying one sheet: `rows` is None when the sheet was not mapped, and `reason` then says why."""

    rows: list[HierarchyRow] | None
    plan: SheetPlan | None
    reason: str | None
    # Rows that were blank and so produced nothing (counted, never silently lost: a row with any content always produces an item).
    blank_rows: int = 0
    item_rows: int = 0
    # Set when the column read as the requirements' text holds no words, also after the model was asked a second time.
    unclear: str | None = None


_PUNCTUATION = ".,;:!?()[]{}\"'“”‘’"


def holds_words(text: str) -> bool:
    """Whether a cell says anything, rather than being only a number or a code ("4.1.1", "RR-REQ-104"): a token with a digit in it
    is never a word."""
    tokens = (token.strip(_PUNCTUATION) for token in text.split())
    return any(len(t) >= 2 and not any(c.isdigit() for c in t) for t in tokens)


def _wordless_text(plan: SheetPlan, grid: list[list[str]]) -> str | None:
    """What is wrong with the column the plan reads each requirement's text from: most of its cells hold no words. None when it is fine."""
    column = plan.text_columns[0] if plan.text_columns else plan.title_column
    values = [row[column].strip() for row in grid[plan.header_rows :] if row[column].strip()]
    if not values or sum(holds_words(v) for v in values) * 2 >= len(values):
        return None
    return f"column {column} was chosen as the requirement text, but most of its cells hold only numbers or codes"


def _grid(table: Table) -> list[list[str]]:
    return [[(cell.text if cell is not None else "") for cell in row] for row in table.cells]


def _clip(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= SAMPLE_CELL_CHARS else text[:SAMPLE_CELL_CHARS] + "…"


def sheet_sample(table: Table) -> dict:
    """The bounded view the model studies: the first rows, the last few, and what each column looks like over the WHOLE sheet."""
    grid = _grid(table)
    width = len(grid[0]) if grid else 0
    body = grid
    columns = []
    for index in range(width):
        values = [row[index].strip() for row in body]
        filled = [v for v in values if v]
        columns.append(
            {
                "column": index,
                "filledFraction": round(len(filled) / len(values), 2) if values else 0,
                "distinctValues": len(set(filled)),
                "averageLength": round(sum(len(v) for v in filled) / len(filled)) if filled else 0,
            }
        )
    head = [{"row": i, "cells": [_clip(c) for c in grid[i]]} for i in range(min(SAMPLE_HEAD_ROWS, len(grid)))]
    tail_start = max(SAMPLE_HEAD_ROWS, len(grid) - SAMPLE_TAIL_ROWS)
    tail = [{"row": i, "cells": [_clip(c) for c in grid[i]]} for i in range(tail_start, len(grid))]
    sample = {
        "sheet": table.caption or table.id,
        "rowCount": len(grid),
        "columnCount": width,
        "columns": columns,
        "firstRows": head,
        "lastRows": tail,
    }
    # A very wide or very wordy sheet: shrink the rows shown until it fits, keeping every column's statistics.
    while len(str(sample)) > SAMPLE_MAX_CHARS and len(sample["firstRows"]) > 5:
        sample["firstRows"] = sample["firstRows"][: max(5, len(sample["firstRows"]) // 2)]
    return sample


def _int_or_none(value: object, width: int) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < width else None


def validate_sheet_plan(raw: dict, grid: list[list[str]]) -> SheetPlan | str:
    """The model's answer as a SheetPlan, or the reason it cannot be used. Checked against the sheet itself: the model can misread a
    column number, and a plan applied to the wrong column would turn every row into the wrong text."""
    if raw.get("kind") != "requirements_list":
        return "the model read this sheet as something other than a list of requirements"
    width = len(grid[0]) if grid else 0
    header_rows = raw.get("header_rows")
    if not isinstance(header_rows, int) or isinstance(header_rows, bool) or not 0 <= header_rows <= min(MAX_HEADER_ROWS, len(grid) - 1):
        return "the model gave a header row count that does not fit the sheet"
    data = grid[header_rows:]
    id_column = _int_or_none(raw.get("id_column"), width)
    title_column = _int_or_none(raw.get("title_column"), width)
    raw_text = raw.get("text_columns")
    text_columns = tuple(
        dict.fromkeys(c for c in (raw_text if isinstance(raw_text, list) else []) if _int_or_none(c, width) is not None)
    )
    if title_column is None and not text_columns:
        return "the model named no column holding the requirement text"
    # The column of outline numbers the model named: it says where a row sits, so it is never also a title, text or group column.
    section_column = _int_or_none(raw.get("section_column"), width)
    if section_column == id_column:
        section_column = None
    if section_column is not None:
        title_column = None if title_column == section_column else title_column
        text_columns = tuple(c for c in text_columns if c != section_column)
        if title_column is None and not text_columns:
            return "the model named a section number column but no column holding the requirement's title or text"
    used = [c for c in (title_column, *text_columns) if c is not None]

    def filled_fraction(column: int) -> float:
        return sum(1 for row in data if row[column].strip()) / len(data) if data else 0

    if not data or max(filled_fraction(c) for c in used) < MIN_FILLED_FRACTION:
        return "the columns the model chose for the requirement text are mostly empty"
    raw_groups = raw.get("group_columns")
    groups: list[int] = []
    for column in raw_groups if isinstance(raw_groups, list) else []:
        if _int_or_none(column, width) is None or column in used or column in (id_column, section_column) or column in groups:
            continue
        values = {row[column].strip() for row in data if row[column].strip()}
        # Spanned cells read as blank in a merged section column, so a section column is judged on the values it does state. The outermost
        # section may hold one value for every row (the product the whole sheet is about): a level the file states, kept (owner, 2026-11-29).
        fewest = 1 if not groups else 2
        if fewest <= len(values) <= max(2, int(len(data) * MAX_GROUP_DISTINCT_FRACTION)):
            groups.append(column)
    summary = raw.get("summary")
    return SheetPlan(
        header_rows=header_rows,
        id_column=id_column,
        title_column=title_column,
        text_columns=tuple(c for c in text_columns if c != title_column),
        group_columns=tuple(groups[:MAX_GROUP_COLUMNS]),
        summary=" ".join(summary.split())[:300] if isinstance(summary, str) else "",
        section_column=None if groups else section_column,
        section_rows=marks if (marks := raw.get("section_rows")) in SECTION_ROW_MARKS else "none",
    )


def _header_labels(grid: list[list[str]], header_rows: int, width: int) -> list[str]:
    labels = []
    for column in range(width):
        parts = [grid[r][column].strip() for r in range(header_rows) if grid[r][column].strip()]
        labels.append(" ".join(dict.fromkeys(parts)))
    return labels


_CODE_LIST_ITEM = re.compile(r"^[A-Za-z][\w-]*\d[\w.-]*$")


def _field(label: str, value: str) -> str:
    """A further column under its heading: a list of codes ("SYS_3, MRD_11", a trace) one per line, the way documents set a trace apart;
    any other value on the heading's line ("Priority: High")."""
    items = [item.strip() for item in value.replace(";", ",").split(",")]
    if len(items) > 1 and all(_CODE_LIST_ITEM.match(item) for item in items):
        return f"{label}:\n" + "\n".join(items)
    return f"{label}: {value}"


def rows_from_sheet_plan(table: Table, plan: SheetPlan) -> SheetMapping:
    """Every data row of the sheet as a hierarchy row, the sheet's own tree exactly (owner, 2026-11-29: **the file's own work-item tree is
    the output hierarchy**): its section columns are its levels, outermost first, each distinct section value one item; no level the
    sheet does not state (no item named after the sheet). A section that holds requirements is a Feature; one made only of sub-sections
    is an Epic, unless it sits under a Feature (which holds only Features). Each data row is a Requirement: its code, from the ID column,
    is its Customer ID, and a coded sub-item ("men_3.a" after "men_3") is a sub-Requirement of its requirement. Its description is its
    text word for word, then each further text column set apart by a blank line under its heading ("Satisfies:", a list of codes one per
    line). A row with content always produces an item (its cells are used whole when the chosen columns are empty in it); only a row with
    no content at all produces nothing, and those are counted."""
    grid = _grid(table)
    width = len(grid[0]) if grid else 0
    labels = _header_labels(grid, plan.header_rows, width)
    rows: list[HierarchyRow] = []
    ref = table.source_ref

    def add(
        label: str, node_type: str, parent: int | None, id_text: str, *, authored: bool = False, shall: bool = False,
        code: str | None = None, verbatim: bool = False, title_only: bool = False, title: str | None = None, at: SourceRef | None = None,
    ) -> int:  # fmt: skip
        rows.append(
            HierarchyRow(
                label=label,
                has_shall=shall,
                source_ref=at or ref,
                node_type=node_type,
                parent_index=parent,
                id_text=id_text,
                id_disambiguator_needed=True,
                needs_synthesis=False,
                id_text_is_authored=authored,
                stated_customer_id=code,
                verbatim_statement=verbatim,
                label_is_title=title_only,
                stated_title=title,
            )
        )
        return len(rows) - 1

    group_index: dict[tuple[str, ...], int] = {}
    holds_requirements: set[int] = set()
    requirement_by_code: dict[str, int] = {}
    last_group_values: list[str] = [""] * len(plan.group_columns)
    seen_ids: set[str] = set()
    headings: list[tuple[str | None, str]] = []
    blank_rows = 0
    items = 0
    text_columns = ([plan.title_column] if plan.title_column is not None else []) + [c for c in plan.text_columns if c != plan.title_column]

    def described(row: list[str], columns: list[int], *, statement_first: bool = True) -> str:
        """The requirement's text as written (the first chosen column), then each further column set apart under its heading. A row read
        from all its cells (`statement_first` False) names every cell by its heading."""
        text = ""
        for column in columns:
            value = row[column].strip()
            if not value:
                continue
            part = value if (statement_first and not text) or not labels[column] else _field(labels[column], value)
            # A trace (a list of codes) is set apart by a blank line, as in documents (owner rule); any other field follows on the next line.
            separator = "\n\n" if "\n" in part and part.startswith(f"{labels[column]}:\n") else "\n"
            text = f"{text}{separator}{part}" if text else part
        return text

    for number in range(plan.header_rows, len(grid)):
        row = grid[number]
        if not any(cell.strip() for cell in row):
            blank_rows += 1
            continue
        # A section cell left empty by a merge belongs to the section above; a section cell that is really blank ends the nesting there.
        parent: int | None = None
        path: list[str] = []
        label = section_row_label(plan, row)
        if label is not None:
            nest_heading(headings, label)
            if not plan.group_columns:
                for depth in range(1, len(headings) + 1):
                    key = tuple(text for _, text in headings[:depth])
                    if key not in group_index:
                        group_index[key] = add(key[-1], "Feature", parent, f"{table.id}_g{len(group_index)}", title_only=True)
                    parent = group_index[key]
            continue
        if headings and not plan.group_columns:
            parent = group_index[tuple(text for _, text in headings)]
        if plan.group_columns:
            for level, column in enumerate(plan.group_columns):
                spanned = table.cells[number][column] is None
                value = row[column].strip() or (last_group_values[level] if spanned else "")
                if not value:
                    break
                if value != last_group_values[level]:
                    last_group_values[level:] = [value] + [""] * (len(last_group_values) - level - 1)
                path.append(value)
                key = tuple(path)
                if key not in group_index:
                    group_index[key] = add(value, "Feature", parent, f"{table.id}_g{len(group_index)}", title_only=True)
                parent = group_index[key]
        elif not headings and plan.section_column is not None and plan.section_column < len(row):
            sec_match = _DOTTED_SECTION.match(row[plan.section_column].strip())
            if sec_match:
                for prefix in _prefix_chain(sec_match.group(1)):
                    key = (prefix,)
                    if key not in group_index:
                        group_index[key] = add(f"Section {prefix}", "Feature", parent, f"{table.id}_s{prefix}", title_only=True)
                    parent = group_index[key]
        # The title is the item's name, not part of its text, when the text column says more than the name does. A "title" longer than
        # the text is the requirement itself, and stays in the description so nothing is lost.
        name = row[plan.title_column].strip() if plan.title_column is not None else ""
        body = next((c for c in plan.text_columns if c != plan.title_column), None)
        named = bool(name) and body is not None and len(row[body].strip()) > len(name)
        description = described(row, [c for c in text_columns if not (named and c == plan.title_column)])
        if not description:
            # Content only outside the chosen columns: still an item, never a dropped row.
            description = described(row, [c for c in range(width) if c != plan.id_column], statement_first=False)
        id_value = row[plan.id_column].strip() if plan.id_column is not None else ""
        authored = bool(id_value) and id_value not in seen_ids
        if authored:
            seen_ids.add(id_value)
        # A coded sub-item ("men_3.a") belongs under the requirement its code extends, when that requirement came before it.
        owner = requirement_by_code.get(id_value.rsplit(".", 1)[0]) if authored and "." in id_value else None
        if owner is None and parent is not None:
            holds_requirements.add(parent)
        index = add(
            description or id_value,
            "Requirement",
            owner if owner is not None else parent,
            id_value if authored else f"{table.id}_r{number}",
            authored=authored,
            shall=bool(_SHALL.search(description)),
            code=id_value if authored else None,
            verbatim=True,
            title=name if named else None,
            at=ref.model_copy(update={"sheet": table.caption or table.id, "row": number + 1}),
        )
        if authored:
            requirement_by_code[id_value] = index
        items += 1
    # The ladder over the sheet's own sections, parents before children (the order they were added): an area that holds requirements is
    # a Feature, one made only of sub-areas an Epic, and anything under a Feature a Feature.
    for index in group_index.values():
        parent_index = rows[index].parent_index
        under_feature = parent_index is not None and rows[parent_index].node_type == "Feature"
        node_type = "Feature" if index in holds_requirements or under_feature else "Epic"
        rows[index] = rows[index]._replace(node_type=node_type)
    return SheetMapping(rows=rows, plan=plan, reason=None, blank_rows=blank_rows, item_rows=items)


def describe_plan(table: Table, plan: SheetPlan) -> dict:
    """The plan in the sheet's own words (column headings, falling back to the column number), for the reviewer to check."""
    grid = _grid(table)
    width = len(grid[0]) if grid else 0
    labels = _header_labels(grid, plan.header_rows, width)

    def name(column: int | None) -> str | None:
        return None if column is None else (labels[column] or f"column {column}")

    return {
        "id": name(plan.id_column),
        "title": name(plan.title_column),
        "text": [name(c) for c in plan.text_columns],
        "sections": [name(c) for c in plan.group_columns] if plan.group_columns else ([name(plan.section_column)] if plan.section_column is not None else []),
        "summary": plan.summary,
        "unused": unused_columns(table, plan),
    }


def study_sheet(
    table: Table,
    client: SheetStudyClient,
    user_id: str | None = None,
    on_error: Callable[[Exception], None] | None = None,
) -> SheetMapping:
    """Asks the model how to read one sheet and maps every row by its answer. Never raises for a model that fails or answers badly (the
    sheet is then reported as not mapped); a cancelled run (JobCancelled, which a used-up token budget also raises) always propagates."""
    grid = _grid(table)
    if len(grid) < 2 or not grid[0]:
        return SheetMapping(rows=None, plan=None, reason="the sheet has no data rows")
    sample = sheet_sample(table)

    def ask(problem: str | None) -> SheetPlan | str:
        extra = {} if problem is None else {"problem": problem}
        raw = client.study_spreadsheet(sample, user_id=user_id, **extra)
        if not isinstance(raw, dict):
            return "the model's answer about this sheet could not be read"
        return validate_sheet_plan(raw, grid)

    try:
        plan = ask(None)
    except JobCancelled:
        raise
    except Exception as error:  # noqa: BLE001 -- a failed study leaves the sheet on the model-driven path, reported
        logger.warning("Spreadsheet study failed for %s: %s", table.id, error, exc_info=True)
        if on_error is not None:
            on_error(error)
        return SheetMapping(rows=None, plan=None, reason="the model could not be asked about this sheet")
    problem = plan if isinstance(plan, str) else _wordless_text(plan, grid)
    if problem is not None:
        # The model is told what its answer gave and asked once more: it still makes the choice.
        try:
            second = ask(problem)
        except JobCancelled:
            raise
        except Exception as error:  # noqa: BLE001 -- the first answer stands, and is reported
            logger.warning("Second spreadsheet study failed for %s: %s", table.id, error, exc_info=True)
            second = None
        if isinstance(second, SheetPlan):
            plan = second
    if isinstance(plan, str):
        return SheetMapping(rows=None, plan=None, reason=plan)
    return replace(rows_from_sheet_plan(table, plan), unclear=_wordless_text(plan, grid))


def unclear_warning(table: Table, mapping: SheetMapping) -> IntegrityWarning | None:
    """The job's warning for a sheet whose text column could not be made out, or None."""
    if mapping.unclear is None:
        return None
    name = table.caption or table.id
    return IntegrityWarning.make(
        WarningKind.SPREADSHEET_TEXT_UNCLEAR,
        raw=f'Sheet "{name}": the column holding the requirement text could not be made out ({mapping.unclear}). Check the items before writing.',
        detail={"sheet": name, "reason": mapping.unclear},
    )
