"""KB conditions use the KB's own definitions and invent nothing (owner decision 2026-12-16).

The rubric once held "rationale" beside "Rationale and source are recorded.": one item cut out of the Definition of Ready list, made a
condition of its own because the merge left it uncited. The shapes below are that PDF's (01_Requirements_Engineering_and_ADO_Work_Item_
Standard.pdf): a checklist row that defines a category, a compact checklist line, a list inside one table cell, and a poor-example table.

1. Map: a statement stands on its own (a proposition, Chen et al. 2023; decontextualised, Choi et al. 2021) using only the words of its
   quote and its row label; a bare fragment with no row label is dropped.
2. Converge: the model gets the category's definition and the rubric's current conditions; restatements become one condition; what it
   places under no condition is listed as not graded with its reason, never made a condition by itself.
3. Verify: a condition whose words its quotes do not state is replaced by the KB's own words (Chain-of-Verification, Dhuliawala et al.
   2023)."""

from __future__ import annotations

from app.kb.conditions import Statement, find_statements, learn_conditions
from app.kb.profile import Category, KbProfile

DEFINITION = "A valid source and rationale exist."
CHECKLIST = "Rationale and source are recorded."
READY_ROW = "Requirement ready for review"
READY_CELL = (
    "Source identified; one normative obligation; terms defined; measurable criterion; rationale; proposed verification; "
    "conflicts/assumptions recorded; owner assigned."
)
POOR = "The system shall be easy to use."
PROBLEM = "Subjective and not measurable."

WINDOW = (
    f"3.3 Customer requirement quality checklist\nQuestion Pass condition\nNecessary? {DEFINITION}\n"
    f"7. Definition of Ready\n{READY_ROW} {READY_CELL}\n"
    f"8. Examples: poor to proper\n{POOR} {PROBLEM}\n"
    f"Appendix A\n{CHECKLIST}\n"
)
CATEGORIES = [
    {"name": "Necessary?", "also_called": [], "pass_condition": DEFINITION},
    {"name": "Traceable?", "also_called": [], "pass_condition": "Source and downstream links are identified."},
]


class MapClient:
    """Answers every run with `items` (as the model would), so the code's checks decide what is kept."""

    def __init__(self, items: list[dict]) -> None:
        self.items = items

    def classify_kb_statements(self, name, window_text, categories, user_id=None):
        return [dict(i) for i in self.items]


def _item(quote, category="Necessary?", kind="condition", context="", statement="") -> dict:
    return {"quote": quote, "category": category, "kind": kind, "reason": "", "context": context, "statement": statement}


def _found(items) -> list[Statement]:
    found, ok = find_statements({"Std.pdf": WINDOW}, CATEGORIES, MapClient(items), model="m")
    assert ok
    return found


# --- 1. map ------------------------------------------------------------------------------------------------------------------------


def test_a_list_item_of_a_table_cell_is_kept_with_its_row_label_and_stands_on_its_own() -> None:
    [s] = _found([_item("rationale", context=READY_ROW, statement="A requirement ready for review has its rationale.")])
    assert (s.quote, s.context, s.statement) == ("rationale", READY_ROW, "A requirement ready for review has its rationale.")


def test_a_bare_fragment_without_its_row_label_is_dropped() -> None:
    assert _found([_item("rationale")]) == []


def test_a_row_label_the_window_does_not_contain_is_dropped_with_its_statement() -> None:
    assert _found([_item("rationale", context="Requirement approved by the board")]) == []


def test_a_statement_with_words_its_quote_and_row_label_do_not_have_falls_back_to_the_quote() -> None:
    [s] = _found([_item(CHECKLIST, statement="Rationale and source are recorded and approved by the customer.")])
    assert s.statement == CHECKLIST


def test_a_statement_may_add_the_subject_and_joining_words_only() -> None:
    [s] = _found([_item("rationale", context=READY_ROW, statement="Every requirement ready for review must have a rationale.")])
    assert s.statement == "Every requirement ready for review must have a rationale."


def test_a_hebrew_statement_may_use_its_quote_words_with_their_prefixes() -> None:
    window = "דרישה מוכנה לסקירה: רציונל"
    found, ok = find_statements(
        {"he.pdf": window},
        CATEGORIES,
        MapClient([_item("רציונל", context="דרישה מוכנה לסקירה", statement="לדרישה מוכנה לסקירה יש רציונל.")]),
        model="m",
    )
    assert ok and [s.statement for s in found] == ["לדרישה מוכנה לסקירה יש רציונל."]


