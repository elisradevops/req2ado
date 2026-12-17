"""The organisation knowledge base in the routes and in a job's scoring (app.kb.scopes; owner decisions 2026-12-15): read beside the user's
own only when ORG_KB_ENABLED is on and the orchestrator names the organisation; stored under its scope; model calls as the acting user."""

import pytest
from fastapi.testclient import TestClient

from app import main
from app.canonical.model import Block, BlockKind, CanonicalDoc, Document, DocumentFormat, SourceRef
from app.kb.profile import Category, InMemoryProfileStore, KbProfile
from app.kb.rubric import RubricOverrides, RubricPin
from app.kb.scopes import TwoScopeKbReader
from app.workitem.model import WorkItemTree

ORG = "org:0123456789abcdef"
HEADERS = {"X-Req2Ado-User-Id": "u1", "X-Req2Ado-Kb-Org-Scope": ORG}
client = TestClient(main.app)


def cat(name: str, condition: str) -> Category:
    return Category(name=name, pass_condition=condition, sources=["a.docx"], merged_from=[name])


@pytest.fixture
def store(monkeypatch) -> InMemoryProfileStore:
    store = InMemoryProfileStore()
    store.put(ORG, KbProfile(version="o1", built_with="m", categories=[cat("Testable", "measurable")]))
    store.put("u1", KbProfile(version="p1", built_with="m", categories=[cat("testable", "has a test"), cat("Traceable", "cites")]))
    monkeypatch.setattr(main, "_kb_profile_store", store)
    monkeypatch.setattr(main.settings, "kb_profile_scoring", True)
    monkeypatch.setattr(main.settings, "org_kb_enabled", True)
    return store


def test_the_rubric_view_shows_the_organisations_categories_and_each_conflict(store) -> None:
    view = client.get("/kb/rubric", headers=HEADERS).json()
    (testable,) = view["organisation"]["categories"]
    assert (testable["name"], testable["passCondition"], testable["conditions"]) == ("Testable", "measurable", [])
    assert "weight" not in testable
    assert [c["name"] for c in view["categories"]] == ["testable", "Traceable"]
    assert view["conflicts"] == [
        {"kind": "category", "name": "testable", "personal": "has a test", "organisation": "measurable"}
    ]


def test_without_the_header_or_with_the_switch_off_the_rubric_view_is_the_users_own(store, monkeypatch) -> None:
    plain = client.get("/kb/rubric", headers={"X-Req2Ado-User-Id": "u1"}).json()
    assert "organisation" not in plain and "conflicts" not in plain
    monkeypatch.setattr(main.settings, "org_kb_enabled", False)
    assert client.get("/kb/rubric", headers=HEADERS).json() == plain


def test_a_header_that_is_not_an_organisation_scope_is_ignored(store) -> None:
    view = client.get("/kb/rubric", headers={"X-Req2Ado-User-Id": "u1", "X-Req2Ado-Kb-Org-Scope": "u2"}).json()
    assert "organisation" not in view


def test_a_pin_on_an_organisation_category_is_kept_but_reported_not_applied(store) -> None:
    body = {"user_id": "u1", "pinned": [{"name": "Testable", "passCondition": "mine"}], "removed": []}
    view = client.put("/kb/rubric", json=body, headers={"X-Req2Ado-Kb-Org-Scope": ORG}).json()
    assert store.get_overrides("u1").pinned == [RubricPin(name="Testable", pass_condition="mine")]
    assert {"kind": "pinned", "name": "Testable", "personal": "mine", "organisation": "measurable"} in view["conflicts"]
    assert "mine" not in [c["passCondition"] for c in view["categories"]]


def test_beside_the_organisations_rubric_the_user_may_remove_all_of_their_own(store) -> None:
    body = {"user_id": "u1", "pinned": [], "removed": ["testable", "Traceable"]}
    assert client.put("/kb/rubric", json=body, headers={"X-Req2Ado-Kb-Org-Scope": ORG}).status_code == 200
    assert client.put("/kb/rubric", json=body).status_code == 400  # alone, a rubric keeps a category, as before


