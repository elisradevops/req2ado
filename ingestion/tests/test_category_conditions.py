"""Each category's conditions, learned from the WHOLE knowledge base by content (owner decision 2026-12-15).

The KB decides, not a person: every sentence of the KB that states what a requirement must be is either a condition of the category it is
about (whatever document or heading it sits under) or listed as not graded, with the reason. A condition carries the KB's own words. The
fake model here answers from a fixed sentence -> category map, so nothing needs a real LLM."""

from __future__ import annotations

from app.kb.conditions import (
    STATEMENT_RUNS,
    Statement,
    find_statements,
    learn_conditions,
)
from app.kb.profile import (
    Category,
    InMemoryProfileStore,
    KbProfile,
    build_profile,
    build_version,
)

TRACE_A = "Each requirement shall be traceable to its source document."
TRACE_B = "Every requirement must refer back to the source it came from."
TRACE_C = "Each requirement shall be linked to the test that verifies it."
VERIF_A = "A requirement shall state a measurable acceptance criterion."
NOT_GRADED = "The document owner approves every revision of this document."

CATEGORIES = [
    {"name": "Traceable", "also_called": [], "pass_condition": "Linked to source"},
    {"name": "Verifiable", "also_called": ["Testable"], "pass_condition": "Can be tested"},
]


class FakeConditionsClient:
    """classify_kb_statements answers from `answers` (sentence -> (category or None, kind)) for every sentence the window contains;
    `flaky` sentences are only answered on run 0; `invented` is returned although no window contains it."""

    def __init__(self, answers: dict, *, flaky: tuple = (), invented: str | None = None, merge: dict | None = None,
                 contradictions: dict | None = None, fail_synthesis: bool = False) -> None:
        self.answers, self.flaky, self.invented = answers, set(flaky), invented
        self.merge = merge or {}
        self.contradictions = contradictions or {}
        self.fail_synthesis = fail_synthesis
        self.classify_calls = 0
        self.synthesis_calls: list[str] = []
        self._seen: dict[tuple, int] = {}

    def classify_kb_statements(self, name: str, window_text: str, categories: list[dict], user_id: str | None = None) -> list[dict]:
        self.classify_calls += 1
        run = self._seen.get((name, window_text), 0)
        self._seen[(name, window_text)] = run + 1
        out = []
        for sentence, (category, kind) in self.answers.items():
            if sentence in window_text and (sentence not in self.flaky or run == 0):
                out.append({"quote": sentence, "category": category or "", "kind": kind,
                            "reason": "" if category else "about the document, not a requirement"})
        if self.invented:
            out.append({"quote": self.invented, "category": "Traceable", "kind": "condition", "reason": ""})
        return out

    def synthesize_category_conditions(self, category: dict, statements: list[dict], current: list | None = None,
                                       user_id: str | None = None) -> dict:
        self.synthesis_calls.append(category["name"])
        if self.fail_synthesis:
            raise RuntimeError("proxy down")
        by_quote = {s["quote"]: s["id"] for s in statements}
        conditions = []
        for text, quotes in self.merge.get(category["name"], []):
            conditions.append({"text": text, "statement_ids": [by_quote.get(q, "s999") for q in quotes]})
        return _assigned({"conditions": conditions, "contradictions": self.contradictions.get(category["name"], [])})

    def verify_category_conditions(self, category: dict, conditions: list[dict], user_id: str | None = None) -> dict:
        return {"verdicts": [{"id": c["id"], "supported": True, "unsupported_words": "", "same_as": ""} for c in conditions]}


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


ANSWERS = {
    TRACE_A: ("Traceable", "condition"),
    TRACE_B: ("Traceable", "condition"),
    TRACE_C: ("Traceable", "rule"),
    VERIF_A: ("Testable", "condition"),
    NOT_GRADED: (None, "condition"),
}

DOCS = {
    "Standard.pdf": f"Section 4 Quality\n{TRACE_A}\n{VERIF_A}\n{NOT_GRADED}",
    "Training.pptx": f"Slide 7 How we link work\n{TRACE_B}\nSlide 8\n{TRACE_C}",
}


def _statements(client, docs=DOCS) -> list[Statement]:
    found, ok = find_statements(docs, CATEGORIES, client, model="m")
    assert ok
    return found


