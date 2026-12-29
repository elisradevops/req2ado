"""The keyed passes' entry contracts (see app.survey.keyed_calls). One `KeyedSpec` per pass
that has been migrated to the keyed-result module."""

from __future__ import annotations

from collections.abc import Mapping

from app.leveling.score_levels import FINDINGS
from app.survey._response_schemas import (
    _TAGS,
    content_authoring_schema,
    kb_relevance_schema,
    parent_summary_schema,
    synthesis_schema,
    title_tags_schema,
)
from app.survey.keyed_calls import KeyedSpec

_TAG_ARRAY = {"type": "array", "items": {"type": "string", "enum": _TAGS}}

# requirement_titles (app.leveling.requirement_titles): a short title per requirement a document's grammar built, nothing else -- no tags,
# so a model never sets a requirement type the file did not state.
REQUIREMENT_TITLES_SPEC = KeyedSpec(
    name="requirement_titles",
    schema_name="requirement_titles_by_id",
    fields={"title": {"type": "string"}},
    field_prompts={"title": "'title' (string)"},
    id_noun="requirement id",
)

TITLE_TAGS_SPEC = KeyedSpec(
    name="title_tag",
    schema_name="title_tags_by_row",
    fields={"title": {"type": "string"}, "tags": _TAG_ARRAY},
    field_prompts={
        "title": "'title' (string)",
        "tags": "'tags' (array of zero or more of the tags above)",
    },
    id_noun="row id",
    legacy_schema=title_tags_schema,
)

SYNTHESIS_SPEC = KeyedSpec(
    name="synthesis",
    schema_name="synthesized_requirements_by_row",
    fields={"title": {"type": "string"}, "text": {"type": "string"}, "tags": _TAG_ARRAY},
    field_prompts={
        "title": "'title' (a short, scannable title)",
        "text": "'text' (the synthesized requirement statement)",
        "tags": f"'tags' (an array of zero or more of the closed set: {', '.join(_TAGS)})",
    },
    id_noun="row id",
    legacy_schema=synthesis_schema,
)

PARENT_SUMMARY_SPEC = KeyedSpec(
    name="parent_summary",
    schema_name="parent_summary_by_node",
    fields={"title": {"type": "string"}, "description": {"type": "string"}},
    field_prompts={"title": "'title' (string)", "description": "'description' (string)"},
    id_noun="node id",
    legacy_schema=parent_summary_schema,
)

# The legacy answer maps each snippet index to a bare verdict string; the module reads entries as objects,
# so the client wraps it as {"verdict": ...} on the way in and unwraps it on the way out.
KB_RELEVANCE_SPEC = KeyedSpec(
    name="kb_relevance",
    schema_name="kb_relevance_by_snippet",
    fields={"verdict": {"type": "string", "enum": ["relevant", "not_relevant"]}},
    field_prompts={"verdict": "'verdict' ('relevant' or 'not_relevant')"},
    id_noun="snippet index",
    legacy_schema=kb_relevance_schema,
    legacy_output="Return ONLY a JSON object with the SAME index keys, each mapped to 'relevant' or 'not_relevant'.",
)

AUTHOR_CONTENT_SPEC = KeyedSpec(
    name="author_content",
    schema_name="content_by_node",
    fields={
        "description": {"type": "string"},
        "tags": {"type": "array", "items": {"type": "string", "enum": _TAGS}},
    },
    field_prompts={"description": "'description' (string)", "tags": "'tags' (array of strings)"},
    id_noun="node id",
    legacy_schema=content_authoring_schema,
)


# Quality scoring. The model judges; code scores (app.leveling.score_levels). Each entry is a level per category with the words that
# support it, and the problems found, each with the words it concerns. Levels carry no minimum/maximum (neither vendor supports them):
# the 0-4 range is checked where they are read.
_CATEGORY_LEVELS = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "name": {"type": "string"},
            "level": {"type": "integer"},
        },
        "required": ["name", "level"],
        "additionalProperties": False,
    },
}
_FINDINGS = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "issue": {"type": "string", "enum": list(FINDINGS)},
            "quote": {"type": "string"},
        },
        "required": ["issue", "quote"],
        "additionalProperties": False,
    },
}

def _levels_by_node_schema() -> dict:
    """The legacy_map form of the scoring answer: a node_id-keyed object (the keys are runtime ids), each entry the same two fields."""
    return {
        "name": "levels_by_node",
        "schema": {
            "type": "object",
            "additionalProperties": {
                "type": "object",
                "properties": {"categories": _CATEGORY_LEVELS, "findings": _FINDINGS},
                "required": ["categories", "findings"],
            },
        },
    }


SCORING_SPEC = KeyedSpec(
    name="scoring",
    schema_name="levels_by_node",
    fields={"categories": _CATEGORY_LEVELS, "findings": _FINDINGS},
    field_prompts={
        "categories": '\'categories\' (a list of {"name", "level"} objects)',
        "findings": '\'findings\' (a list of {"issue", "quote"} objects)',
    },
    id_noun="node_id",
    legacy_schema=_levels_by_node_schema,
)

# Scoring against a FIXED category list (the built-in categories, or an organization's checklist), the levels by position: one integer
# per category in the order the prompt names them. The category names repeated in every entry were ~3/4 of every scoring answer; the
# order is the prompt's own list, so code maps each level back (app.leveling.score_levels.levels_of). The list's length is checked in code
# (strict structured-output modes do not all honour minItems/maxItems). Same name as SCORING_SPEC: it is the same call to model routing.
_POSITIONAL_LEVELS = {"type": "array", "items": {"type": "integer"}}