def test_a_job_is_scored_with_the_merged_rubric_and_reads_both_knowledge_bases(store, monkeypatch) -> None:
    seen: dict = {}

    def build(*_a, **kwargs):
        seen.update(kwargs)
        return WorkItemTree()

    monkeypatch.setattr(main, "build_survey_tree", build)
    monkeypatch.setattr(main, "_get_criteria_retriever", lambda user_id: None)
    monkeypatch.setattr(main, "ensure_profile", lambda user_id, *a, **k: store.get(user_id))
    report: dict = {}
    tree = main._build_survey_tree_with_scoring(_doc(), None, "u1", None, None, "m", None, report, org_scope=ORG)
    assert [c.name for c in seen["kb_profile"].categories] == ["Testable", "Traceable"]
    assert isinstance(seen["vector_store"], TwoScopeKbReader)
    [warning] = tree.warnings
    assert warning.kind == "kb_conflicts_with_organisation"
    assert warning.raw == "1 of your knowledge-base entries was overridden by the organisation's."
    assert warning.detail["conflicts"][0]["organisation"] == "measurable"
    assert report["version"] == seen["kb_profile"].version


def test_a_job_without_the_organisation_is_scored_exactly_as_before(store, monkeypatch) -> None:
    seen: dict = {}
    monkeypatch.setattr(main, "build_survey_tree", lambda *a, **k: seen.update(k) or WorkItemTree())
    monkeypatch.setattr(main, "_get_criteria_retriever", lambda user_id: None)
    monkeypatch.setattr(main, "ensure_profile", lambda user_id, *a, **k: store.get(user_id))
    tree = main._build_survey_tree_with_scoring(_doc(), None, "u1", None, None, "m", None, {})
    assert [c.name for c in seen["kb_profile"].categories] == ["testable", "Traceable"]
    assert seen["vector_store"] is main._kb_vector_store and tree.warnings == []


def test_the_organisations_profile_is_never_built_by_a_job(store, monkeypatch) -> None:
    built: list[str] = []
    monkeypatch.setattr(main, "ensure_profile", lambda user_id, *a, **k: built.append(user_id) or store.get(user_id))
    main._profile_for_job("u1", "m", ORG, [])
    assert built == ["u1"]


def test_the_organisations_administrator_pins_apply_to_everyone(store) -> None:
    store.put_overrides(ORG, RubricOverrides(pinned=[RubricPin(name="Testable", pass_condition="org pinned")]))
    rubric = main._stored_profile_or_none("u1", ORG)
    assert rubric.categories[0].pass_condition == "org pinned"


def test_the_cache_scope_version_follows_the_organisations_rubric(store, monkeypatch) -> None:
    monkeypatch.setattr(main, "_ingestion_version", lambda: None)
    before = client.get("/cache-scope", headers=HEADERS).json()["profile"]
    alone = client.get("/cache-scope", headers={"X-Req2Ado-User-Id": "u1"}).json()["profile"]
    store.put(ORG, KbProfile(version="o2", built_with="m", categories=[cat("Testable", "measurable")]))
    assert client.get("/cache-scope", headers=HEADERS).json()["profile"] not in (before, alone)


class _Embed:
    def __init__(self) -> None:
        self.users: list = []

    def embed(self, texts, user_id=None):
        self.users.append(user_id)
        return [[0.0] for _ in texts]


def test_an_organisation_ingest_is_stored_under_its_scope_and_embedded_as_the_administrator(monkeypatch) -> None:
    monkeypatch.setattr(main.settings, "org_kb_enabled", True)
    embed = _Embed()
    monkeypatch.setattr(main, "_embed_client", embed)
    monkeypatch.setattr(main, "_checklist_client", None)
    calls: list = []

    def ingest(name, item_id, url, doc_type, storage_key, graph, embed_client, store, **kwargs):
        calls.append(storage_key)
        embed_client.embed(["chunk"], user_id=storage_key)
        return main.IngestResult(document_name=name, driveitem_id=item_id, mime_type=None, size_bytes=1, chunks_stored=1, skipped_unchanged=False)

    monkeypatch.setattr(main, "ingest_folder_child", ingest)
    body = {"name": "std.docx", "item_id": "i1", "download_url": "https://x", "user_id": "admin", "graph_token": "t"}
    assert client.post("/kb/ingest-item", json={**body, "kb_scope": ORG}).status_code == 200
    assert client.post("/kb/ingest-item", json=body).status_code == 200
    assert calls == [ORG, "admin"] and embed.users == ["admin", "admin"]