def test_a_definition_row_is_kept_as_a_definition() -> None:
    [s] = _found([_item(DEFINITION, kind="definition", context="Necessary?")])
    assert s.kind == "definition" and s.statement == DEFINITION


def test_the_same_list_item_under_two_row_labels_is_two_statements() -> None:
    window = f"{READY_ROW} rationale; owner assigned.\nRequirement baselined rationale; baseline recorded."
    found, _ = find_statements(
        {"Std.pdf": window},
        CATEGORIES,
        MapClient([_item("rationale", context=READY_ROW), _item("rationale", context="Requirement baselined")]),
        model="m",
    )
    assert sorted(s.context for s in found) == sorted([READY_ROW, "Requirement baselined"])


def _assigned(answer: dict) -> dict:
    """The converge answer as the model gives it (one assignment per statement), from conditions listing the ids they cite and the
    statements rejected with a reason naming an example or not."""
    answer = answer or {}
    conditions, assignments = [], []
    for k, c in enumerate(answer.get("conditions") or []):
        conditions.append({"text": c["text"]})
        assignments += [{"id": i, "condition": k, "rejected_because": ""} for i in c.get("statement_ids") or []]
    for r in answer.get("rejected") or []:
        why = "example" if "example" in r.get("reason", "") else "project_record"
        assignments.append({"id": r["id"], "condition": -1, "rejected_because": why})
    return {"conditions": conditions, "assignments": assignments, "contradictions": answer.get("contradictions") or []}


# --- 2. converge -------------------------------------------------------------------------------------------------------------------


class ConvergeClient:
    """synthesize_category_conditions answers `answer(category, statements, current)`; verify answers `verdicts` (text -> supported)."""

    def __init__(self, answer, verdicts: dict | None = None, fail_verify: bool = False, same: dict | None = None,
                 records_only: tuple = ()) -> None:
        self.answer, self.verdicts, self.fail_verify = answer, verdicts or {}, fail_verify
        self.records_only = set(records_only)  # condition texts only the project's records could show
        self.same = same or {}  # condition text -> the text of the earlier condition it requires the same as
        self.synthesis: list[tuple[dict, list[dict], list[dict]]] = []
        self.verified: list[list[dict]] = []

    def synthesize_category_conditions(self, category, statements, current=None, user_id=None):
        self.synthesis.append((category, statements, current or []))
        return _assigned(self.answer(category, statements, current or []))

    def verify_category_conditions(self, category, conditions, user_id=None):
        self.verified.append(conditions)
        if self.fail_verify:
            raise RuntimeError("proxy down")
        id_of = {c["text"]: c["id"] for c in conditions}
        return {
            "verdicts": [
                {"id": c["id"], "supported": self.verdicts.get(c["text"], True), "unsupported_words": "",
                 "same_as": id_of.get(self.same.get(c["text"], ""), ""), "text_can_show": c["text"] not in self.records_only}
                for c in conditions
            ]
        }


def _necessary_statements() -> list[Statement]:
    return [
        Statement(quote=DEFINITION, source="Std.pdf", kind="definition", category="Necessary?", context="Necessary?",
                  statement=DEFINITION),
        Statement(quote=CHECKLIST, source="Std.pdf", category="Necessary?", statement=CHECKLIST),
        Statement(quote="rationale", source="Std.pdf", category="Necessary?", context=READY_ROW,
                  statement="A requirement ready for review has its rationale."),
    ]


def _necessary() -> Category:
    return Category(name="Necessary?", pass_condition=DEFINITION, sources=["Std.pdf"])


def _ids(statements, *quotes) -> list[str]:
    return [s["id"] for s in statements if s["quote"] in quotes]


def test_restatements_and_the_definition_converge_into_one_condition_citing_all_of_them() -> None:
    def answer(category, statements, current):
        return {
            "conditions": [{"text": "A valid source and rationale are recorded.",
                            "statement_ids": _ids(statements, DEFINITION, CHECKLIST, "rationale")}],
            "contradictions": [],
            "rejected": [],
        }

    client = ConvergeClient(answer)
    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), client)
    assert ok
    [condition] = learned.conditions
    assert condition.text == "A valid source and rationale are recorded."
    assert sorted(q.quote for q in condition.quotes) == sorted([DEFINITION, CHECKLIST, "rationale"])
    assert "rationale" not in {c.text for c in learned.conditions}


