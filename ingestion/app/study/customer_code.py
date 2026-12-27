"""The study step for the customer's requirement code (owner decision 2026-12-17), by code, no model.

    propose_customer_code(doc)             the column and shape to read customer codes from, or None
    with_proposed_customer_code(...)       a rulebook with that proposal added, once, and never over what a user decided
    customer_code_details(doc, rule)       what the wizard shows: every candidate column with its coverage, shape, sample cells and the rows with no code
    check_customer_code(doc, rule)         why a user's edit cannot be applied to this file, or None

A column in which every code is the whole cell is the row's own identifier (a "Requirement ID" column); it is listed but never proposed, or every row
would be looked up under its own ID and report "not found". A column with codes inside other words ("Revised input; see X-ABC-123") is the
customer's reference, and is proposed when at least half its rows have one."""

from __future__ import annotations

from dataclasses import replace

from app.canonical.model import CanonicalDoc, Table, plain_text_rows
from app.leveling.customer_code_pattern import (
    CodeShape,
    ColumnStudy,
    Segment,
    fold_label,
    header_labels,
    study_code_columns,
)
from app.study.rulebook import CustomerCodeRule, FileRulebook, customer_code_to_json

PROPOSE_MIN_SHARE = 0.5
_MAX_COLUMNS = 6
_MAX_LISTED_ROWS = 20
_SEPARATOR_WORDS = {"-": "dash", "_": "underscore", ".": "dot", "/": "slash"}


def requirement_tables(doc: CanonicalDoc, rulebook: FileRulebook | None = None) -> list[Table]:
    """The tables a customer code is read from: those that hold the file's requirements (a table the study states the types of, or a list of
    requirement codes), not its revision history, glossary or other tables, whose columns the rule is never applied to. A file in which no
    table is recognised that way keeps all its tables, as before."""
    from app.leveling.requirement_rows import holds_requirements
    from app.study.file_rules import study_tables

    stated = study_tables(doc, rulebook)
    picked = [t for t in doc.tables if t.id in stated or holds_requirements(t)]
    return picked or list(doc.tables)


def _studies(doc: CanonicalDoc, rulebook: FileRulebook | None = None) -> list[ColumnStudy]:
    return study_code_columns(requirement_tables(doc, rulebook))


def _rule_of(study: ColumnStudy, enabled: bool = True) -> CustomerCodeRule:
    shape = study.shapes[0]
    return CustomerCodeRule(column=study.label, segments=shape.segments, example=shape.example, enabled=enabled)


def propose_customer_code(doc: CanonicalDoc, rulebook: FileRulebook | None = None) -> CustomerCodeRule | None:
    best = next((s for s in _studies(doc, rulebook) if not s.identity_like and s.share >= PROPOSE_MIN_SHARE), None)
    return _rule_of(best) if best is not None else None


def with_proposed_customer_code(doc: CanonicalDoc, rulebook: FileRulebook, source: str) -> FileRulebook:
    """`rulebook` with the proposal added when the study is the code's own (source "model"), the rulebook has no rule yet, and a column fits.
    A user's rulebook is never added to, and a rule the user switched off stays off."""
    if source == "user" or rulebook.customer_code is not None:
        return rulebook
    rule = propose_customer_code(doc, rulebook)
    return rulebook if rule is None else replace(rulebook, customer_code=rule)


def shape_words(segments: tuple[Segment, ...]) -> str:
    """A shape in plain words: "1 letter, dash, 3 letters, dash, 3 digits"."""
    parts: list[str] = []
    for segment in segments:
        if segment.kind == "separator":
            parts.append(_SEPARATOR_WORDS[segment.text])
            continue
        noun = "letter" if segment.kind == "letters" else "digit"
        count = f"{segment.min}" if segment.min == segment.max else f"{segment.min} to {segment.max}"
        parts.append(f"{count} {noun}{'' if segment.max == 1 else 's'}")
    return ", ".join(parts)


def _shape_json(shape: CodeShape) -> dict:
    return {
        "signature": shape.signature,
        "words": shape_words(shape.segments),
        "example": shape.example,
        "count": shape.count,
        # The parts the rule is made of, in the form a rule is stored in: the wizard sends them back to choose this shape.
        "segments": customer_code_to_json(CustomerCodeRule("x", shape.segments))["segments"],
    }


def _column_json(study: ColumnStudy) -> dict:
    listed = study.no_code[:_MAX_LISTED_ROWS]
    return {
        "label": study.label,
        "rows": study.rows,
        "with_code": study.with_code,
        "identity_like": study.identity_like,
        "shape": _shape_json(study.shapes[0]),
        "other_shapes": [_shape_json(s) for s in study.shapes[1:4]],
        "samples": [{"text": s.text, "start": s.start, "end": s.end} for s in study.samples],
        "no_code": [{"row": r.row, "text": r.text} for r in listed],
        "no_code_more": len(study.no_code) - len(listed),
    }


def customer_code_details(doc: CanonicalDoc, rule: CustomerCodeRule | None, rulebook: FileRulebook | None = None) -> dict:
    """The wizard's view: the candidate columns (best covered first, the proposed one included) and which one the rulebook selects. Display only."""
    studies = _studies(doc, rulebook)[:_MAX_COLUMNS]
    return {
        "columns": [_column_json(s) for s in studies],
        "selected": {"column": rule.column, "enabled": rule.enabled} if rule is not None else None,
    }


def check_customer_code(doc: CanonicalDoc, rule: CustomerCodeRule, rulebook: FileRulebook | None = None) -> str | None:
    """Why `rule` cannot be applied to `doc`: it names a column none of the file's requirement tables has. A switched-off rule applies to nothing, so nothing is checked."""
    if not rule.enabled:
        return None
    wanted = fold_label(rule.column)
    for table in requirement_tables(doc, rulebook):
        grid = plain_text_rows(table)
        labels = header_labels(grid)  # the same heading rule the study used to list the column
        width = max((len(row) for row in grid), default=0)
        for c in range(width):
            label = (labels[c] if labels is not None and c < len(labels) else "") or f"Column {c + 1}"
            if fold_label(label) == wanted:
                return None
    return f"the customer code is read from a column '{rule.column}' that no requirement table of this file has"
