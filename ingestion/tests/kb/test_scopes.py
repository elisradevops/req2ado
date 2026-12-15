"""The organisation's knowledge base merged with a user's own: the organisation wins, and every override is reported (app.kb.scopes)."""

from app.kb.profile import (
    Category,
    GlossaryTerm,
    KbProfile,
    Rule,
    StandardRequirement,
    TypeDefinition,
)
from app.kb.rubric import RubricOverrides, RubricPin
from app.kb.scopes import is_org_scope, merge_profiles


def cat(name: str, condition: str, merged_from: list[str] | None = None) -> Category:
    return Category(name=name, pass_condition=condition, sources=["a.docx"], merged_from=merged_from or [name])


def profile(version: str, **parts) -> KbProfile:
    return KbProfile(version=version, built_with="m", **parts)


def names(p: KbProfile) -> list[str]:
    return [c.name for c in p.categories]


def test_without_a_personal_kb_the_rubric_is_the_organisations_and_nothing_conflicts() -> None:
    org = profile("o1", categories=[cat("Testable", "Has a measurable pass/fail criterion")])
    merged, conflicts = merge_profiles(org, None, None, None)
    assert names(merged) == ["Testable"] and conflicts == []
    assert merged.source == "kb"


def test_personal_categories_are_added_after_the_organisations() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", categories=[cat("Traceable", "cites its source")])
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert names(merged) == ["Testable", "Traceable"] and conflicts == []


def test_a_personal_category_with_the_organisations_name_is_overridden_and_reported() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", categories=[cat("testable", "has a test case")])
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert [(c.name, c.pass_condition) for c in merged.categories] == [("Testable", "measurable")]
    assert [(c.kind, c.name, c.personal, c.organisation) for c in conflicts] == [
        ("category", "testable", "has a test case", "measurable")
    ]


def test_a_personal_category_matching_an_organisation_wording_merged_into_another_name_is_overridden() -> None:
    org = profile("o1", categories=[cat("Verifiable", "measurable", merged_from=["Verifiable", "Testable"])])
    personal = profile("p1", categories=[cat("Testable", "has a test case")])
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert names(merged) == ["Verifiable"] and [c.kind for c in conflicts] == ["category"]


def test_the_same_category_said_the_same_way_is_not_a_conflict() -> None:
    org = profile("o1", categories=[cat("Testable", "Measurable  result")])
    personal = profile("p1", categories=[cat("Testable", "measurable result")])
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert names(merged) == ["Testable"] and conflicts == []


def test_a_personal_pin_on_an_organisation_category_is_ignored_and_reported() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    pins = RubricOverrides(pinned=[RubricPin(name="Testable", pass_condition="mine")])
    merged, conflicts = merge_profiles(org, None, None, pins)
    assert merged.categories[0].pass_condition == "measurable"
    assert [(c.kind, c.personal, c.organisation) for c in conflicts] == [("pinned", "mine", "measurable")]


def test_a_personal_removal_of_an_organisation_category_is_ignored_and_reported() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    merged, conflicts = merge_profiles(org, None, None, RubricOverrides(removed=["Testable"]))
    assert names(merged) == ["Testable"]
    assert [(c.kind, c.name) for c in conflicts] == [("removed", "Testable")]


def test_personal_pins_and_removals_on_the_users_own_categories_still_apply() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", categories=[cat("Traceable", "cites"), cat("Short", "under 40 words")])
    overrides = RubricOverrides(
        pinned=[RubricPin(name="Traceable", pass_condition="cites its section"), RubricPin(name="Atomic", pass_condition="one thing")],
        removed=["Short"],
    )
    merged, conflicts = merge_profiles(org, None, personal, overrides)
    assert [(c.name, c.pass_condition) for c in merged.categories] == [
        ("Testable", "measurable"),
        ("Traceable", "cites its section"),
        ("Atomic", "one thing"),
    ]
    assert conflicts == []


def test_the_organisations_own_pins_and_removals_apply_first() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable"), cat("Short", "brief")])
    org_overrides = RubricOverrides(pinned=[RubricPin(name="Testable", pass_condition="org pinned")], removed=["Short"])
    merged, _ = merge_profiles(org, org_overrides, None, None)
    assert [(c.name, c.pass_condition) for c in merged.categories] == [("Testable", "org pinned")]