def test_the_model_is_given_the_definition_and_each_statement_standing_on_its_own() -> None:
    client = ConvergeClient(lambda c, s, cur: {"conditions": [], "contradictions": [], "rejected": []})
    learn_conditions([_necessary()], _necessary_statements(), client)
    [(category, statements, _)] = client.synthesis
    assert category["definition"] == DEFINITION
    ready = next(s for s in statements if s["quote"] == "rationale")
    assert ready["statement"] == "A requirement ready for review has its rationale." and ready["context"] == READY_ROW


def test_the_model_is_given_the_rubrics_current_conditions() -> None:
    from app.kb.condition_model import Condition, ConditionQuote

    held = Category(
        name="Necessary?",
        pass_condition=DEFINITION,
        sources=["Std.pdf"],
        conditions=[
            Condition(id="c1", text=CHECKLIST, quotes=[ConditionQuote(quote=CHECKLIST, source="Std.pdf")]),
            Condition(id="c2", text="rationale", quotes=[ConditionQuote(quote="rationale", source="Std.pdf")]),
        ],
        condition_basis="an older basis",
    )
    previous = KbProfile(version="v", built_with="m", categories=[held])
    client = ConvergeClient(lambda c, s, cur: {"conditions": [], "contradictions": [], "rejected": []})
    learn_conditions([_necessary()], _necessary_statements(), client, previous=previous)
    [(_, _, current)] = client.synthesis
    assert [c["text"] for c in current] == [CHECKLIST, "rationale"]


def test_a_statement_the_model_places_under_no_condition_is_not_graded_with_its_reason() -> None:
    def answer(category, statements, current):
        return {
            "conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, CHECKLIST)}],
            "contradictions": [],
            "rejected": [{"id": _ids(statements, "rationale")[0], "reason": "a gate of the delivery process"}],
        }

    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    assert ok and [c.text for c in learned.conditions] == [DEFINITION]
    [left] = learned.unplaced
    assert (left.quote, left.reason) == (
        f"{READY_ROW}: rationale", "Necessary?: only the project's records can show it, not the requirement's text"
    )


def test_a_statement_the_model_neither_cites_nor_rejects_is_not_graded_and_never_a_condition() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, CHECKLIST)}],
                "contradictions": [], "rejected": []}

    [learned], _, _ = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    assert [c.text for c in learned.conditions] == [DEFINITION]
    [left] = learned.unplaced
    assert left.quote == f"{READY_ROW}: rationale" and left.reason.startswith("Necessary?:")


def test_what_was_not_placed_is_kept_when_the_conditions_are_reused_without_a_call() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, CHECKLIST)}],
                "contradictions": [], "rejected": []}

    [first], _, _ = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    previous = KbProfile(version="v", built_with="m", categories=[first])
    again = ConvergeClient(answer)
    [second], _, _ = learn_conditions([_necessary()], _necessary_statements(), again, previous=previous)
    assert again.synthesis == [] and second.unplaced == first.unplaced and second.conditions == first.conditions


def test_a_failed_convergence_keeps_each_statement_as_its_own_condition_and_reports_it() -> None:
    def answer(category, statements, current):
        raise RuntimeError("proxy down")

    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    assert not ok
    assert {c.text for c in learned.conditions} == {DEFINITION, CHECKLIST, "A requirement ready for review has its rationale."}


def test_one_statement_becomes_its_self_contained_condition_without_a_call() -> None:
    client = ConvergeClient(lambda c, s, cur: {"conditions": [], "contradictions": [], "rejected": []})
    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements()[2:], client)
    assert ok and client.synthesis == []
    assert [c.text for c in learned.conditions] == ["A requirement ready for review has its rationale."]


def test_a_change_to_the_definition_converges_again() -> None:
    from app.kb.conditions import condition_basis

    statements = _necessary_statements()
    assert condition_basis("Necessary?", statements, DEFINITION) != condition_basis("Necessary?", statements, "Another definition.")


# --- 3. verify ---------------------------------------------------------------------------------------------------------------------