def test_sentences_from_different_documents_and_headings_join_the_category_they_are_about() -> None:
    found = _statements(FakeConditionsClient(ANSWERS))
    trace = sorted((s.source, s.quote) for s in found if s.category == "Traceable")
    assert trace == sorted([("Standard.pdf", TRACE_A), ("Training.pptx", TRACE_B), ("Training.pptx", TRACE_C)])


def test_a_category_named_by_another_wording_is_resolved_to_its_category() -> None:
    found = _statements(FakeConditionsClient(ANSWERS))
    assert [s.category for s in found if s.quote == VERIF_A] == ["Verifiable"]


def test_a_sentence_about_no_category_is_kept_as_not_graded_with_its_reason() -> None:
    found = _statements(FakeConditionsClient(ANSWERS))
    [ungraded] = [s for s in found if s.category is None]
    assert ungraded.quote == NOT_GRADED and ungraded.source == "Standard.pdf" and ungraded.reason


def test_a_category_name_the_profile_does_not_have_is_not_graded_and_says_so() -> None:
    found = _statements(FakeConditionsClient({**ANSWERS, VERIF_A: ("Usable", "condition")}))
    [s] = [s for s in found if s.quote == VERIF_A]
    assert s.category is None and "Usable" in s.reason


def test_a_quote_no_window_contains_is_dropped() -> None:
    found = _statements(FakeConditionsClient(ANSWERS, invented="Requirements shall be green."))
    assert all(s.quote != "Requirements shall be green." for s in found)


def test_a_sentence_only_one_run_produced_is_dropped() -> None:
    found = _statements(FakeConditionsClient(ANSWERS, flaky=(TRACE_C,)))
    assert STATEMENT_RUNS == 3
    assert all(s.quote != TRACE_C for s in found)


def test_an_unchanged_knowledge_base_is_not_read_again() -> None:
    from app.kb.profile import _MemoryDocumentCache

    cache = _MemoryDocumentCache({})
    first = FakeConditionsClient(ANSWERS)
    find_statements(DOCS, CATEGORIES, first, model="m", cache=cache)
    again = FakeConditionsClient(ANSWERS)
    found, ok = find_statements(DOCS, CATEGORIES, again, model="m", cache=cache)
    assert ok and again.classify_calls == 0 and len(found) == 5


def _category(name: str) -> Category:
    return Category(name=name, pass_condition="x", sources=["Standard.pdf"])


def test_same_meaning_merges_into_one_condition_with_every_source_and_nothing_is_lost() -> None:
    client = FakeConditionsClient(
        ANSWERS, merge={"Traceable": [("Traced to its source", [TRACE_A, TRACE_B]), ("Linked to its test", [TRACE_C])]}
    )
    statements = _statements(client)
    [learned], conflicts, ok = learn_conditions([_category("Traceable")], statements, client)
    assert ok and conflicts == [] and learned.unplaced == []
    texts = {c.text: c for c in learned.conditions}
    assert set(texts) == {"Traced to its source", "Linked to its test"}
    assert sorted(q.source for q in texts["Traced to its source"].quotes) == ["Standard.pdf", "Training.pptx"]
    assert texts["Linked to its test"].origin == "rule" and texts["Traced to its source"].origin == "condition"


def test_a_condition_citing_no_real_sentence_is_dropped() -> None:
    client = FakeConditionsClient(ANSWERS, merge={"Traceable": [("Invented", ["not a sentence"])]})
    [learned], _, _ = learn_conditions([_category("Traceable")], _statements(client), client)
    assert learned.conditions == []  # nothing it placed: each sentence is listed as not graded, never a condition by itself
    assert sorted(u.quote for u in learned.unplaced) == sorted([TRACE_A, TRACE_B, TRACE_C])


def test_one_sentence_needs_no_model_call() -> None:
    client = FakeConditionsClient(ANSWERS)
    [learned], _, _ = learn_conditions([_category("Verifiable")], _statements(client), client)
    assert client.synthesis_calls == [] and [c.text for c in learned.conditions] == [VERIF_A]


def test_a_failed_merge_keeps_every_sentence_as_its_own_condition_and_reports_it() -> None:
    client = FakeConditionsClient(ANSWERS, fail_synthesis=True)
    [learned], _, ok = learn_conditions([_category("Traceable")], _statements(client), client)
    assert not ok and {c.text for c in learned.conditions} == {TRACE_A, TRACE_B, TRACE_C}


