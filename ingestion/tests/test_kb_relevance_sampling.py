"""KB relevance (owner finding 2026-12-15): a Hebrew deck about requirement classification was judged on its title and agenda slides only,
and dropped with no way back. The judgment now reads samples from across the whole document, and a user can use a file anyway."""

from __future__ import annotations

from unittest.mock import patch

from fastapi.testclient import TestClient

from app.kb.profile import (
    RELEVANCE_EXCERPT_CHARS,
    InMemoryProfileStore,
    build_profile,
    ensure_profile,
    profile_version,
    relevance_excerpt,
)
from app.main import app
from app.prompts import load_prompt
from tests.test_kb_profile import DOCS, FakeProfileClient, _Kb


def test_a_short_document_is_read_whole() -> None:
    assert relevance_excerpt("short text") == "short text"


def test_a_long_document_is_sampled_from_start_to_end_within_the_budget() -> None:
    text = "".join(f"<{i:04d}>" for i in range(3000))  # 18,000 characters, each position recognisable
    excerpt = relevance_excerpt(text)

    assert len(excerpt) <= RELEVANCE_EXCERPT_CHARS
    assert excerpt.startswith(text[:700])
    assert excerpt.count("[…]") == 4
    last = excerpt.split("[…]")[-1]
    assert text.index(last.strip()) > len(text) * 0.9  # the last sample is from the end of the document
    assert relevance_excerpt(text) == excerpt  # deterministic


def test_the_prompt_names_classification_and_requirement_flow_as_relevant_in_any_language() -> None:
    prompt = load_prompt("kb_document_relevance")
    assert "functional" in prompt and "system, subsystem, software" in prompt and "any language" in prompt


DECK = {"Classes.pptx": "IRRELEVANT\nCAT: Classified | Each requirement has a class", **DOCS}


def test_a_file_used_anyway_is_read_without_the_relevance_judgment() -> None:
    client = FakeProfileClient()
    profile = build_profile(DECK, client, model="m1", use_anyway=frozenset({"Classes.pptx"}))

    status = next(d for d in profile.docs if d.file == "Classes.pptx")
    assert status.status == "contributed" and status.used_anyway
    assert "Classes.pptx" not in client.relevance_calls
    assert any(c.name == "Classified" for c in profile.categories)


def test_using_a_file_anyway_or_taking_it_back_changes_the_profile_version_and_is_judged_again() -> None:
    store = InMemoryProfileStore()
    kb = _Kb(DECK)
    first = ensure_profile("u1", kb, store, FakeProfileClient(), model="m1")
    assert next(d for d in first.docs if d.file == "Classes.pptx").status == "not_relevant"

    store.put_relevance_overrides("u1", frozenset({"Classes.pptx"}))
    used = ensure_profile("u1", kb, store, FakeProfileClient(), model="m1")
    assert used.version != first.version
    assert next(d for d in used.docs if d.file == "Classes.pptx").status == "contributed"

    store.put_relevance_overrides("u1", frozenset())
    client = FakeProfileClient()
    back = ensure_profile("u1", kb, store, client, model="m1")
    assert "Classes.pptx" in client.relevance_calls  # what was read only by choice is judged now, not served from the cache
    assert next(d for d in back.docs if d.file == "Classes.pptx").status == "not_relevant"
    assert profile_version(DECK, "m1", frozenset({"Gone.pptx"})) == profile_version(DECK, "m1")


def test_the_endpoint_stores_the_choice_for_a_file_of_the_knowledge_base_only() -> None:
    store = InMemoryProfileStore()
    with patch("app.main._kb_profile_store", store), patch("app.main._kb_vector_store", _Kb(DECK)):
        http = TestClient(app)
        ok = http.put("/kb/relevance-override", json={"user_id": "u1", "file": "Classes.pptx", "use": True})
        assert ok.status_code == 200 and ok.json() == {"useAnyway": ["Classes.pptx"]}
        assert http.put("/kb/relevance-override", json={"user_id": "u1", "file": "Nope.pptx", "use": True}).status_code == 404
        assert http.put("/kb/relevance-override", json={"user_id": "u1", "file": " ", "use": True}).status_code == 400
        undo = http.put("/kb/relevance-override", json={"user_id": "u1", "file": "Classes.pptx", "use": False})
        assert undo.json() == {"useAnyway": []}