def _converge_to(text: str):
    def answer(category, statements, current):
        return {"conditions": [{"text": text, "statement_ids": _ids(statements, DEFINITION, CHECKLIST, "rationale")}],
                "contradictions": [], "rejected": []}

    return answer


def test_a_condition_with_words_its_quotes_do_not_state_is_replaced_by_the_kbs_own_words() -> None:
    invented = "A valid source and rationale are recorded and approved by the customer."
    client = ConvergeClient(_converge_to(invented), verdicts={invented: False})
    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), client)
    assert ok
    [condition] = learned.conditions
    assert condition.text == DEFINITION  # the KB's own definition of the category, which it cites
    assert len(condition.quotes) == 3


def test_without_the_definition_among_its_statements_the_longest_cited_statement_is_used() -> None:
    invented = "Rationale is recorded and approved by the customer."

    def answer(category, statements, current):
        return {"conditions": [{"text": invented, "statement_ids": _ids(statements, CHECKLIST, "rationale")}],
                "contradictions": [], "rejected": []}

    [learned], _, _ = learn_conditions(
        [_necessary()], _necessary_statements(), ConvergeClient(answer, verdicts={invented: False})
    )
    assert learned.conditions[0].text == "A requirement ready for review has its rationale."


def test_a_supported_condition_is_kept() -> None:
    text = "A valid source and rationale are recorded."
    client = ConvergeClient(_converge_to(text), verdicts={text: True})
    [learned], _, _ = learn_conditions([_necessary()], _necessary_statements(), client)
    assert [c.text for c in learned.conditions] == [text]
    [[asked]] = client.verified
    assert asked["text"] == text and sorted(asked["quotes"]) == sorted(
        [f"Necessary?: {DEFINITION}", CHECKLIST, f"{READY_ROW}: rationale"]
    )


def test_a_condition_that_is_one_of_its_statements_word_for_word_keeps_its_words_whatever_the_check_says() -> None:
    client = ConvergeClient(_converge_to(CHECKLIST), verdicts={CHECKLIST: False})
    [learned], _, _ = learn_conditions([_necessary()], _necessary_statements(), client)
    assert [c.text for c in learned.conditions] == [CHECKLIST]  # asked only whether a requirement's text can show it


def test_a_failed_verification_uses_the_kbs_own_words_and_reports_it() -> None:
    client = ConvergeClient(_converge_to("A valid source and rationale are recorded."), fail_verify=True)
    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), client)
    assert not ok and [c.text for c in learned.conditions] == [DEFINITION]


def test_a_condition_the_verifier_does_not_answer_for_uses_the_kbs_own_words() -> None:
    class Silent(ConvergeClient):
        def verify_category_conditions(self, category, conditions, user_id=None):
            return {"verdicts": []}

    [learned], _, _ = learn_conditions(
        [_necessary()], _necessary_statements(), Silent(_converge_to("A valid source and rationale are recorded."))
    )
    assert [c.text for c in learned.conditions] == [DEFINITION]


def test_quotes_show_their_row_label() -> None:
    from app.kb.rubric import conditions_view

    [learned], _, _ = learn_conditions(
        [_necessary()], _necessary_statements()[2:], ConvergeClient(lambda c, s, cur: {})
    )
    [view] = conditions_view(learned)
    assert view["quotes"] == [{"quote": f"{READY_ROW}: rationale", "source": "Std.pdf"}]


# --- found on the rebuilt org rubric (2026-12-16) ------------------------------------------------------------------------------------


def test_a_whole_sentence_whose_restatement_adds_words_falls_back_to_the_sentence_without_its_row_label() -> None:
    quote = "Identify verification method and required evidence while writing the requirement, not after development."
    window = f"4.1 Transformation rules {quote}"
    found, _ = find_statements(
        {"Std.pdf": window},
        CATEGORIES,
        MapClient([_item(quote, context="4.1 Transformation rules", statement="It must identify the test plan early.")]),
        model="m",
    )
    assert [s.own_words for s in found] == [quote]


