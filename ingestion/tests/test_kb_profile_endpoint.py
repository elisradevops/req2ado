from unittest.mock import patch

from fastapi.testclient import TestClient

from app.kb.profile import InMemoryProfileStore
from app.main import app
from tests.test_kb_profile import DOCS, FakeProfileClient, _Kb

client = TestClient(app)


def _wire(kb_docs: dict[str, str]):
    store = InMemoryProfileStore()
    fake = FakeProfileClient()
    return (
        store,
        fake,
        [
            patch("app.main._kb_profile_store", store),
            patch("app.main._kb_vector_store", _Kb(kb_docs)),
            patch("app.main._make_profile_client", lambda model: fake),
        ],
    )


def test_building_returns_the_profile_and_a_second_call_does_not_rebuild() -> None:
    store, fake, patches = _wire(DOCS)
    for p in patches:
        p.start()
    try:
        first = client.post("/kb/profile", json={"user_id": "u1", "model": "m1"})
        assert first.status_code == 200, first.text
        body = first.json()
        assert body["docsInKb"] == 3 and body["docsContributing"] == 3 and body["builtWith"] == "m1"
        assert {c["name"].casefold() for c in body["profile"]["categories"]} == {
            "clear and unambiguous",
            "testable",
            "implementable",
        }

        calls = len(fake.extract_calls)
        again = client.post("/kb/profile", json={"user_id": "u1", "model": "m1"})
        assert again.json() == body and len(fake.extract_calls) == calls
        assert client.get("/kb/profile", params={"user_id": "u1"}).json() == body
    finally:
        for p in patches:
            p.stop()


def test_an_empty_knowledge_base_has_no_profile() -> None:
    _, _, patches = _wire({})
    for p in patches:
        p.start()
    try:
        assert client.post("/kb/profile", json={"user_id": "u1", "model": "m1"}).status_code == 404
        assert client.get("/kb/profile", params={"user_id": "u1"}).status_code == 404
    finally:
        for p in patches:
            p.stop()


def test_a_model_is_required() -> None:
    assert client.post("/kb/profile", json={"user_id": "u1"}).status_code == 422


def _built(kb_docs: dict[str, str]):
    """A profile built for u1 from `kb_docs`, with the patches still active (stop them in the caller)."""
    store, fake, patches = _wire(kb_docs)
    for p in patches:
        p.start()
    assert client.post("/kb/profile", json={"user_id": "u1", "model": "m1"}).status_code == 200
    return store, patches


def _outdated() -> bool:
    response = client.get("/kb/profile", params={"user_id": "u1"})
    assert response.status_code == 200, response.text
    return response.json()["outdated"]


def test_a_freshly_built_profile_is_not_outdated() -> None:
    _, patches = _built(dict(DOCS))
    try:
        assert _outdated() is False
        assert client.post("/kb/profile", json={"user_id": "u1", "model": "m1"}).json()["outdated"] is False
    finally:
        for p in patches:
            p.stop()


def test_the_profile_is_outdated_once_a_document_is_added_changed_or_removed() -> None:
    name = sorted(DOCS)[0]
    for change in ("add", "change", "remove"):
        docs = dict(DOCS)
        _, patches = _built(docs)
        try:
            if change == "add":
                docs["new-standard.docx"] = "Every requirement shall name its verification method."
            elif change == "change":
                docs[name] = docs[name] + " Each requirement shall be uniquely identified."
            else:
                del docs[name]
            assert _outdated() is True, change
        finally:
            for p in patches:
                p.stop()


def test_a_use_anyway_choice_made_after_the_build_makes_the_profile_outdated() -> None:
    store, patches = _built(dict(DOCS))
    try:
        store.put_relevance_overrides("u1", frozenset({sorted(DOCS)[0]}))
        assert _outdated() is True
    finally:
        for p in patches:
            p.stop()


def test_a_rebuild_makes_an_outdated_profile_current_again() -> None:
    docs = dict(DOCS)
    _, patches = _built(docs)
    try:
        docs["new-standard.docx"] = "Every requirement shall name its verification method."
        assert _outdated() is True
        assert client.post("/kb/profile", json={"user_id": "u1", "model": "m1"}).json()["outdated"] is False
        assert _outdated() is False
    finally:
        for p in patches:
            p.stop()