def _positional_levels_by_node_schema() -> dict:
    """The legacy_map form of the positional scoring answer: a node_id-keyed object, each entry `levels` and `findings`."""
    return {
        "name": "levels_by_node",
        "schema": {
            "type": "object",
            "additionalProperties": {
                "type": "object",
                "properties": {"levels": _POSITIONAL_LEVELS, "findings": _FINDINGS},
                "required": ["levels", "findings"],
            },
        },
    }


SCORING_POSITIONAL_SPEC = KeyedSpec(
    name="scoring",
    schema_name="levels_by_node",
    fields={"levels": _POSITIONAL_LEVELS, "findings": _FINDINGS},
    field_prompts={
        "levels": "'levels' (a list of integers, one per category, in the order the categories are named)",
        "findings": "'findings' (a list of {\"issue\", \"quote\"} objects)",
    },
    id_noun="node_id",
    legacy_schema=_positional_levels_by_node_schema,
    also_answers=("categories",),  # a model that still answers with named categories is read, not dropped (levels_of)
)

# Within-job conflict detection (app.leveling.conflict_detection): per pair, is it the same parameter, and -- used only where code cannot
# compare the values itself -- do the two values agree. Either may be "uncertain".
PAIR_VERDICTS = ("yes", "no", "uncertain")
PARAMETER_PAIR_SPEC = KeyedSpec(
    name="parameter_pair",
    schema_name="parameter_pairs",
    fields={
        "same_parameter": {"type": "string", "enum": list(PAIR_VERDICTS)},
        "values_agree": {"type": "string", "enum": list(PAIR_VERDICTS)},
    },
    field_prompts={
        "same_parameter": "'same_parameter' ('yes', 'no' or 'uncertain')",
        "values_agree": "'values_agree' ('yes', 'no' or 'uncertain')",
    },
    id_noun="pair id",
)

# The hierarchy check (app.leveling.hierarchy_check): per item the ladder does not allow, one of the fixes code offered for it. The option ids
# differ per item, so the schema cannot enumerate them; the client accepts only an id offered for that item.
# choose_parent (app.leveling.parent_choice): one offered place per item the build left without a parent, with a reason (owner rule R1).
CHOOSE_PARENT_SPEC = KeyedSpec(
    name="choose_parent",
    schema_name="parents_by_item",
    fields={"reason": {"type": "string"}, "option": {"type": "string"}},
    field_prompts={
        "reason": "'reason' (one short sentence)",
        "option": "'option' (exactly one of the option ids listed for that item)",
    },
    id_noun="item id",
)

HIERARCHY_FIX_SPEC = KeyedSpec(
    name="hierarchy_fix",
    schema_name="hierarchy_fixes_by_item",
    fields={"reason": {"type": "string"}, "option": {"type": "string"}},
    field_prompts={
        "reason": "'reason' (one short sentence)",
        "option": "'option' (exactly one of the option ids listed for that item)",
    },
    id_noun="item id",
)

# Grading by the rubric's fixed checks (app.leveling.checks.grading): per item, one answer per question it was asked, by question id, with
# the words of the item it rests on. The answer is a closed set; code turns it into the category results and the total.
CHECK_ANSWERS = ("yes", "no", "not_applicable", "uncertain")
CHECK_ANSWERS_SPEC = KeyedSpec(
    name="requirement_checks",
    schema_name="check_answers_by_item",
    fields={
        "answers": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    # Each thing the question asks for, whether this item needs it (decided first: the model writes the fields in this order), and the words that show it ("" when none do).
                    "parts": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {"asks": {"type": "string"}, "needed": {"type": "boolean"}, "quote": {"type": "string"}},
                            "required": ["asks", "needed", "quote"],
                            "additionalProperties": False,
                        },
                    },
                    "quote": {"type": "string"},
                    "answer": {"type": "string", "enum": list(CHECK_ANSWERS)},
                },
                "required": ["id", "parts", "quote", "answer"],
                "additionalProperties": False,
            },
        }
    },
    field_prompts={
        "answers": "'answers' (a list of {\"id\", \"parts\", \"quote\", \"answer\"} objects, one for every question of that item; "
        "'parts' is a list of {\"asks\", \"needed\", \"quote\"}, one for each thing the question asks for)"
    },
    id_noun="item id",
)


def compact_checks_schema(payload: Mapping[str, dict]) -> dict:
    """The reply's shape for compact quality checks: each asked item, one answer per question. Not strict: `quote` and `parts` are optional."""

    def closed(properties: dict, required: list[str] | None = None) -> dict:
        return {"type": "object", "properties": properties, "required": required or list(properties), "additionalProperties": False}

    entry = CHECK_ANSWERS_SPEC.fields["answers"]["items"]["properties"]

    def item_schema(questions: list[str]) -> dict:
        answer = closed({**entry, "id": {"type": "string", "enum": questions}}, ["id", "answer"])
        return closed({"answers": {"type": "array", "items": answer, "minItems": len(questions), "maxItems": len(questions)}})

    return {"name": "compact_check_answers", "schema": closed({item_id: item_schema(list(item["questions"])) for item_id, item in payload.items()})}
