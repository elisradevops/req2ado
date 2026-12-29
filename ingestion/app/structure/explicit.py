"""Explicit structure: a table that states its items' types and nesting in columns (a tracker export: "Work Item Type", "Title 1..N", or an
ID/Parent pair) is read by code, not by a model.

    explicit_preset(doc, units)   for every table the existing column detector recognises (app.study.file_rules.study_table: known
                                  headings only, a type column whose values are mostly Epic/Feature/Requirement), the reading of its rows
                                  in the model's own answer shape, with exact offsets; None when no table states its structure

The preset goes through the same assembly as a model's answer (engine.read_structure -> assemble), so the canonical contract, the reading
session, the adapter and the Azure DevOps projection are the same ones every document uses: no second builder. What the file states is kept
exactly: each row's type (an Epic under an Epic, a Requirement under a Requirement), its title, its description (the description columns as
Markdown, as the legacy rule built it), its Customer ID, its tags and Requirement Type. A source ID column links parents only; it is never a
Customer ID and never a destination identity. Rows the rule does not import (other types, rows under them, cycles, no title) are left out of
the structure and named in a warning, never retyped; a nesting the Epic > Feature > Requirement ladder does not allow is kept as stated and
named (source_structure_violation). No model is asked for any of this.

The detector is the conservative one the legacy path used: a sheet that merely has a "Type" column of other values, or no recognised title
or nesting columns, is not explicit and is read by the model like any other document."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

from app.canonical.markup import html_to_plain
from app.canonical.model import CanonicalDoc, DocumentFormat, Table, plain_text_rows
from app.leveling.sheet_study import (
    _DOTTED_SECTION,
    SheetPlan,
    SheetStudyClient,
    _header_labels,
    _prefix_chain,
    describe_plan,
    infer_sheet_plan,
    mapped_message,
    nest_heading,
    section_row_label,
    study_sheet,
    unclear_warning,
)
from app.structure.engine import Unit, row_text
from app.study.file_rules import TableRule, study_table
from app.workitem.model import IntegrityWarning, WarningKind

logger = logging.getLogger(__name__)


@dataclass
class Preset:
    answer: dict  # sections, requirements, attachments, left_out: the model's answer shape, with exact offsets
    units: set[int]  # every unit of the tables read here
    explicit: dict[str, dict] = field(default_factory=dict)  # per key: what the file states (type, title, description, ...)
    notices: list[dict] = field(default_factory=list)  # the rule's warnings, as IntegrityWarning dumps
    tables: list[str] = field(default_factory=list)


def _key(table_index: int, position: int) -> str:
    return f"x{table_index}.{position}"


def _description(rule: TableRule, row: list[str], title: str) -> str:
    from app.leveling.rule_builder import _description as rule_description

    return rule_description(rule, row, title)


def _tags(rule: TableRule, row: list[str]) -> list[str]:
    from app.leveling.rule_builder import _tags as rule_tags

    return rule_tags(row[rule.tags_col]) if rule.tags_col is not None else []


def _title_col(rule: TableRule, row: list[str]) -> int | None:
    if rule.nesting == "levels":
        return next((col for col in rule.level_cols if row[col].strip()), None)
    return rule.title_col


def _apply_sheet_plan(
    preset: Preset,
    table_index: int,
    table: Table,
    plan: SheetPlan,
    by_source: dict[str, Unit],
) -> None:
    """Converts a validated SheetPlan (from sheet_study) into exact SSE Preset entries.
    Every data row becomes a Requirement with exact row_text spans; repeated group columns
    or dotted section prefixes (e.g. 4.1, 4.1.3) become synthetic Epic/Feature containers."""
    preset.tables.append(table.id)
    grid = plain_text_rows(table)
    width = max((len(r) for r in grid), default=0)
    padded = [r + [""] * (width - len(r)) for r in grid]
    labels = _header_labels(padded, plan.header_rows, width)
    unit_of = {r: by_source.get(f"table:{table.id}:row:{r}") for r in range(len(grid))}
    preset.units |= {u.id for u in unit_of.values() if u is not None}

    caption = by_source.get(f"table:{table.id}:caption")
    if caption is not None:
        preset.units.add(caption.id)
        preset.answer["left_out"].append({"from_unit": caption.id, "to_unit": caption.id})

    for r in range(min(plan.header_rows, len(grid))):
        u = unit_of.get(r)
        if u is not None:
            preset.answer["left_out"].append({"from_unit": u.id, "to_unit": u.id})

    # Track synthetic containers in insertion order (parents always precede children).
    containers: dict[tuple[str, ...], dict] = {}
    holds_requirements: set[tuple[str, ...]] = set()
    last_group_values: list[str] = [""] * len(plan.group_columns)
    seen_codes: set[str] = set()
    item_count = 0
    headings: list[tuple[str | None, str]] = []

    def ensure_container(ckey: tuple[str, ...], label: str, parent_ckey: tuple[str, ...] | None, anchor_unit_id: int) -> dict:
        if ckey not in containers:
            key = f"xs{table_index}.{len(containers)}"
            containers[ckey] = {
                "key": key,
                "label": label,
                "parent_ckey": parent_ckey,
                "parent_key": containers[parent_ckey]["key"] if parent_ckey is not None else None,
                "anchor_unit": anchor_unit_id,
                "type": "Feature",
            }
        return containers[ckey]

    for row_idx in range(plan.header_rows, len(padded)):
        row = padded[row_idx]
        unit = unit_of.get(row_idx)
        if unit is None:
            continue
        if not any(cell.strip() for cell in row):
            preset.answer["left_out"].append({"from_unit": unit.id, "to_unit": unit.id})
            continue

        parent_ckey: tuple[str, ...] | None = None
        heading = section_row_label(plan, row)
        if heading is not None:
            nest_heading(headings, heading)
            preset.answer["left_out"].append({"from_unit": unit.id, "to_unit": unit.id})
            if not plan.group_columns:
                for depth in range(1, len(headings) + 1):
                    ckey = tuple(text for _, text in headings[:depth])
                    ensure_container(ckey, ckey[-1], parent_ckey, unit.id)
                    parent_ckey = ckey
            continue

        if plan.group_columns:
            path: list[str] = []
            for level, col in enumerate(plan.group_columns):
                spanned = col < len(table.cells[row_idx]) and table.cells[row_idx][col] is None
                value = row[col].strip() or (last_group_values[level] if spanned else "")
                if not value:
                    break
                if value != last_group_values[level]:
                    last_group_values[level:] = [value] + [""] * (len(last_group_values) - level - 1)
                path.append(value)
                ckey = tuple(path)
                ensure_container(ckey, value, parent_ckey, unit.id)
                parent_ckey = ckey
        elif headings:
            parent_ckey = tuple(text for _, text in headings)
        elif plan.section_column is not None and plan.section_column < len(row):
            sec_match = _DOTTED_SECTION.match(row[plan.section_column].strip())
            if sec_match:
                for prefix in _prefix_chain(sec_match.group(1)):
                    ckey = (prefix,)
                    ensure_container(ckey, f"Section {prefix}", parent_ckey, unit.id)
                    parent_ckey = ckey

        _, spans = row_text(table.cells[row_idx])
        statement_col = next(
            (c for c in plan.text_columns if c < len(spans) and spans[c] and row[c].strip()),
            None,
        )
        if statement_col is None and plan.title_column is not None and plan.title_column < len(spans) and spans[plan.title_column] and row[plan.title_column].strip():
            statement_col = plan.title_column
        if statement_col is None:
            statement_col = next(
                (c for c in range(width) if c != plan.id_column and c < len(spans) and spans[c] and row[c].strip()),
                None,
            )
        statement_span = spans[statement_col] if statement_col is not None else None
        if statement_span is None or statement_span[1] <= statement_span[0]:
            preset.answer["left_out"].append({"from_unit": unit.id, "to_unit": unit.id})
            continue

        title_col = (
            plan.title_column
            if plan.title_column is not None and plan.title_column < len(row) and row[plan.title_column].strip()
            else statement_col
        )
        title_text = html_to_plain(row[title_col]).strip()
        extra_parts: list[str] = []
        for col in plan.text_columns:
            if col == statement_col or col >= len(row):
                continue
            val = html_to_plain(row[col]).strip()
            if val:
                extra_parts.append(f"{labels[col]}: {val}" if labels[col] else val)
        statement_text = html_to_plain(row[statement_col]).strip()
        description_text = "\n".join([statement_text, *extra_parts]) if extra_parts else statement_text

        customer_id = ""
        code_span = None
        if plan.id_column is not None and plan.id_column < len(row):
            raw_id = html_to_plain(row[plan.id_column]).strip()
            if raw_id and raw_id not in seen_codes:
                seen_codes.add(raw_id)
                customer_id = raw_id
                code_span = spans[plan.id_column] if plan.id_column < len(spans) else None
        code_at = None
        if code_span is not None and unit.text[code_span[0] : code_span[1]] == customer_id:
            before = code_span[1] <= statement_span[0] and not unit.text[code_span[1] : statement_span[0]].replace("|", "").strip()
            after = code_span[0] >= statement_span[1]
            code_at = code_span[0] if before or after else None

        req_key = _key(table_index, row_idx)
        parent_key = containers[parent_ckey]["key"] if parent_ckey is not None else None
        if parent_ckey is not None:
            holds_requirements.add(parent_ckey)
        preset.answer["requirements"].append(
            {
                "key": req_key,
                "unit": unit.id,
                "end_unit": unit.id,
                "start_at": statement_span[0],
                "end_at": statement_span[1],
                "code": customer_id or None,
                "code_at": code_at,
                "parent": parent_key,
            }
        )
        req_meta: dict = {
            "origin": "explicit",
            "type": "Requirement",
            "title": title_text or statement_text,
            "description": description_text,
            "tags": [],
        }
        if title_col < len(spans) and spans[title_col] is not None:
            req_meta["title_span"] = (unit.id, *spans[title_col])
        preset.explicit[req_key] = req_meta
        item_count += 1

    # Assign container types using the same ladder rule as rows_from_sheet_plan:
    # parents precede children in insertion order.
    for ckey, info in containers.items():
        parent_ckey = info["parent_ckey"]
        under_feature = parent_ckey is not None and containers[parent_ckey]["type"] == "Feature"
        info["type"] = "Feature" if ckey in holds_requirements or under_feature else "Epic"
        preset.answer["sections"].append(
            {
                "key": info["key"],
                "title_unit": info["anchor_unit"],
                "title": None,
                "parent": info["parent_key"],
                "synthetic": True,
            }
        )
        preset.explicit[info["key"]] = {
            "origin": "explicit",
            "type": info["type"],
            "title": info["label"],
            "description": "",
            "tags": [],
            "synthesized": True,
        }

    preset.notices.append(
        IntegrityWarning.make(
            WarningKind.SPREADSHEET_MAPPED,
            raw=mapped_message(table, plan, item_count),
            detail=describe_plan(table, plan),
        ).model_dump(mode="json")
    )


def explicit_preset(
    doc: CanonicalDoc,
    units: list[Unit],
    *,
    sheet_client: SheetStudyClient | None = None,
    user_id: str | None = None,
) -> Preset | None:
    from app.leveling.rule_builder import _warnings
    from app.structure.adapter import _local_id

    by_source = {u.source: u for u in units}
    preset = Preset(answer={"sections": [], "requirements": [], "attachments": [], "left_out": []}, units=set())
    is_spreadsheet = not doc.blocks and doc.document.format in (DocumentFormat.XLSX, DocumentFormat.CSV)
    for table_index, table in enumerate(doc.tables):
        rule = study_table(table)
        if rule is None:
            if is_spreadsheet and sheet_client is not None:
                mapping = study_sheet(table, sheet_client, user_id)
                if mapping.rows is not None and mapping.plan is not None:
                    _apply_sheet_plan(preset, table_index, table, mapping.plan, by_source)
                    if (unclear := unclear_warning(table, mapping)) is not None:
                        preset.notices.append(unclear.model_dump(mode="json"))
                else:
                    rescued = infer_sheet_plan(table)
                    if rescued is not None:
                        logger.info("explicit_preset: rescued %s deterministically after study_sheet declined (%s)", table.id, mapping.reason)
                        _apply_sheet_plan(preset, table_index, table, rescued, by_source)
                        name = table.caption or table.id
                        preset.notices.append(
                            IntegrityWarning.make(
                                WarningKind.SPREADSHEET_READ_BY_CODE,
                                raw=f'Sheet "{name}": the model did not say how to read it ({mapping.reason}), so the columns were chosen by fixed rules. Check the items before writing.',
                                detail={"sheet": name, "reason": mapping.reason},
                            ).model_dump(mode="json")
                        )
                    else:
                        logger.info("explicit_preset: study_sheet declined %s: %s", table.id, mapping.reason)
            continue
        preset.tables.append(table.id)
        grid = plain_text_rows(table)
        width = max((len(r) for r in grid), default=0)
        padded = [r + [""] * (width - len(r)) for r in grid]
        unit_of = {r: by_source.get(f"table:{table.id}:row:{r}") for r in range(len(grid))}
        preset.units |= {u.id for u in unit_of.values() if u is not None}
        # The sheet's name (a workbook of several sheets): the export's own items are the structure, so its name is left out here too.
        caption = by_source.get(f"table:{table.id}:caption")
        if caption is not None:
            preset.units.add(caption.id)
            preset.answer["left_out"].append({"from_unit": caption.id, "to_unit": caption.id})
        section_types = {"Epic", "Feature"}
        kept = {position for position, plan in enumerate(rule.rows) if plan.skipped is None and plan.type is not None}
        imported_rows = {rule.rows[position].row for position in kept}
        # The heading row and the rows not imported are not structure: left out here, named by the rule's warnings below.
        for r, unit in unit_of.items():
            if unit is not None and r not in imported_rows:
                preset.answer["left_out"].append({"from_unit": unit.id, "to_unit": unit.id})
        for position in sorted(kept):
            plan = rule.rows[position]
            unit = unit_of.get(plan.row)
            if unit is None:
                continue
            key = _key(table_index, position)
            parent = _key(table_index, plan.parent) if plan.parent is not None and plan.parent in kept else None
            _, spans = row_text(table.cells[plan.row])
            row = padded[plan.row]
            title_col = _title_col(rule, row)
            title_span = spans[title_col] if title_col is not None and title_col < len(spans) else None
            meta: dict = {
                "origin": "explicit",
                "type": plan.type,
                "title": plan.title,
                "description": _description(rule, row, plan.title),
                "tags": _tags(rule, row),
            }
            if title_span is not None:
                meta["title_span"] = (unit.id, *title_span)
            if plan.type in section_types:
                section = {"key": key, "title_unit": unit.id, "title": None, "parent": parent}
                if title_span is not None:
                    # The title is its cell; the row's other cells stay as the section's context, accounted for like any other text.
                    section["title_start"], section["title_end"] = title_span
                preset.answer["sections"].append(section)
            else:
                if rule.requirement_type_col is not None and row[rule.requirement_type_col].strip():
                    meta["requirement_type"] = row[rule.requirement_type_col].strip()
                # The statement is the item's own text: its first description cell, or its title when it has none.
                statement_col = next((c for c in rule.description_cols if c < len(spans) and spans[c] and row[c].strip()), None)
                statement_span = spans[statement_col] if statement_col is not None else title_span
                if statement_span is None or statement_span[1] <= statement_span[0]:
                    continue
                customer_id = row[rule.customer_id_col].strip() if rule.customer_id_col is not None else ""
                customer_id = html_to_plain(customer_id).strip() if customer_id else ""
                code_span = spans[rule.customer_id_col] if customer_id and rule.customer_id_col is not None else None
                # The identifier is claimed as such only when it is printed right before the statement (the cells between would otherwise
                # be read as part of it) or after it; elsewhere the Customer ID is still kept, as the field, without a span.
                code_at = None
                if code_span is not None and unit.text[code_span[0] : code_span[1]] == customer_id:
                    before = code_span[1] <= statement_span[0] and not unit.text[code_span[1] : statement_span[0]].replace("|", "").strip()
                    after = code_span[0] >= statement_span[1]
                    code_at = code_span[0] if before or after else None
                preset.answer["requirements"].append(
                    {
                        "key": key, "unit": unit.id, "end_unit": unit.id, "start_at": statement_span[0], "end_at": statement_span[1],
                        "code": customer_id or None, "code_at": code_at, "parent": parent,
                    }
                )  # fmt: skip
            preset.explicit[key] = meta
        id_of = {position: _local_id(_key(table_index, position)) for position in kept}
        preset.notices += [w.model_dump(mode="json") for w in _warnings(table, rule, id_of)]
    return preset if preset.tables else None