def test_a_condition_worded_as_a_bare_list_item_takes_the_items_self_contained_words() -> None:
    item = Statement(quote="conflicts/assumptions recorded", source="Std.pdf", category="Necessary?", context=READY_ROW,
                     statement="A requirement ready for review has conflicts/assumptions recorded.")

    def answer(category, statements, current):
        return {"conditions": [{"text": "conflicts/assumptions recorded", "statement_ids": _ids(statements, item.quote)},
                               {"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION)}],
                "contradictions": [], "rejected": []}

    client = ConvergeClient(answer)
    [learned], _, _ = learn_conditions([_necessary()], [_necessary_statements()[0], item], client)
    assert [c.text for c in learned.conditions] == ["A requirement ready for review has conflicts/assumptions recorded.", DEFINITION]
    [[first, _]] = client.verified  # asked only whether the two are the same thing
    assert first["text"] == "A requirement ready for review has conflicts/assumptions recorded."


def test_a_statement_the_model_marks_as_part_of_an_example_is_dropped() -> None:
    item = _item(PROBLEM, category="Necessary?")
    assert _found([{**item, "example": True}]) == []
    assert [s.quote for s in _found([{**item, "example": False}])] == [PROBLEM]


def test_the_categorys_definition_is_always_a_condition_even_when_the_model_rejects_it() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": CHECKLIST, "statement_ids": _ids(statements, CHECKLIST, "rationale")}],
                "contradictions": [],
                "rejected": [{"id": _ids(statements, DEFINITION)[0], "reason": "the category definition itself"}]}

    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    assert ok and [c.text for c in learned.conditions] == [CHECKLIST, DEFINITION]
    assert learned.unplaced == []


def test_a_condition_requiring_the_same_as_an_earlier_one_is_merged_into_it() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, "rationale")},
                               {"text": CHECKLIST, "statement_ids": _ids(statements, CHECKLIST)}],
                "contradictions": [], "rejected": []}

    client = ConvergeClient(answer, same={CHECKLIST: DEFINITION})
    [learned], _, ok = learn_conditions([_necessary()], _necessary_statements(), client)
    assert ok
    [condition] = learned.conditions
    assert condition.text == DEFINITION
    assert sorted(q.quote for q in condition.quotes) == sorted([DEFINITION, CHECKLIST, "rationale"])


def test_a_same_as_pointing_forward_or_to_itself_is_ignored() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION)},
                               {"text": CHECKLIST, "statement_ids": _ids(statements, CHECKLIST, "rationale")}],
                "contradictions": [], "rejected": []}

    client = ConvergeClient(answer, same={DEFINITION: CHECKLIST, CHECKLIST: CHECKLIST})
    [learned], _, _ = learn_conditions([_necessary()], _necessary_statements(), client)
    assert [c.text for c in learned.conditions] == [DEFINITION, CHECKLIST]


def test_the_definition_the_model_left_out_is_merged_with_the_condition_requiring_the_same() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": CHECKLIST, "statement_ids": _ids(statements, CHECKLIST, "rationale")}],
                "contradictions": [], "rejected": []}

    client = ConvergeClient(answer, same={DEFINITION: CHECKLIST})
    [learned], _, _ = learn_conditions([_necessary()], _necessary_statements(), client)
    assert [c.text for c in learned.conditions] == [CHECKLIST]
    assert len(learned.conditions[0].quotes) == 3


def test_a_restatement_may_use_a_generic_verb_to_say_the_requirement_has_its_row() -> None:
    quote = "Applicable actor, mode, state, environment, trigger, and boundary conditions."
    found, _ = find_statements(
        {"Std.pdf": f"Operational context {quote}"},
        CATEGORIES,
        MapClient([_item(quote, context="Operational context",
                         statement="A requirement must specify its operational context: applicable actor, mode, state, "
                                   "environment, trigger, and boundary conditions.")]),
        model="m",
    )
    assert found[0].own_words.startswith("A requirement must specify its operational context")


# --- one sentence, one category (2026-12-17) --------------------------------------------------------------------------------------

VOCAB = "Use controlled vocabulary, defined actors, units, states, and operational conditions."
DEFINED = [
    {"name": "Consistent?", "also_called": [], "pass_condition": "It does not conflict with approved requirements, interfaces, or terminology."},
    {"name": "Unambiguous?", "also_called": [],
     "pass_condition": "Actors, terms, states, units, and references have one intended interpretation."},
]


