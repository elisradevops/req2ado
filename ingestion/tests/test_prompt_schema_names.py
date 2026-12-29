"""Every key and allowed value of an enforced answer must be named in its prompt. A value the prompt never names can still be forced by
the decoder: study_spreadsheet declined every sheet that way (2026-12-29)."""

from __future__ import annotations

import pytest

from app.prompts import load_prompt
from app.structure import engine
from app.survey import _response_schemas as schemas


def _names(node: object) -> set[str]:
    if isinstance(node, list):
        return set().union(*map(_names, node)) if node else set()
    if not isinstance(node, dict):
        return set()
    found = set(node.get("properties", {})) | {v for v in node.get("enum", []) if isinstance(v, str)}
    return found.union(*map(_names, node.values()))


@pytest.mark.parametrize(
    ("prompt", "schema"),
    [
        ("study_spreadsheet", schemas.sheet_study_schema()["schema"]),
        ("study_file_rules_table", schemas.file_rules_table_schema()["schema"]),
        ("read_structure", engine.SCHEMA),
    ],
)
def test_the_prompt_names_every_key_and_value_of_its_answer(prompt: str, schema: dict) -> None:
    text = load_prompt(prompt)
    assert sorted(name for name in _names(schema) if name not in text) == []
