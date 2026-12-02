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

from dataclasses import dataclass, field

from app.canonical.markup import html_to_plain
from app.canonical.model import CanonicalDoc, plain_text_rows
from app.structure.engine import Unit, row_text
from app.study.file_rules import TableRule, study_table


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


def explicit_preset(doc: CanonicalDoc, units: list[Unit]) -> Preset | None:
    from app.leveling.rule_builder import _warnings
    from app.structure.adapter import _local_id

    by_source = {u.source: u for u in units}
    preset = Preset(answer={"sections": [], "requirements": [], "attachments": [], "left_out": []}, units=set())
    for table_index, table in enumerate(doc.tables):
        rule = study_table(table)
        if rule is None:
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
