"""The customer-code rule in the rulebook: stored as a shape (never a free-text pattern), strict on input, and invisible to old hashes."""

from __future__ import annotations

import pytest

from app.leveling.customer_code_pattern import Segment, codes_in
from app.study.rulebook import CustomerCodeRule, DocumentRules, FileRulebook, rulebook_from_json, rulebook_to_json

SEGMENTS = (
    Segment("letters", min=1, max=1, case="upper"),
    Segment("separator", text="-"),
    Segment("letters", min=3, max=3, case="upper"),
    Segment("separator", text="-"),
    Segment("digits", min=1, max=4),
)


def _rulebook(rule: CustomerCodeRule | None) -> FileRulebook:
    return FileRulebook(customer_code=rule)


def test_the_rule_survives_the_json_round_trip() -> None:
    rule = CustomerCodeRule(column="Status/owner", segments=SEGMENTS, example="X-ABC-123")
    back = rulebook_from_json(rulebook_to_json(_rulebook(rule)))
    assert back.customer_code == rule and back.document is None  # a rule alone makes no heading rules
    assert codes_in("Revised input; see X-ABC-123", back.customer_code.pattern) == ["X-ABC-123"]


def test_a_rulebook_with_only_this_rule_is_not_empty() -> None:
    assert not _rulebook(CustomerCodeRule(column="Status/owner", segments=SEGMENTS, example="X-ABC-123")).is_empty()


def test_a_rulebook_without_it_keeps_its_hash() -> None:
    plain = FileRulebook(document=DocumentRules(origin="model"))
    assert "customer_code" not in plain.canonical()
    with_rule = _rulebook(CustomerCodeRule(column="Status/owner", segments=SEGMENTS, example="X-ABC-123"))
    assert with_rule.hash != plain.hash
    off = _rulebook(CustomerCodeRule(column="Status/owner", segments=SEGMENTS, example="X-ABC-123", enabled=False))
    assert off.hash != with_rule.hash


def test_the_column_is_compared_without_case_or_extra_spaces() -> None:
    a = _rulebook(CustomerCodeRule(column="Status/owner", segments=SEGMENTS, example="X-ABC-123"))
    b = _rulebook(CustomerCodeRule(column="  STATUS/Owner ", segments=SEGMENTS, example="X-ABC-123"))
    assert a.hash == b.hash


@pytest.mark.parametrize(
    "bad",
    [
        {"column": "", "segments": [{"kind": "digits", "min": 1, "max": 2}]},
        {"column": "x" * 81, "segments": [{"kind": "digits", "min": 1, "max": 2}]},
        {"column": "Owner", "segments": []},
        {"column": "Owner", "segments": [{"kind": "digits", "min": 1, "max": 2}] * 13},
        {"column": "Owner", "segments": [{"kind": "digits", "min": 0, "max": 2}]},
        {"column": "Owner", "segments": [{"kind": "digits", "min": 3, "max": 2}]},
        {"column": "Owner", "segments": [{"kind": "digits", "min": 1, "max": 33}]},
        {"column": "Owner", "segments": [{"kind": "separator", "text": "*"}]},
        {"column": "Owner", "segments": [{"kind": "letters", "min": 1, "max": 2, "case": "weird"}]},
        {"column": "Owner", "segments": [{"kind": "regex", "text": "(a+)+"}]},
        {"column": "Owner", "pattern": "(a+)+$", "segments": [{"kind": "digits", "min": 1, "max": 2}]},
        {"column": "Owner", "segments": [{"kind": "digits", "min": 1, "max": 2}], "enabled": "yes"},
        "(a+)+$",
    ],
)
def test_a_bad_rule_is_refused_naming_the_problem(bad: object) -> None:
    raw = rulebook_to_json(_rulebook(None))
    raw["customer_code"] = bad
    with pytest.raises(ValueError, match="customer"):
        rulebook_from_json(raw)