def test_type_definitions_glossary_and_obligation_forms_follow_the_organisation_and_report_differences() -> None:
    org = profile(
        "o1",
        categories=[cat("Testable", "measurable")],
        type_definitions=[TypeDefinition(item_type="feature", text="A deliverable capability", sources=["o"])],
        glossary=[GlossaryTerm(term="LRU", definition="Line replaceable unit", sources=["o"])],
        obligation_forms=[Rule(text="shall", sources=["o"])],
    )
    personal = profile(
        "p1",
        type_definitions=[
            TypeDefinition(item_type="feature", text="A group of requirements", sources=["p"]),
            TypeDefinition(item_type="epic", text="A program goal", sources=["p"]),
        ],
        glossary=[
            GlossaryTerm(term="lru", definition="Least recently used", sources=["p"]),
            GlossaryTerm(term="BIT", definition="Built-in test", sources=["p"]),
        ],
        obligation_forms=[Rule(text="must", sources=["p"])],
    )
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert [(d.item_type, d.text) for d in merged.type_definitions] == [
        ("feature", "A deliverable capability"),
        ("epic", "A program goal"),
    ]
    assert [(t.term, t.definition) for t in merged.glossary] == [("LRU", "Line replaceable unit"), ("BIT", "Built-in test")]
    assert [r.text for r in merged.obligation_forms] == ["shall"]
    assert sorted(c.kind for c in conflicts) == ["glossary", "obligation_form", "type_definition"]


def test_the_users_obligation_forms_hold_when_the_organisation_states_none() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", obligation_forms=[Rule(text="must", sources=["p"])])
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert [r.text for r in merged.obligation_forms] == ["must"] and conflicts == []


def test_rules_and_standard_requirements_are_combined_without_repeats() -> None:
    org = profile(
        "o1",
        rules=[Rule(text="One requirement per item", sources=["o"])],
        standard_requires=[StandardRequirement(name="rationale", quote="state why")],
    )
    personal = profile(
        "p1",
        rules=[Rule(text="one requirement per item.", sources=["p"]), Rule(text="Use SI units", sources=["p"])],
        standard_requires=[
            StandardRequirement(name="rationale", quote="give a reason"),
            StandardRequirement(name="active_voice", quote="active voice"),
        ],
    )
    merged, conflicts = merge_profiles(org, None, personal, None)
    assert [r.text for r in merged.rules] == ["One requirement per item", "Use SI units"]
    assert [r.name for r in merged.standard_requires] == ["rationale", "active_voice"]
    assert conflicts == []


def test_the_version_changes_with_either_side_and_with_the_users_pins() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", categories=[cat("Traceable", "cites")])
    base = merge_profiles(org, None, personal, None)[0].version
    assert merge_profiles(profile("o2", categories=org.categories), None, personal, None)[0].version != base
    assert merge_profiles(org, None, profile("p2", categories=personal.categories), None)[0].version != base
    pinned = RubricOverrides(pinned=[RubricPin(name="Traceable", pass_condition="x")])
    assert merge_profiles(org, None, personal, pinned)[0].version != base
    assert merge_profiles(org, None, personal, None)[0].version == base


def test_a_degraded_side_makes_the_merge_degraded() -> None:
    org = profile("o1", categories=[cat("Testable", "measurable")])
    personal = profile("p1", categories=[cat("Traceable", "cites")]).model_copy(update={"degraded": True})
    assert merge_profiles(org, None, personal, None)[0].degraded is True
    assert merge_profiles(org, None, None, None)[0].degraded is False


def test_only_org_prefixed_scopes_are_the_organisations() -> None:
    assert is_org_scope("org:abc") and not is_org_scope("user-1") and not is_org_scope(None) and not is_org_scope("")


class FakeStore:
    """Two knowledge bases by key: {key: {source_file: [(distance, text)]}}, plus always-include names and checklists."""

    def __init__(self, docs: dict[str, dict[str, list[tuple[float, str]]]], always: dict[str, list[str]] | None = None) -> None:
        self.docs = docs
        self.always = always or {}

    def query(self, key, embedding, top_k):
        hits = [
            {"text": text, "distance": distance, "source_file": name}
            for name, chunks in self.docs.get(key, {}).items()
            for distance, text in chunks
        ]
        return sorted(hits, key=lambda h: h["distance"])[:top_k]

    def list_documents(self, key):
        return sorted(self.docs.get(key, {}))

    def list_always_include_documents(self, key):
        return self.always.get(key, [])

    def get_document(self, key, name):
        chunks = self.docs.get(key, {}).get(name)
        return (" ".join(t for _, t in chunks), False) if chunks else (None, False)

    def get_quality_checklist(self, key, name):
        return [f"{key}:{name}"] if name in self.docs.get(key, {}) else None

    def get_quality_checklist_definitions(self, key, name):
        return {"k": key} if name in self.docs.get(key, {}) else None