def test_the_same_sentence_stated_twice_is_graded_under_one_category_the_one_its_kb_definition_matches() -> None:
    window = f"Consistent terminology {VOCAB}\nPrinciple Application {VOCAB}"
    found, ok = find_statements(
        {"Std.pdf": window},
        DEFINED,
        MapClient([_item(VOCAB, category="Consistent?", context="Consistent terminology"),
                   _item(VOCAB, category="Unambiguous?", context="Principle Application")]),
        model="m",
    )
    assert ok and {s.category for s in found} == {"Unambiguous?"}
    assert sorted(s.context for s in found) == ["Consistent terminology", "Principle Application"]  # both places stay quoted


def test_different_sentences_keep_their_own_categories() -> None:
    window = f"Consistent terminology {VOCAB}\n{CHECKLIST}"
    found, _ = find_statements(
        {"Std.pdf": window},
        DEFINED,
        MapClient([_item(VOCAB, category="Consistent?", context="Consistent terminology"),
                   _item(CHECKLIST, category="Unambiguous?")]),
        model="m",
    )
    assert {s.quote: s.category for s in found} == {VOCAB: "Consistent?", CHECKLIST: "Unambiguous?"}


ACCEPTED = Statement(quote="feasibility and testability accepted", source="Std.pdf", category="Necessary?",
                     context="Requirement baselined", statement="A requirement baselined has its feasibility and testability accepted.")


def _with_accepted(category, statements, current):
    return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, CHECKLIST)},
                           {"text": ACCEPTED.statement, "statement_ids": _ids(statements, ACCEPTED.quote)}],
            "contradictions": [], "rejected": []}


def test_a_condition_only_the_projects_records_could_show_is_not_graded_with_that_reason() -> None:
    client = ConvergeClient(_with_accepted, records_only=(ACCEPTED.statement,))
    [learned], _, ok = learn_conditions([_necessary()], [*_necessary_statements()[:2], ACCEPTED], client)
    assert ok and [c.text for c in learned.conditions] == [DEFINITION]
    [left] = learned.unplaced
    assert left.quote == "Requirement baselined: feasibility and testability accepted"
    assert left.reason == "Necessary?: only the project's records can show it, not the requirement's text"


def test_the_definition_is_kept_even_if_the_check_says_the_text_cannot_show_it() -> None:
    client = ConvergeClient(_with_accepted, records_only=(DEFINITION, ACCEPTED.statement))
    [learned], _, _ = learn_conditions([_necessary()], [*_necessary_statements()[:2], ACCEPTED], client)
    assert [c.text for c in learned.conditions] == [DEFINITION]


def test_a_single_condition_is_asked_whether_the_text_can_show_it() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": ACCEPTED.statement, "statement_ids": _ids(statements, ACCEPTED.quote)}],
                "contradictions": [], "rejected": []}

    client = ConvergeClient(answer, records_only=(ACCEPTED.statement,))
    extra = Statement(quote="feasibility and testability are accepted", source="B.pdf", category="Necessary?",
                      statement="feasibility and testability are accepted")
    [learned], _, _ = learn_conditions([_necessary()], [ACCEPTED, extra], client)
    assert learned.conditions == [] and len(learned.unplaced) == 2


# --- a rebuild carries the previous build's decisions over, sentence by sentence (2026-12-17) --------------------------------------
# A rebuild after one KB document changed re-converged whole categories at temperature 1: conditions nobody touched moved, merged or
# split. Now a sentence the previous build placed stays where it was (same words, same id); only new sentences are converged and checked.

SCOPE = Statement(quote="Include requirements that are needed to satisfy the defined scope.", source="Std.pdf", category="Necessary?",
                  statement="Include requirements that are needed to satisfy the defined scope.")
NEW = Statement(quote="Every requirement states why it exists.", source="Guide.pptx", category="Necessary?",
                statement="Every requirement states why it exists.")


def _first_build():
    def answer(category, statements, current):
        return {"conditions": [{"text": "A valid source and rationale are recorded.",
                                "statement_ids": _ids(statements, DEFINITION, CHECKLIST, "rationale")},
                               {"text": SCOPE.quote, "statement_ids": _ids(statements, SCOPE.quote)}],
                "contradictions": [], "rejected": []}

    [first], _, ok = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE], ConvergeClient(answer))
    assert ok
    return first, KbProfile(version="v", built_with="m", categories=[first])


