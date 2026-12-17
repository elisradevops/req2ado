"""A rubric category as a fixed set of checks (owner request 2026-12-15).

Each category of a rubric holds 1-MAX_CHECKS checks, made once when the knowledge base is built (or written by hand for the built-in rubric,
or by a KB admin), so every run asks the same questions. Every check is a yes/no question the AI model answers about one item, read with
its parents and children, with the words it rests on ("yes" is the pass). Grading is purely the model's job (owner rule, 2026-12-16): no
reviewer, no waiting on Azure DevOps, no grading by code rules. A rubric built before that rule (with "code" or "reviewer" checks) is read
as model questions: a code check asks its catalog question, a reviewer check its own words.

When the knowledge base states conditions for a category (app.kb.conditions), each check tests exactly ONE of them (`condition_id`), and
every condition is tested: one no valid check covers is judged by a check whose question is the condition itself (checks_for_conditions;
owner decision 2026-12-15, step 2 of the KB-conditions plan). A category with more than MAX_CHECKS conditions keeps the first MAX_CHECKS;
the rest are named (unchecked_conditions) for the KB page.

A category without checks and conditions (a build whose drafting call failed, a category a user added by name and pass condition only) is
judged by ONE check: its own pass condition (effective_checks). Nothing is invented for it."""

from __future__ import annotations

import math
from collections.abc import Collection, Sequence
from typing import Literal, Protocol

from pydantic import BaseModel, model_validator

from app.kb.condition_model import Condition
from app.leveling.checks.catalog import CATALOG

CheckKind = Literal["judgment"]
# The kinds a rubric built before the model-only rule may hold: read as model questions (_as_model_question).
_EARLIER_KINDS = ("code", "reviewer")

MAX_CHECKS = 10
MAX_QUESTION_CHARS = 240
MAX_WEIGHT = 1000.0


class CheckSpec(BaseModel):
    kind: CheckKind = "judgment"
    # The yes/no question the model answers ("yes" is the pass).
    question: str
    # The id of the KB condition it tests (app.kb.condition_model.Condition.id); None for a category judged without conditions.
    condition_id: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _as_model_question(cls, data: object) -> object:
        """A stored check of an earlier kind is the same question asked of the model: a code check its catalog question (when its own
        question is empty), a reviewer check its own words."""
        if not isinstance(data, dict) or data.get("kind") not in _EARLIER_KINDS:
            return data
        out = {k: v for k, v in data.items() if k not in ("code_id", "codeId")}
        code_id = _clean(data.get("code_id") or data.get("codeId"))
        if data.get("kind") == "code" and code_id in CATALOG:
            out["question"] = CATALOG[code_id].question
        out["kind"] = "judgment"
        return out


def _clean(text: object) -> str:
    return " ".join(str(text or "").split())


def normalise_checks(raw: object, condition_ids: Collection[str] | None = None) -> list[CheckSpec]:
    """A category's checks, all model questions, from an untrusted list (a model answer, a user's edit): unknown kinds, unknown catalog ids,
    empty or over-long questions and duplicates are dropped; at most MAX_CHECKS kept, in the given order. An earlier kind is read as a model
    question: a "code" check asks its catalog question, a "reviewer" check its own words.

    With `condition_ids` (the category's KB conditions), a check must name the condition it tests (`covers`) among them, and a condition
    is tested by one check only (the first kept); without, conditions are ignored."""
    checks: list[CheckSpec] = []
    seen: set[tuple[str, str]] = set()
    covered: set[str] = set()
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, CheckSpec):
            item = item.model_dump()
        if not isinstance(item, dict):
            continue
        condition_id: str | None = None
        if condition_ids is not None:
            condition_id = _clean(item.get("covers") or item.get("condition_id") or item.get("conditionId"))
            if condition_id not in condition_ids or condition_id in covered:
                continue
        kind = item.get("kind")
        if kind == "code":
            code_id = _clean(item.get("code_id") or item.get("codeId"))
            if code_id not in CATALOG:
                continue
            question = CATALOG[code_id].question
        elif kind in ("judgment", "reviewer"):
            question = _clean(item.get("question"))
            if not question or len(question) > MAX_QUESTION_CHARS:
                continue
        else:
            continue
        spec = CheckSpec(question=question, condition_id=condition_id)
        key = (question.casefold(), condition_id or "")
        if key in seen:
            continue
        seen.add(key)
        if condition_id:
            covered.add(condition_id)
        checks.append(spec)
        if len(checks) == MAX_CHECKS:
            break
    return checks


def checks_for_conditions(checks: Sequence[CheckSpec], conditions: Sequence[Condition]) -> list[CheckSpec]:
    """One check per condition, in the conditions' order: the given check that tests it, else a judgment check whose question is the
    condition's own text (nothing invented, nothing lost). The first MAX_CHECKS conditions only (unchecked_conditions names the rest)."""
    by_condition: dict[str, CheckSpec] = {}
    for check in checks:
        if check.condition_id and check.condition_id not in by_condition:
            by_condition[check.condition_id] = check
    return [
        by_condition.get(c.id) or CheckSpec(question=_clean(c.text), condition_id=c.id)
        for c in list(conditions)[:MAX_CHECKS]
    ]


class _WithConditions(Protocol):
    conditions: list[Condition]
    checks: list[CheckSpec]


def unchecked_conditions(category: _WithConditions) -> list[Condition]:
    """The conditions of a category no check tests: those past MAX_CHECKS (shown on the KB page as not checked)."""
    tested = {c.condition_id for c in category.checks if c.condition_id}
    return [c for c in category.conditions if c.id not in tested]


def effective_checks(
    checks: list[CheckSpec], pass_condition: str | None, name: str, conditions: Sequence[Condition] = ()
) -> list[CheckSpec]:
    """What a category is judged by: one check per KB condition when it has conditions (its drafted checks, the rest by the condition's own
    words); else its checks, or (none drafted) its own pass condition as one question. Checks a person wrote (an admin's pin, the
    built-in rubric) name no condition: they are kept as written."""
    if conditions and (not checks or any(c.condition_id for c in checks)):
        return checks_for_conditions(checks, conditions)
    if checks:
        return list(checks)
    return [CheckSpec(question=_clean(pass_condition) or _clean(name))]


def valid_weight(value: object) -> float | None:
    """A stated weight, or None: a finite number above 0 and at most MAX_WEIGHT (a percentage or a relative weight)."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    number = float(value)
    return number if math.isfinite(number) and 0 < number <= MAX_WEIGHT else None