def test_an_organisation_ingest_is_refused_when_switched_off_or_not_an_organisation(monkeypatch) -> None:
    body = {"name": "std.docx", "item_id": "i1", "download_url": "https://x", "user_id": "admin", "graph_token": "t"}
    monkeypatch.setattr(main.settings, "org_kb_enabled", False)
    assert client.post("/kb/ingest-item", json={**body, "kb_scope": ORG}).status_code == 409
    monkeypatch.setattr(main.settings, "org_kb_enabled", True)
    assert client.post("/kb/ingest-item", json={**body, "kb_scope": "u2"}).status_code == 400


def test_the_organisations_profile_is_built_with_the_administrators_model_connection(monkeypatch) -> None:
    monkeypatch.setattr(main.settings, "org_kb_enabled", True)
    seen: dict = {}

    class Client:
        def extract_kb_document_profile(self, name, text, user_id=None):
            seen["user"] = user_id

    def ensure(key, kb, store, client, **kwargs):
        seen["key"] = key
        client.extract_kb_document_profile("a", "b", user_id=key)
        return KbProfile(version="o1", built_with="m", categories=[cat("Testable", "measurable")])

    monkeypatch.setattr(main, "_make_profile_client", lambda model: Client())
    monkeypatch.setattr(main, "ensure_profile", ensure)
    assert client.post("/kb/profile", json={"user_id": "admin", "model": "m", "kb_scope": ORG}).status_code == 200
    assert seen == {"key": ORG, "user": "admin"}


def _doc() -> CanonicalDoc:
    ref = SourceRef(document_path="x.txt", start_offset=0, end_offset=10)
    return CanonicalDoc(
        document=Document(path="x.txt", format=DocumentFormat.TXT, sha256="h"),
        blocks=[Block(id="b0", kind=BlockKind.PARAGRAPH, text="The receiver shall do a thing.", source_ref=ref)],
    )


class _Lists:
    """A vector store that only lists documents: the user and the organisation both hold standard.docx."""

    def list_documents(self, key):
        return {"u1": ["standard.docx", "mine.docx"], ORG: ["standard.docx"]}.get(key, [])


DOCUMENT_CONFLICT = {
    "kind": "document",
    "name": "standard.docx",
    "personal": "your copy",
    "organisation": "the organisation's copy",
}


def test_a_file_in_both_knowledge_bases_is_a_conflict_on_the_rubric_view(store, monkeypatch) -> None:
    monkeypatch.setattr(main, "_kb_vector_store", _Lists())
    assert DOCUMENT_CONFLICT in client.get("/kb/rubric", headers=HEADERS).json()["conflicts"]
    # Also before the organisation has a rubric of its own.
    store.put(ORG, KbProfile(version="o0", built_with="m"))
    assert client.get("/kb/rubric", headers=HEADERS).json()["conflicts"] == [DOCUMENT_CONFLICT]


def test_a_file_in_both_knowledge_bases_is_a_conflict_on_the_job(store, monkeypatch) -> None:
    monkeypatch.setattr(main, "_kb_vector_store", _Lists())
    monkeypatch.setattr(main, "build_survey_tree", lambda *a, **k: WorkItemTree())
    monkeypatch.setattr(main, "_get_criteria_retriever", lambda user_id: None)
    monkeypatch.setattr(main, "ensure_profile", lambda user_id, *a, **k: store.get(user_id))
    tree = main._build_survey_tree_with_scoring(_doc(), None, "u1", None, None, "m", None, {}, org_scope=ORG)
    [warning] = tree.warnings
    assert warning.raw == "2 of your knowledge-base entries were overridden by the organisation's."
    assert DOCUMENT_CONFLICT in warning.detail["conflicts"]