def _reshuffle(category, statements, current):
    """A model that splits what the first build merged: old sentences must not move."""
    return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION)},
                           {"text": CHECKLIST, "statement_ids": _ids(statements, CHECKLIST, NEW.quote)},
                           {"text": "rationale", "statement_ids": _ids(statements, "rationale")},
                           {"text": SCOPE.quote, "statement_ids": _ids(statements, SCOPE.quote)}],
            "contradictions": [], "rejected": []}


def test_a_new_sentence_leaves_every_condition_it_does_not_join_exactly_as_it_was() -> None:
    first, previous = _first_build()
    client = ConvergeClient(_reshuffle)
    [second], _, ok = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE, NEW], client, previous=previous)
    assert ok
    kept = {c.text: c for c in second.conditions}
    for c in first.conditions:
        assert kept[c.text].id == c.id
        assert {(q.source, q.quote) for q in c.quotes} <= {(q.source, q.quote) for q in kept[c.text].quotes}
    assert "rationale" not in kept and DEFINITION not in kept  # the model's reshuffle of old sentences is ignored


def test_a_new_sentence_the_check_finds_the_same_as_a_kept_condition_joins_it() -> None:
    first, previous = _first_build()
    merged = "A valid source and rationale are recorded."
    client = ConvergeClient(_reshuffle, same={CHECKLIST: merged})
    [second], _, _ = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE, NEW], client, previous=previous)
    assert [c.text for c in second.conditions] == [c.text for c in first.conditions]
    joined = next(c for c in second.conditions if c.text == merged)
    assert ("Guide.pptx", NEW.quote) in {(q.source, q.quote) for q in joined.quotes}


def test_a_new_sentence_about_something_new_starts_its_own_condition() -> None:
    _, previous = _first_build()

    def answer(category, statements, current):
        return {"conditions": [{"text": NEW.quote, "statement_ids": _ids(statements, NEW.quote)}], "contradictions": [], "rejected": []}

    [second], _, _ = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE, NEW], ConvergeClient(answer), previous=previous)
    assert [c.text for c in second.conditions][-1] == NEW.quote and len(second.conditions) == 3


def test_only_new_sentences_and_new_conditions_are_checked() -> None:
    first, previous = _first_build()
    client = ConvergeClient(_reshuffle, verdicts={"A valid source and rationale are recorded.": False},
                            records_only=(SCOPE.quote,))
    [second], _, _ = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE, NEW], client, previous=previous)
    assert [c.text for c in second.conditions][:2] == [c.text for c in first.conditions]  # kept words are never re-judged


def test_a_removed_sentence_leaves_its_condition_and_an_emptied_condition_goes_without_a_call() -> None:
    _, previous = _first_build()
    client = ConvergeClient(_reshuffle)
    [second], _, ok = learn_conditions([_necessary()], _necessary_statements(), client, previous=previous)
    assert ok and client.synthesis == [] and client.verified == []
    assert [c.text for c in second.conditions] == ["A valid source and rationale are recorded."]


def test_what_was_not_graded_stays_not_graded_with_its_reason() -> None:
    def answer(category, statements, current):
        return {"conditions": [{"text": DEFINITION, "statement_ids": _ids(statements, DEFINITION, CHECKLIST)}],
                "contradictions": [], "rejected": [{"id": _ids(statements, "rationale")[0], "reason": "a project step"}]}

    [first], _, _ = learn_conditions([_necessary()], _necessary_statements(), ConvergeClient(answer))
    previous = KbProfile(version="v", built_with="m", categories=[first])
    client = ConvergeClient(_reshuffle)
    [second], _, _ = learn_conditions([_necessary()], [*_necessary_statements(), NEW], client, previous=previous)
    assert [u.quote for u in second.unplaced if u.reason == first.unplaced[0].reason] == [f"{READY_ROW}: rationale"]


def test_a_changed_learning_method_converges_again_from_the_start(monkeypatch) -> None:
    from app.kb import conditions as module

    _, previous = _first_build()
    real = module.load_prompt
    monkeypatch.setattr(module, "load_prompt", lambda n, *a, **k: real(n, *a, **k) + (" v9" if n == "synthesize_category_conditions" else ""))
    [second], _, _ = learn_conditions([_necessary()], [*_necessary_statements(), SCOPE, NEW], ConvergeClient(_reshuffle), previous=previous)
    assert "rationale" not in {c.text for c in second.conditions}  # _standing still words a bare item on its own
    assert DEFINITION in {c.text for c in second.conditions}  # the model's new answer is used for every sentence
