"""The rubric a user is graded against, as the user sees and controls it.

Categories come from the user's knowledge base (derived by the model when the profile is built) or from the built-in default rubric. On top of
either the user can PIN a category (fix its name and pass condition), add one of their own, or remove one. These overrides are the user's
decision, not a sample: they apply to every job, chat turn, rescore and explanation, they survive a rebuild of the profile, and they are part of
the rubric's version (which is part of the job result cache key). A pin matches a category by its name or by any document wording merged into it,
so it keeps holding when a rebuild names the same quality differently."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from pydantic import BaseModel, Field

from app.kb.profile import Category, KbProfile, _key
from app.leveling.checks.model import (
    MAX_CHECKS,
    CheckSpec,
    effective_checks,
    normalise_checks,
    valid_weight,
)

MAX_PINNED = 20
MAX_REMOVED = 30
MAX_NAME = 80
MAX_CONDITION = 600


class RubricPin(BaseModel):
    name: str
    pass_condition: str
    # The checks a KB admin set for it (None: keep the ones the rubric drafted) and its weight in the total (None: as derived).
    checks: list[CheckSpec] | None = None
    weight: float | None = None


class RubricOverrides(BaseModel):
    pinned: list[RubricPin] = Field(default_factory=list)
    removed: list[str] = Field(default_factory=list)

    @property
    def empty(self) -> bool:
        return not self.pinned and not self.removed


def rubric_version(base_version: str, overrides: RubricOverrides) -> str:
    parts = [
        base_version,
        sorted(
            (
                _key(p.name),
                p.name,
                p.pass_condition,
                [c.model_dump() for c in p.checks] if p.checks is not None else None,
                p.weight,
            )
            for p in overrides.pinned
        ),
        sorted(_key(n) for n in overrides.removed),
    ]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def _wordings(category: Category) -> set[str]:
    return {_key(category.name), *(_key(m) for m in category.merged_from)}


def apply_overrides(base: KbProfile, overrides: RubricOverrides | None) -> KbProfile:
    """The base rubric with the user's pins, additions and removals applied. Unchanged (same version) without overrides."""
    if overrides is None or overrides.empty:
        return base
    removed = {_key(n) for n in overrides.removed}
    pins = {_key(p.name): p for p in overrides.pinned}
    used: set[str] = set()
    categories: list[Category] = []
    for category in base.categories:
        wordings = _wordings(category)
        if wordings & removed:
            continue
        # A pin named exactly like the category wins; otherwise one named like a wording merged into it (it keeps holding when a rebuild
        # names the same quality differently). A pin fixes one category only.
        match = next(
            (k for k in [_key(category.name), *sorted(wordings)] if k in pins and k not in used),
            None,
        )
        if match is None:
            categories.append(category)
            continue
        used.add(match)
        pin = pins[match]
        update: dict[str, Any] = {"name": pin.name, "pass_condition": pin.pass_condition}
        if pin.checks is not None:
            update["checks"] = [c.model_copy() for c in pin.checks]
        elif _key(pin.pass_condition) != _key(category.pass_condition or ""):
            # Drafted from the condition the pin replaced: they no longer test it, so the pinned condition is the check.
            update["checks"] = []
        if pin.weight is not None:
            update["weight"] = pin.weight
        categories.append(category.model_copy(update=update))
    for pin in overrides.pinned:
        if _key(pin.name) not in used:
            categories.append(
                Category(
                    name=pin.name,
                    pass_condition=pin.pass_condition,
                    sources=["(pinned)"],
                    merged_from=[pin.name],
                    checks=[c.model_copy() for c in pin.checks or []],
                    weight=pin.weight,
                )
            )
    return base.model_copy(
        update={"categories": categories, "version": rubric_version(base.version, overrides)}
    )


def checks_view(checks: list[CheckSpec]) -> list[dict[str, Any]]:
    """A category's checks as the rubric views show them, each with the KB condition it tests (null without one)."""
    return [{"kind": c.kind, "question": c.question, "conditionId": c.condition_id} for c in checks]


def conditions_view(category: Category) -> list[dict[str, Any]]:
    """What the knowledge base states the category requires: each condition with the sentences and documents stating it, and whether a
    check tests it (`checked` False: past the MAX_CHECKS limit, not graded)."""
    tested = {c.id for c in category.conditions[:MAX_CHECKS]} if not category.checks else {
        c.condition_id for c in category.checks if c.condition_id
    }
    return [
        {
            "id": c.id,
            "text": c.text,
            "origin": c.origin,
            "quotes": [{"quote": q.shown(), "source": q.source} for q in c.quotes],
            "checked": c.id in tested,
        }
        for c in category.conditions
    ]


