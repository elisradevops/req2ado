"""The rubric a job is judged against when the user has no knowledge base (or a knowledge base that yields no categories).

It is built in, versioned and visible: a `KbProfile` of the same shape as one derived from KB documents, so scoring, the per-item
definitions, the chat, the rewrite check and the explanation of a score all work the same way for every user. It only judges and explains;
it is never an authoring standard (that is the organization's, and comes from its knowledge base).

The qualities are the ones the requirements-engineering standards agree on (ISO/IEC/IEEE 29148, the INCOSE guide to writing requirements,
EARS): a requirement is necessary, unambiguous, singular, verifiable, complete, implementation-free, consistent and traceable. Changing the
text below changes DEFAULT_RUBRIC_VERSION: the version is part of the job result cache key, so results scored with an older rubric are not served."""

from __future__ import annotations

from app.kb.profile import Category, KbProfile, TypeDefinition
from app.leveling.checks.catalog import CATALOG
from app.leveling.checks.model import CheckSpec

DEFAULT_RUBRIC_VERSION = "default-rubric-2"

DESIGN_PHILOSOPHY = """Work items form a hierarchy, and each level answers a different question.
- An Epic states an outcome or capability area and why it matters to the stakeholders. It is larger than one piece of work and is made concrete by its Features.
- A Feature is one coherent function or behaviour that delivers part of an Epic and can be understood and reviewed on its own.
- A Requirement is one verifiable statement of need about the system: who or what must do something, under which condition and by how much, in words that two readers cannot understand differently.
A good requirement (ISO/IEC/IEEE 29148, the INCOSE guide to writing requirements, EARS) is necessary, unambiguous, singular, verifiable, complete, implementation-free, consistent and traceable.
Judge what the text says, not what the reader could guess: a missing value, unit, actor or condition is a defect of the requirement, not something to assume. A requirement is not a heading, a label, a table cell, a rationale or an open question."""

_RUBRIC: list[tuple[str, str, str]] = [
    (
        "Necessary",
        "States a need that matters to a stakeholder; the reason it exists is given, or obvious from the text.",
        "Add one sentence saying why the requirement exists, or remove it if no stakeholder needs it.",
    ),
    (
        "Unambiguous",
        "Has one reading only: no vague terms (fast, user-friendly, adequate, as appropriate), no unclear pronouns, and the same word always means the same thing.",
        "Replace each vague word with a measurable one and name the subject explicitly.",
    ),
    (
        "Singular",
        "Says one thing: one actor, one action and one condition; no 'and' or 'or' joining separate needs.",
        "Split it into separate requirements, one per need.",
    ),
    (
        "Verifiable",
        "Can be proven by test, inspection, analysis or demonstration, because it has a measurable acceptance criterion.",
        "Add the measurable limit (value, unit, tolerance) and the condition under which it is checked.",
    ),
    (
        "Complete",
        "Contains everything needed to implement and verify it: subject, 'shall', action, conditions, and values with their units; no TBD or placeholders.",
        "Fill in the missing actor, condition, value or unit, or resolve the open item.",
    ),
    (
        "Implementation-free",
        "States WHAT the system must do or achieve, not HOW it is to be built, unless a design choice is itself a constraint.",
        "Describe the outcome the user or system needs and move the solution detail into the design.",
    ),
    (
        "Consistent",
        "Does not contradict its neighbouring requirements or the document, and uses the same names for the same things.",
        "Align the values and terms with the related requirements, or resolve the conflict with them.",
    ),
    (
        "Traceable",
        "Can be tied to its source (a stakeholder need or its parent item) and referred to by a stable identifier.",
        "Link it to the parent Feature or source need and give it an identifier.",
    ),
]

_TYPES = [
    TypeDefinition(
        item_type="epic",
        text="An outcome or capability area and why it matters to the stakeholders, made concrete by its Features.",
        sources=["built-in"],
    ),
    TypeDefinition(
        item_type="feature",
        text="One coherent function or behaviour that delivers part of an Epic and can be reviewed on its own.",
        sources=["built-in"],
    ),
    TypeDefinition(
        item_type="requirement",
        text="One verifiable statement of need about the system, in words that cannot be understood two ways.",
        sources=["built-in"],
    ),
]


def _code(code_id: str) -> CheckSpec:
    """A catalog check's question, asked of the model like every other check."""
    return CheckSpec(question=CATALOG[code_id].question)


def _ask(question: str) -> CheckSpec:
    return CheckSpec(question=question)


# The fixed checks of each built-in category (app.leveling.checks.model), written by hand from the pass conditions above. The model answers
# every one of them, reading the item with its parents and children (owner rule, 2026-12-16).
_CHECKS: dict[str, list[CheckSpec]] = {
    "Necessary": [_ask("Does the text say why it is needed, or is the reason obvious from it?")],
    "Unambiguous": [
        _code("no_vague_terms"),
        _code("no_escape_clauses"),
        _code("no_unclear_pronouns"),
        _ask("Can the text be read only one way?"),
    ],
    "Singular": [
        _code("no_combined_needs"),
        _ask("Does it state exactly one need: one actor, one action and one condition?"),
    ],
    "Verifiable": [
        _code("no_open_ended_lists"),
        _ask("Does it state a measurable or observable criterion that a test, inspection, analysis or demonstration can prove?"),
    ],
    "Complete": [
        _code("no_placeholder"),
        _ask("Does it name the subject, the action, the conditions, and every value with its unit?"),
    ],
    "Implementation-free": [
        _ask("Does it state what is needed rather than how to build it (unless that design choice is itself the constraint)?")
    ],
    "Consistent": [
        _ask("Does it agree with its parent and child items and use the same names for the same things as they do?")
    ],
    "Traceable": [_code("has_source_reference"), _code("has_identifier")],
}


def default_profile() -> KbProfile:
    """A fresh object each call (callers may adjust a copy)."""
    return KbProfile(
        version=DEFAULT_RUBRIC_VERSION,
        built_with="built-in",
        source="default",
        categories=[
            Category(
                name=name,
                pass_condition=condition,
                guidance=guidance,
                sources=["built-in"],
                merged_from=[name],
                checks=[c.model_copy() for c in _CHECKS[name]],
            )
            for name, condition, guidance in _RUBRIC
        ],
        type_definitions=[t.model_copy() for t in _TYPES],
    )