class FakeEmbed:
    def __init__(self) -> None:
        self.users: list[str | None] = []

    def embed(self, texts, user_id=None):
        self.users.append(user_id)
        return [[0.0] for _ in texts]


def two_kbs() -> FakeStore:
    return FakeStore(
        {
            "u1": {"mine.docx": [(0.2, "my rule"), (0.5, "my other rule")]},
            "org:x": {"standard.docx": [(0.1, "org rule"), (0.6, "org other rule")]},
            "u2": {"theirs.docx": [(0.05, "not mine")]},
        },
        always={"org:x": ["standard.docx"]},
    )


def test_the_reader_queries_both_knowledge_bases_nearest_first_and_marks_each_hit() -> None:
    from app.kb.scopes import TwoScopeKbReader

    hits = TwoScopeKbReader(two_kbs(), "org:x").query("u1", [0.0], 3)
    assert [(h["text"], h["scope"]) for h in hits] == [
        ("org rule", "organisation"),
        ("my rule", "personal"),
        ("my other rule", "personal"),
    ]


def test_another_users_knowledge_base_is_never_read() -> None:
    from app.kb.scopes import TwoScopeKbReader

    reader = TwoScopeKbReader(two_kbs(), "org:x")
    assert "not mine" not in [h["text"] for h in reader.query("u1", [0.0], 10)]
    assert reader.list_documents("u1") == ["mine.docx", "standard.docx"]


def test_documents_and_checklists_are_read_from_the_knowledge_base_that_holds_them() -> None:
    from app.kb.scopes import TwoScopeKbReader

    reader = TwoScopeKbReader(two_kbs(), "org:x")
    assert reader.get_document("u1", "standard.docx")[0] == "org rule org other rule"
    assert reader.get_quality_checklist("u1", "standard.docx") == ["org:x:standard.docx"]
    assert reader.get_quality_checklist_definitions("u1", "mine.docx") == {"k": "u1"}
    assert reader.scope_of("u1", "mine.docx") == "personal" and reader.scope_of("u1", "none.docx") is None
    assert reader.list_always_include_documents("u1") == ["standard.docx"]


def test_retrieval_over_both_says_where_each_citation_came_from_and_embeds_as_the_user() -> None:
    from app.kb.retrieval import fetch_always_include_context, retrieve_context
    from app.kb.scopes import TwoScopeKbReader

    reader = TwoScopeKbReader(two_kbs(), "org:x")
    embed = FakeEmbed()
    context, citations = retrieve_context("u1", "q", embed, reader, top_k=2)
    assert embed.users == ["u1"]
    assert [(c["source_file"], c["scope"]) for c in citations] == [("standard.docx", "organisation"), ("mine.docx", "personal")]
    assert context == "org rule\n\nmy rule"
    _, always = fetch_always_include_context("u1", reader)
    assert [(c["source_file"], c["scope"]) for c in always] == [("standard.docx", "organisation")]


def test_retrieval_over_one_knowledge_base_has_no_scope_on_its_citations() -> None:
    from app.kb.retrieval import retrieve_context

    _, citations = retrieve_context("u1", "q", FakeEmbed(), two_kbs(), top_k=2)
    assert citations and all("scope" not in c for c in citations)


def kbs_with_the_same_file_in_both() -> FakeStore:
    store = two_kbs()
    store.docs["u1"]["standard.docx"] = [(0.05, "my old copy of the standard")]
    store.always["u1"] = ["standard.docx"]
    return store


def test_a_file_in_both_knowledge_bases_is_read_from_the_organisations() -> None:
    from app.kb.scopes import TwoScopeKbReader

    reader = TwoScopeKbReader(kbs_with_the_same_file_in_both(), "org:x")
    assert reader.scope_of("u1", "standard.docx") == "organisation"
    assert reader.get_document("u1", "standard.docx")[0] == "org rule org other rule"
    assert reader.get_quality_checklist("u1", "standard.docx") == ["org:x:standard.docx"]
    assert "my old copy of the standard" not in [h["text"] for h in reader.query("u1", [0.0], 10)]
    assert reader.list_always_include_documents("u1") == ["standard.docx"]
    assert reader.list_documents("u1") == ["mine.docx", "standard.docx"]


def test_a_file_in_both_knowledge_bases_is_reported_as_a_conflict() -> None:
    from app.kb.scopes import KbConflict, TwoScopeKbReader

    assert TwoScopeKbReader(kbs_with_the_same_file_in_both(), "org:x").document_conflicts("u1") == [
        KbConflict(kind="document", name="standard.docx", personal="your copy", organisation="the organisation's copy")
    ]
    assert TwoScopeKbReader(two_kbs(), "org:x").document_conflicts("u1") == []