def test_contradicting_conditions_become_a_conflict_for_an_admin() -> None:
    client = FakeConditionsClient(
        ANSWERS,
        merge={"Traceable": [("A", [TRACE_A]), ("B", [TRACE_B]), ("C", [TRACE_C])]},
        contradictions={"Traceable": [[0, 1]]},
    )
    _, conflicts, _ = learn_conditions([_category("Traceable")], _statements(client), client)
    [conflict] = conflicts
    assert conflict.kind == "contradiction" and conflict.key == "Traceable"
    assert [v.text for v in conflict.variants] == ["A", "B"]


def test_unchanged_sentences_reuse_the_previous_conditions_without_a_call() -> None:
    client = FakeConditionsClient(ANSWERS, merge={"Traceable": [("Traced", [TRACE_A, TRACE_B, TRACE_C])]})
    statements = _statements(client)
    [first], _, _ = learn_conditions([_category("Traceable")], statements, client)
    previous = KbProfile(version="v", built_with="m", categories=[first])
    again = FakeConditionsClient(ANSWERS)
    [second], _, _ = learn_conditions([_category("Traceable")], statements, again, previous=previous)
    assert again.synthesis_calls == [] and second.conditions == first.conditions


def test_condition_ids_are_stable() -> None:
    client = FakeConditionsClient(ANSWERS)
    [a], _, _ = learn_conditions([_category("Traceable")], _statements(client), client)
    [b], _, _ = learn_conditions([_category("Traceable")], _statements(FakeConditionsClient(ANSWERS)), FakeConditionsClient(ANSWERS))
    assert [c.id for c in a.conditions] == [c.id for c in b.conditions]
    assert len({c.id for c in a.conditions}) == len(a.conditions)


# --- the profile build --------------------------------------------------------------------------------------------------------------


class _BuildClient(FakeConditionsClient):
    """Adds the profile's own map step: each document states the two categories."""

    def judge_kb_document_relevance(self, name, excerpt, user_id=None):
        return {"relevant": True, "reason": ""}

    def extract_kb_document_profile(self, name, window_text, user_id=None):
        return {
            "categories": [
                {"name": "Traceable", "pass_condition": "Linked to source"},
                {"name": "Verifiable", "pass_condition": "Can be tested"},
            ],
            "type_definitions": [],
            "rules": [],
            "glossary": [],
        }


def test_the_build_gives_every_category_its_conditions_and_lists_what_is_not_graded() -> None:
    answers = {**ANSWERS, VERIF_A: ("Verifiable", "condition")}
    client = _BuildClient(answers, merge={"Traceable": [("Traced to its source", [TRACE_A, TRACE_B])]})
    profile = build_profile(DOCS, client, model="m")
    by_name = {c.name: c for c in profile.categories}
    assert {c.text for c in by_name["Traceable"].conditions} == {"Traced to its source"}
    assert [c.text for c in by_name["Verifiable"].conditions] == [VERIF_A]
    assert sorted((u.quote, u.source) for u in profile.ungraded) == sorted([(NOT_GRADED, "Standard.pdf"), (TRACE_C, "Training.pptx")])
    assert not profile.degraded


def test_a_client_without_the_condition_steps_builds_as_before() -> None:
    from tests.test_kb_profile import DOCS as OLD_DOCS
    from tests.test_kb_profile import FakeProfileClient

    profile = build_profile(OLD_DOCS, FakeProfileClient(), model="m")
    assert profile.categories and all(c.conditions == [] for c in profile.categories)
    assert profile.ungraded == [] and not profile.degraded


def test_the_statement_cache_survives_the_next_build() -> None:
    cache = InMemoryProfileStore().document_cache("u")
    build_profile(DOCS, _BuildClient(ANSWERS), model="m", cache=cache)
    again = _BuildClient(ANSWERS)
    build_profile(DOCS, again, model="m", cache=cache)
    assert again.classify_calls == 0


def test_a_change_to_a_condition_prompt_makes_a_stored_profile_stale(monkeypatch) -> None:
    from app.kb import profile as profile_module

    base = build_version()
    real = profile_module.load_prompt
    for changed in ("classify_kb_statements", "synthesize_category_conditions", "verify_category_conditions"):
        monkeypatch.setattr(
            profile_module,
            "load_prompt",
            lambda n, *a, _c=changed, **k: real(n, *a, **k) + (" changed" if n == _c else ""),
        )
        assert build_version() != base, changed