def rubric_view(
    effective: KbProfile, base: KbProfile, overrides: RubricOverrides | None
) -> dict[str, Any]:
    """What the user is shown: every category with its pass condition, whether it is pinned, where it comes from, and what was removed."""
    overrides = overrides or RubricOverrides()
    pinned = {_key(p.name) for p in overrides.pinned}
    pins = {_key(p.name): p for p in overrides.pinned}
    base_wordings = [(_wordings(c), c.name) for c in base.categories]
    removed_keys = {_key(n) for n in overrides.removed}
    categories = []
    base_by_wording: dict[str, Category] = {}
    for base_category in base.categories:
        for wording in _wordings(base_category):
            base_by_wording.setdefault(wording, base_category)
    for category in effective.categories:
        custom = category.sources == ["(pinned)"]
        base_category = (
            None
            if custom
            else next(
                (
                    base_by_wording[k]
                    for k in [_key(category.name), *sorted(_wordings(category))]
                    if k in base_by_wording
                ),
                None,
            )
        )
        derived = base_category.pass_condition if base_category else None
        pin = pins.get(_key(category.name))
        categories.append(
            {
                "name": category.name,
                "passCondition": category.pass_condition,
                "guidance": category.guidance,
                "basePassCondition": derived,
                "pinned": _key(category.name) in pinned,
                "origin": "custom" if custom else base.source,
                "sources": [] if custom else category.sources,
                "mergedFrom": category.merged_from,
                "goodExamples": category.good_examples,
                "badExamples": category.bad_examples,
                # What the knowledge base states it requires (no weights: owner decision 2026-12-15).
                "conditions": conditions_view(category),
                # What it is judged by: one check per condition, its checks, or (none drafted) its pass condition as one question.
                "checks": checks_view(
                    effective_checks(category.checks, category.pass_condition, category.name, category.conditions)
                ),
                "checksDrafted": bool(category.checks),
                # Whether the user's pin sets the checks (else they are the rubric's), and what the rubric derived (what an unpin hands
                # back; null for the user's own category).
                "checksPinned": pin is not None and pin.checks is not None,
                "baseChecks": None
                if base_category is None
                else checks_view(
                    effective_checks(
                        base_category.checks, base_category.pass_condition, base_category.name, base_category.conditions
                    )
                ),
            }
        )
    return {
        "version": effective.version,
        "source": base.source,
        "builtAt": base.built_at,
        "categories": categories,
        "removed": [name for wordings, name in base_wordings if wordings & removed_keys],
        # The checks code can make, for a KB admin adding one to a category.
    }


def validate_overrides(pinned: list[dict], removed: list[str]) -> RubricOverrides:
    """The user's list, normalised (spaces collapsed), or a ValueError saying what is wrong with it."""

    def clean(text: object) -> str:
        return " ".join(str(text or "").split())

    if len(pinned) > MAX_PINNED:
        raise ValueError(f"at most {MAX_PINNED} pinned categories")
    if len(removed) > MAX_REMOVED:
        raise ValueError(f"at most {MAX_REMOVED} removed categories")
    pins: list[RubricPin] = []
    seen: set[str] = set()
    for item in pinned:
        name, condition = clean(item.get("name")), clean(item.get("pass_condition"))
        checks = None
        if item.get("checks") is not None:
            raw = item["checks"]
            checks = normalise_checks(raw)
            if not isinstance(raw, list) or len(checks) != len(raw) or not checks:
                raise ValueError(
                    f"the checks of '{name[:40]}' must be 1-{MAX_CHECKS} distinct yes/no questions"
                )
        weight = None
        if item.get("weight") is not None:
            weight = valid_weight(item["weight"])
            if weight is None:
                raise ValueError(f"the weight of '{name[:40]}' must be a number above 0")
        if not name or len(name) > MAX_NAME:
            raise ValueError(f"a category name must be 1-{MAX_NAME} characters")
        if not condition or len(condition) > MAX_CONDITION:
            raise ValueError(
                f"the pass condition of '{name[:40]}' must be 1-{MAX_CONDITION} characters"
            )
        if _key(name) in seen:
            raise ValueError(f"category '{name[:40]}' is listed twice")
        seen.add(_key(name))
        pins.append(RubricPin(name=name, pass_condition=condition, checks=checks, weight=weight))
    gone = [clean(n) for n in removed if clean(n)]
    clash = next((n for n in gone if _key(n) in seen), None)
    if clash:
        raise ValueError(f"category '{clash[:40]}' is both pinned and removed")
    return RubricOverrides(pinned=pins, removed=gone)
