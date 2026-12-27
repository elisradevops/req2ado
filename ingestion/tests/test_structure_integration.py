"""SSE in the job pipeline, offline: the reading session, both modes building from one reading, the canonical guard, the
written text, the Azure DevOps projection, model qualification and the HTTP routes. Synthetic documents and an in-memory Redis only."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app.main as main
from app.config import settings
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.tree_builder import build_baseline_tree
from app.structure import engine as E
from app.structure import integration as I
from app.structure.reading_session import (
    SCHEMA_VERSION,
    ReadingSessionError,
    ReadingSessionStore,
    engine_version,
)
from app.workitem.model import WarningKind, WorkItemType
from experiments.structure_eval import docs as D
from experiments.structure_eval.run import load, oracle_ask, truth_of

DATA = Path(__file__).resolve().parents[1] / "experiments" / "structure_eval" / "data"


class FakeRedis:
    """get / set (ex, nx) / delete, as the store uses them. `expire_all` plays the time-to-live running out."""

    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def get(self, key: str):  # noqa: ANN201
        return self.data.get(key)

    def set(self, key: str, value: str, ex: int | None = None, nx: bool = False):  # noqa: ANN201, ARG002
        if nx and key in self.data:
            return None
        self.data[key] = value
        return True

    def delete(self, *keys: str) -> int:
        return sum(1 for key in keys if self.data.pop(key, None) is not None)

    def expire_all(self) -> None:
        self.data.clear()


def _doc_and_contract(name: str):  # noqa: ANN202
    path = DATA / {**D.FILES, **D.LARGE}[name]
    doc = load(path)
    units = E.units_of(doc)
    return doc, E.read_structure(units, oracle_ask(units, truth_of(name))).contract()


@pytest.fixture
def engine_on(monkeypatch):  # noqa: ANN001, ANN201
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", True)


# -- the reading session ------------------------------------------------------------------------------------------------------------


def _store() -> tuple[ReadingSessionStore, FakeRedis]:
    redis = FakeRedis()
    return ReadingSessionStore(redis, 3600), redis


def test_a_job_takes_exactly_the_reading_its_preview_made() -> None:
    store, _ = _store()
    contract = {"sections": [], "requirements": [{"key": "r", "statement": "x"}]}
    session_id, _ = store.create("user-a", "sha-1", "model-1", contract)
    claimed = store.claim(session_id, "user-a", "sha-1", "model-1", "job-1")
    assert claimed.contract == contract and claimed.engine_version == engine_version() and claimed.schema_version == SCHEMA_VERSION


def test_another_user_cannot_take_or_even_see_a_reading() -> None:
    store, _ = _store()
    session_id, _ = store.create("user-a", "sha-1", "model-1", {})
    with pytest.raises(ReadingSessionError) as failed:
        store.claim(session_id, "user-b", "sha-1", "model-1", "job-1")
    assert failed.value.code == "expired"  # indistinguishable from a session that never existed


@pytest.mark.parametrize(("sha", "model", "field"), [("sha-2", "model-1", "file_sha256"), ("sha-1", "model-2", "model")])
def test_a_reading_is_never_used_for_another_file_or_model(sha: str, model: str, field: str) -> None:
    store, _ = _store()
    session_id, _ = store.create("user-a", "sha-1", "model-1", {})
    with pytest.raises(ReadingSessionError) as failed:
        store.claim(session_id, "user-a", sha, model, "job-1")
    assert (failed.value.code, failed.value.field) == ("mismatch", field)


def test_a_retried_submit_gets_the_same_reading_and_a_second_job_is_refused() -> None:
    store, _ = _store()
    session_id, _ = store.create("user-a", "sha-1", "model-1", {"k": 1})
    store.claim(session_id, "user-a", "sha-1", "model-1", "job-1")
    assert store.claim(session_id, "user-a", "sha-1", "model-1", "job-1").contract == {"k": 1}
    with pytest.raises(ReadingSessionError) as failed:
        store.claim(session_id, "user-a", "sha-1", "model-1", "job-2")
    assert (failed.value.code, failed.value.job_id) == ("claimed", "job-1")


def test_a_failed_job_creation_releases_the_reading_for_the_next_submit() -> None:
    store, _ = _store()
    session_id, _ = store.create("user-a", "sha-1", "model-1", {})
    store.claim(session_id, "user-a", "sha-1", "model-1", "job-1")
    store.release(session_id, "user-a", "job-1")
    assert store.claim(session_id, "user-a", "sha-1", "model-1", "job-2")


def test_the_temporary_copy_is_deleted_only_once_the_job_owns_it() -> None:
    store, redis = _store()
    session_id, _ = store.create("user-a", "sha-1", "model-1", {})
    with pytest.raises(ReadingSessionError):
        store.complete(session_id, "user-a", "job-1")  # never claimed: nothing transferred, nothing deleted
    assert redis.data
    store.claim(session_id, "user-a", "sha-1", "model-1", "job-1")
    store.complete(session_id, "user-a", "job-1")
    assert redis.data == {}
    with pytest.raises(ReadingSessionError) as failed:
        store.claim(session_id, "user-a", "sha-1", "model-1", "job-1")
    assert failed.value.code == "expired"  # a repeated submit after the transfer is told to read again


def test_cancel_deletes_and_an_expired_reading_asks_for_a_new_one() -> None:
    store, redis = _store()
    first, _ = store.create("user-a", "sha-1", "model-1", {})
    store.cancel(first, "user-b")  # not the owner: nothing happens
    assert redis.data
    store.cancel(first, "user-a")
    assert redis.data == {}
    second, _ = store.create("user-a", "sha-1", "model-1", {})
    redis.expire_all()
    with pytest.raises(ReadingSessionError) as failed:
        store.claim(second, "user-a", "sha-1", "model-1", "job-1")
    assert failed.value.code == "expired"


# -- both modes from one reading ------------------------------------------------------------------------------------------------------


def _with_reading(doc, contract, model: str = "claude-opus-5-5"):  # noqa: ANN001, ANN202
    doc.structure_reading = {"session_id": "s", "file_sha256": "h", "model": model, "engine_version": "v", "schema_version": SCHEMA_VERSION, "contract": contract}
    return doc


def _shape(tree):  # noqa: ANN001, ANN202
    return sorted((n.local_id, n.type, n.parent_local_id, n.statement, n.customer_id, n.mapping_artifact) for n in tree.nodes)


class _NoScores:
    def score_requirements_for_document(self, descriptions, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ANN201
        return {}


def test_standard_and_ai_review_build_the_same_hierarchy_from_one_reading(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    standard = build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract))
    review = build_survey_tree(_with_reading(doc.model_copy(deep=True), contract), object(), _NoScores())
    assert _shape(standard) == _shape(review)
    statements = {r["statement"] for r in contract["requirements"]}
    assert {n.statement for n in standard.nodes if n.type == WorkItemType.REQUIREMENT} == statements


def test_a_job_without_a_reading_runs_the_legacy_builders_exactly_as_before(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    doc, _ = _doc_and_contract("d5_multi")
    legacy = build_baseline_tree(doc.model_copy(deep=True))
    assert legacy.nodes and all(n.statement is None and not n.mapping_artifact for n in legacy.nodes)


def test_a_job_that_claimed_a_reading_keeps_it_after_the_engine_is_turned_off(monkeypatch) -> None:  # noqa: ANN001
    # Rollback must not rebuild an already-submitted job with another structure: it finishes from its own reading.
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    doc, contract = _doc_and_contract("d5_multi")
    tree = build_baseline_tree(_with_reading(doc, contract))
    assert {n.statement for n in tree.nodes if n.statement} == {r["statement"] for r in contract["requirements"]}


def test_a_bridge_feature_is_only_in_the_ado_projection_marked_and_the_canonical_parent_is_kept(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d1_uncoded")
    tree = build_baseline_tree(_with_reading(doc, contract))
    bridges = [n for n in tree.nodes if n.mapping_artifact]
    assert bridges and all(n.type == WorkItemType.FEATURE for n in bridges)
    moved = [n for n in tree.nodes if n.canonical_parent_local_id]
    assert moved and all(n.parent_local_id in {b.local_id for b in bridges} for n in moved)
    sections = {s["key"] for s in contract["sections"]}
    assert all(n.canonical_parent_local_id.removeprefix("c_") in {k.replace(".", "_") for k in sections} for n in moved)
    # Stable: the same reading projects to the same bridge identities.
    again = build_baseline_tree(_with_reading(load(DATA / D.FILES["d1_uncoded"]), contract))
    assert [b.identity_hash for b in bridges] == [n.identity_hash for n in again.nodes if n.mapping_artifact]


def test_a_rewrite_is_a_suggestion_and_the_original_statement_is_what_is_written(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    tree = I.canonical_tree(_with_reading(doc, contract), mode=build_baseline_tree.__globals__["WorkItemMode"].SURVEY)
    requirement = next(n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT)
    requirement.description = "An AI-improved wording."
    I.finalize_canonical(tree, doc)
    assert requirement.description == requirement.statement  # written unless the reviewer accepts the suggestion
    assert requirement.description_suggestion == "An AI-improved wording."


_IMPACT = '<div data-r2a="impact"><p>Keeps the unit running on every valid input.</p></div>'
_CRITERIA = '<div data-r2a="criteria"><p><b>Proposed acceptance criteria</b></p><ul><li>Given 18 V, the unit runs.</li></ul></div>'


def test_generated_sections_stay_on_the_written_description_not_in_a_rewrite_suggestion(engine_on) -> None:  # noqa: ANN001
    # Owner finding 2026-12-15: the business impact (and the proposed criteria) are drafted after enrichment and appended as their own
    # sections; restoring the document's own text must keep them where the orchestrator lifts them off, never offer them as a rewrite.
    doc, contract = _doc_and_contract("d5_multi")
    tree = I.canonical_tree(_with_reading(doc, contract), mode=build_baseline_tree.__globals__["WorkItemMode"].SURVEY)
    requirement = next(n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT)
    own = requirement.description
    requirement.description = f"{own}\n{_CRITERIA}\n{_IMPACT}"
    I.finalize_canonical(tree, doc)
    assert requirement.description == f"{own}\n{_CRITERIA}\n{_IMPACT}"
    assert not requirement.description_suggestion


def test_a_rewrite_with_generated_sections_suggests_the_wording_only(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    tree = I.canonical_tree(_with_reading(doc, contract), mode=build_baseline_tree.__globals__["WorkItemMode"].SURVEY)
    requirement = next(n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT)
    own = requirement.description
    requirement.description = f"An AI-improved wording.\n{_IMPACT}"
    I.finalize_canonical(tree, doc)
    assert requirement.description == f"{own}\n{_IMPACT}"
    assert "data-r2a" not in (requirement.description_suggestion or "")
    assert requirement.description_suggestion.startswith("An AI-improved wording.")


def test_enrichment_cannot_change_the_canonical_reading(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    tree = I.canonical_tree(_with_reading(doc, contract), mode=build_baseline_tree.__globals__["WorkItemMode"].SURVEY)
    requirement = next(n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT)
    original = (requirement.statement, requirement.customer_id)
    requirement.statement, requirement.customer_id = "changed", "X-1"
    I.finalize_canonical(tree, doc)
    assert (requirement.statement, requirement.customer_id) == original
    assert any(w.kind == WarningKind.CANONICAL_CHANGE_REVERTED for w in tree.warnings)


def test_no_model_is_gated_by_name_any_model_reads_the_same_way(engine_on) -> None:  # noqa: ANN001
    # Owner decision (2026-12-01): no list of approved models to maintain. Every model gets the same reading, the same safeguards
    # (the canonical guard, the engine's findings, the identity holds, the Write gate) and no model-specific warning.
    from app.config import Settings

    assert not [name for name in Settings.model_fields if "qualified" in name]
    doc, contract = _doc_and_contract("d5_multi")
    trees = [build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract, model=m)) for m in ("claude-opus-5-5", "any-new-model")]
    assert _shape(trees[0]) == _shape(trees[1])
    assert [w.kind for w in trees[0].warnings] == [w.kind for w in trees[1].warnings]


def test_a_coded_line_that_is_not_a_requirement_still_blocks_the_write(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    contract = {**contract, "findings": [{"code": "coded_unit_not_a_requirement", "unit": 3, "blocks_write": True}]}
    tree = build_baseline_tree(_with_reading(doc, contract))
    assert any(w.kind == WarningKind.REQUIREMENTS_NOT_ITEMS for w in tree.warnings)


# -- the HTTP routes -----------------------------------------------------------------------------------------------------------------


client = TestClient(main.app)


def test_the_engine_s_earlier_name_still_selects_it(monkeypatch) -> None:  # noqa: ANN001
    # Owner, 2026-12-13: "Candidate C" is now called by its real name; a deployment whose values still say "candidate_c" keeps the engine.
    from app.config import Settings

    monkeypatch.setenv("STRUCTURE_ENGINE", "candidate_c")
    assert Settings().structure_engine == "sse"
    monkeypatch.setenv("STRUCTURE_ENGINE", "legacy")
    assert Settings().structure_engine == "legacy"


def test_sse_is_the_default_engine_and_reading_storage_stays_an_explicit_separate_switch() -> None:
    from app.config import Settings

    defaults = Settings()
    assert (defaults.structure_engine, defaults.structure_reading_storage_authorized, defaults.structure_engine_scope) == ("sse", False, [])
    assert defaults.structure_reading_ttl_seconds == 3600


def test_without_authorised_storage_a_reading_is_refused_clearly_never_switched_to_the_legacy_engine(monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    body = {"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"}
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", False)  # storage not authorised: no reading is kept
    response = client.post("/structure/reading", json=body)
    assert response.status_code == 409 and response.json()["detail"]["code"] == "storage_not_authorized"
    assert "STRUCTURE_READING_STORAGE_AUTHORIZED" in response.json()["detail"]["message"]  # says what to do
    claim = {"session_id": "s", "user_id": "u", "file_sha256": "h", "model": "m", "job_id": "j"}
    assert client.post("/structure/reading/claim", json=claim).json()["detail"]["code"] == "storage_not_authorized"


def test_the_explicit_legacy_rollback_refuses_readings(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", True)
    claim = {"session_id": "s", "user_id": "u", "file_sha256": "h", "model": "m", "job_id": "j"}
    assert client.post("/structure/reading/claim", json=claim).json()["detail"]["code"] == "disabled"


def test_the_status_route_is_the_one_source_for_the_engine_the_storage_switch_and_the_scope(monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", True)
    monkeypatch.setattr(settings, "structure_engine_scope", ["Proj\\Test"])
    assert client.get("/structure/status").json() == {"engine": "sse", "storage_authorized": True, "scope": ["Proj\\Test"]}


def test_preview_then_submit_takes_the_same_reading_through_the_routes(engine_on, monkeypatch) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    units = E.units_of(doc)
    monkeypatch.setattr(E, "client_ask", lambda client, user_id: oracle_ask(units, truth_of("d5_multi")))
    created = client.post("/structure/reading", json={"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})
    assert created.status_code == 200
    session_id = created.json()["session_id"]
    assert created.json()["contract"] == contract
    claimed = client.post("/structure/reading/claim", json={"session_id": session_id, "user_id": "u", "file_sha256": "h", "model": "m", "job_id": "j"})
    assert claimed.status_code == 200 and claimed.json()["contract"] == contract
    other_model = client.post("/structure/reading/claim", json={"session_id": session_id, "user_id": "u", "file_sha256": "h", "model": "m2", "job_id": "j"})
    assert other_model.status_code == 409 and other_model.json()["detail"]["field"] == "model"
    assert client.post("/structure/reading/complete", json={"session_id": session_id, "user_id": "u", "job_id": "j"}).status_code == 200
    expired = client.post("/structure/reading/claim", json={"session_id": session_id, "user_id": "u", "file_sha256": "h", "model": "m", "job_id": "j"})
    assert expired.status_code == 410


# Owner finding 2026-12-13: a long reading showed only a spinner, then "fetch failed" at 5 minutes while the model kept reading. Streamed,
# the reading says how far it is, gives the same answer as the plain route, and an invalid reading is an error line the page can say.
def _streamed(body: dict) -> list[dict]:
    import json

    response = client.post("/structure/reading", json=body, headers={"Accept": "application/x-ndjson"})
    assert response.status_code == 200 and response.headers["content-type"].startswith("application/x-ndjson")
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]


def test_a_streamed_reading_reports_its_parts_and_ends_with_the_same_answer(engine_on, monkeypatch) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    monkeypatch.setattr(main, "STUDY_HEARTBEAT_SECONDS", 0.001)
    units = E.units_of(doc)
    oracle = oracle_ask(units, truth_of("d5_multi"))

    def slow_ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        import time

        time.sleep(0.05)  # long enough for heartbeats between parts
        return oracle(system, user, schema)

    monkeypatch.setattr(E, "client_ask", lambda client, user_id: slow_ask)
    lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})
    beats = [line for line in lines if line["type"] == "heartbeat"]
    assert beats and all(b["partsDone"] <= b["partsTotal"] for b in beats) and beats[-1]["partsTotal"] >= 1
    assert all({"secondsLeft", "sectionsFound", "requirementsFound"} <= set(b) for b in beats)
    result = lines[-1]
    assert result["type"] == "result" and result["contract"] == contract and result["session_id"] and result["outline"]["rows"]


def test_a_job_reads_the_structure_itself_and_no_session_is_kept(engine_on, monkeypatch) -> None:  # noqa: ANN001
    # Plan S3: after Start the job reads the structure; nothing is stored in a reading session (D1 pending).
    doc, contract = _doc_and_contract("d5_multi")
    store = ReadingSessionStore(FakeRedis(), 3600)
    monkeypatch.setattr(main, "_reading_sessions", store)
    created: list[object] = []
    monkeypatch.setattr(store, "create", lambda *a, **k: created.append(a) or ("s", 0))
    units = E.units_of(doc)
    monkeypatch.setattr(E, "client_ask", lambda client, user_id: oracle_ask(units, truth_of("d5_multi")))
    lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u", "job_id": "job-1"})
    result = lines[-1]
    assert result["type"] == "result" and result["session_id"] is None and created == []
    assert result["reading"]["contract"] == contract and result["reading"]["file_sha256"] == "h" and result["reading"]["model"] == "m"
    assert result["reading"]["schema_version"] and result["reading"]["engine_version"]


def test_a_job_s_own_reading_needs_no_storage_authorisation_and_still_keeps_nothing(monkeypatch) -> None:  # noqa: ANN001
    """Owner, 2026-12-14: the storage authorisation covers stored readings only. A job's reading is never kept, so it runs with the
    switch off; a preview (which would be kept) and a claim (which hands a kept one out) stay refused."""
    doc, contract = _doc_and_contract("d5_multi")
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", False)
    store = ReadingSessionStore(FakeRedis(), 3600)
    monkeypatch.setattr(main, "_reading_sessions", store)
    created: list[object] = []
    monkeypatch.setattr(store, "create", lambda *a, **k: created.append(a) or ("s", 0))
    units = E.units_of(doc)
    monkeypatch.setattr(E, "client_ask", lambda client, user_id: oracle_ask(units, truth_of("d5_multi")))
    body = {"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"}
    lines = _streamed({**body, "job_id": "job-1"})
    assert lines[-1]["type"] == "result" and lines[-1]["session_id"] is None and lines[-1]["reading"]["contract"] == contract
    plain = client.post("/structure/reading", json={**body, "job_id": "job-2"})
    assert plain.status_code == 200 and plain.json()["session_id"] is None and plain.json()["contract"] == contract
    assert created == []  # nothing was kept, with the switch off as with it on
    preview = client.post("/structure/reading", json=body)
    assert preview.status_code == 409 and preview.json()["detail"]["code"] == "storage_not_authorized"
    claim = {"session_id": "s", "user_id": "u", "file_sha256": "h", "model": "m", "job_id": "j"}
    assert client.post("/structure/reading/claim", json=claim).json()["detail"]["code"] == "storage_not_authorized"
    assert created == []


def test_the_legacy_rollback_still_refuses_a_job_s_own_reading(monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", False)
    body = {"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u", "job_id": "job-1"}
    response = client.post("/structure/reading", json=body)
    assert response.status_code == 409 and response.json()["detail"]["code"] == "disabled"


def test_a_streamed_reading_that_fails_ends_with_an_error_line_that_says_why(engine_on, monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    monkeypatch.setattr(E, "client_ask", lambda client, user_id: lambda system, user, schema: ({"sections": "not a list"}, {}))
    lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})
    assert lines[-1]["type"] == "error" and lines[-1]["status"] == 422 and lines[-1]["detail"]["code"] == "read_failed"


def test_a_failed_reading_is_logged_with_its_category_part_and_codes_never_its_text(engine_on, monkeypatch, caplog) -> None:  # noqa: ANN001
    # Plan S0 (B16): a failed reading's category was unrecoverable afterwards, because the problems were never logged.
    import logging

    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    units = E.units_of(doc)

    def unusable(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        # A requirement whose start is not in its unit, plus a problem that is not a plain code: never logged as given.
        first = int(next(line[1 : line.index("]")] for line in user.splitlines() if line.startswith("[") and "]" in line))
        answer = {"sections": [], "requirements": [{"key": "r", "unit": first, "end_unit": first, "start": "zzqx nowhere", "end": "", "code": None, "parent": None}], "attachments": [], "left_out": []}
        return answer, {"finishReason": "stop"}

    monkeypatch.setattr(E, "client_ask", lambda client, user_id: unusable)
    real_validate = E.validate
    monkeypatch.setattr(E, "validate", lambda *a, **k: [*real_validate(*a, **k), "Secret Title Text"])
    with caplog.at_level(logging.WARNING, logger="app.main"):
        lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "abcdef0123456789ffff", "model": "m", "user_id": "u"})
    assert lines[-1]["type"] == "error" and lines[-1]["detail"]["code"] == "read_failed"
    failed = [r.getMessage() for r in caplog.records if r.getMessage().startswith("structure reading failed")]
    assert failed == ["structure reading failed: category=read_failed part=1 problems=start_not_found,other model=m file=abcdef012345"]
    # No unit's text reaches the log, whatever the logger.
    assert not any(u.text.strip() and u.text.strip()[:40] in caplog.text for u in units)
    assert "Secret Title Text" not in caplog.text and "zzqx" not in caplog.text


def test_a_part_too_slow_for_the_model_is_its_own_error(engine_on, monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))

    def too_slow(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        raise E.CallTimedOut()

    monkeypatch.setattr(E, "client_ask", lambda client, user_id: too_slow)
    lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})
    assert lines[-1]["type"] == "error" and lines[-1]["detail"]["code"] == "part_too_slow"


def test_text_placed_twice_even_when_asked_again_is_its_own_error_naming_the_part(engine_on, monkeypatch) -> None:  # noqa: ANN001
    # Owner finding 2026-12-14: a part whose answer still places the same text twice on the second try (the conflict named) stops the reading.
    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    asked: list[str] = []

    def places_twice(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        asked.append(user)
        # Every unit left out, and a paragraph also a section title: never resolvable in code (a heading titled and left out is the
        # section's, resolved since the owner run of 2026-12-14; a paragraph's owner is not certain).
        units = [int(line[1 : line.index("]")]) for line in user.splitlines() if line.startswith("[") and "]" in line]
        first = next(int(line[1 : line.index("]")]) for line in user.splitlines() if line.startswith("[") and "] paragraph" in line)
        answer = {"sections": [{"key": "s", "title_unit": first, "title": None, "parent": None}], "requirements": [], "attachments": [], "left_out": [{"from_unit": first, "to_unit": units[-1]}]}
        return answer, {"finishReason": "stop"}

    monkeypatch.setattr(E, "client_ask", lambda client, user_id: places_twice)
    lines = _streamed({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})
    assert lines[-1]["type"] == "error"
    assert lines[-1]["detail"]["code"] == "overlap_unresolved" and lines[-1]["detail"]["part"] == 1
    assert len(asked) == 2 and "never two of them" in asked[1]


def test_a_streamed_reading_the_caller_leaves_is_cancelled(engine_on, monkeypatch) -> None:  # noqa: ANN001
    # The stream closing cancels the run's token: the model call in flight is aborted and no further part is asked.
    import threading

    from app import job_cancel

    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    monkeypatch.setattr(main, "STUDY_HEARTBEAT_SECONDS", 0.01)
    asked: list[int] = []
    stopped = threading.Event()

    def ask_until_cancelled(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        asked.append(1)
        try:
            while True:
                job_cancel.sleep(0.01)  # raises JobCancelled once the run's token is cancelled
        finally:
            stopped.set()

    monkeypatch.setattr(E, "client_ask", lambda client, user_id: ask_until_cancelled)
    from anyio.from_thread import start_blocking_portal

    body = main.StructureReadingRequest.model_validate({"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"})

    class _Req:
        headers = {"accept": "application/x-ndjson"}
        url = "/structure/reading"

    async def leave_after_first_heartbeat() -> bytes:
        response = await main.structure_reading(_Req(), body)  # type: ignore[arg-type]
        stream = response.body_iterator
        first = await stream.__anext__()
        await stream.aclose()  # the caller left
        return first

    with start_blocking_portal() as portal:  # the route's own event loop, shut down cleanly when the test ends
        first = portal.call(leave_after_first_heartbeat)
        assert b"heartbeat" in first
        assert stopped.wait(5.0) and asked == [1]  # the one call in flight stopped; no part after it was asked


# -- figures and tables: by containment only, never by nearness, never dropped ------------------------------------------------------


def _asset_doc():  # noqa: ANN202
    from app.canonical.model import Block, BlockKind, Figure, SourceRef, Table, TableCell

    doc, _ = _doc_and_contract("d3_tables")
    at = lambda n: SourceRef(document_path=doc.document.path, start_offset=n, end_offset=n + 1, section_path=[])  # noqa: E731
    doc.blocks = [
        Block(id="h", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=at(0)),
        Block(id="p", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=at(1)),
        Block(id="fig-wiring", kind=BlockKind.FIGURE, text="[FIGURE: Wiring diagram]", source_ref=at(2)),
        Block(id="fig-blank", kind=BlockKind.FIGURE, text="[FIGURE: none]", source_ref=at(3)),
        Block(id="fig-section", kind=BlockKind.FIGURE, text="[FIGURE: Block diagram]", source_ref=at(4)),
        Block(id="fig-logo", kind=BlockKind.FIGURE, text="[FIGURE: Company logo]", source_ref=at(5)),
        Block(id="fig-near", kind=BlockKind.FIGURE, text="[FIGURE: Unrelated photo]", source_ref=at(6)),
    ]
    doc.figures = [
        Figure(id="F1", caption="Wiring diagram", source_ref=at(2)),
        Figure(id="F2", caption=None, caption_status="insignificant", source_ref=at(3)),
        Figure(id="F3", caption="Block diagram", source_ref=at(4)),
        Figure(id="F4", caption="Company logo", source_ref=at(5)),
        Figure(id="F5", caption="Unrelated photo", source_ref=at(6)),
    ]
    row = [[TableCell(text="Voltage"), TableCell(text="28 V")]]
    doc.tables = [Table(id=t, cells=row, source_ref=at(7)) for t in ("T-req", "T-section", "T-lost")]
    ref = lambda source: {"source": source, "page": 1, "start": 0, "end": 1, "text": "x"}  # noqa: E731
    contract = {
        "sections": [{"key": "s1", "title": "Power", "parent": None, "title_ref": ref("block:h")}],
        "requirements": [
            {
                "key": "r1", "customer_id": None, "customer_id_ref": None, "statement": "The PSU shall deliver 28 V DC.",
                "statement_refs": [ref("block:p"), ref("table:T-req:row:0")],
                "notes": [ref("block:fig-wiring")], "trace": [ref("block:fig-blank")],
                "parent": "s1", "parent_kind": "section", "section_path": ["Power"],
            }
        ],  # fmt: skip
        "context": [{"section": "s1", **ref("block:fig-section")}, {"section": "s1", **ref("table:T-section:row:0")},
                    {"section": None, **ref("block:fig-near")}],  # fmt: skip
        "left_out": [ref("block:fig-logo")],
        "findings": [],
    }
    return doc, contract


def test_figures_and_tables_inside_a_requirement_or_section_are_attached_to_it() -> None:
    from app.workitem.model import WorkItemMode

    doc, contract = _asset_doc()
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    nodes = {n.local_id: n for n in tree.nodes}
    requirement, section = nodes["c_r1"], nodes["c_s1"]
    assert (requirement.figure_ids, requirement.uncaptioned_figure_ids, requirement.insignificant_figure_ids) == (["F1"], ["F2"], ["F2"])
    assert requirement.table_ids == ["T-req"]
    assert (section.figure_ids, section.table_ids) == (["F3"], ["T-section"])
    assert requirement.statement == "The PSU shall deliver 28 V DC."  # an asset never changes the statement


def test_a_figure_or_table_no_node_contains_is_listed_for_review_never_attached_by_nearness() -> None:
    from app.workitem.model import WorkItemMode

    doc, contract = _asset_doc()
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    attached = {a for n in tree.nodes for a in [*n.figure_ids, *n.uncaptioned_figure_ids, *n.table_ids]}
    assert attached.isdisjoint({"F4", "F5", "T-lost"})
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["figure_ids"] == ["F4", "F5"] and warning.detail["table_ids"] == ["T-lost"]
    assert warning.detail["where"] == {"F4": "left_out", "F5": "document_context", "T-lost": "not_in_reading"}


def test_each_unattached_asset_says_where_it_is_page_section_and_caption_and_never_guesses_one() -> None:
    """The figures step shows "Page N · under <section>" and the caption as the title (owner, 2026-12-24): from the asset's own source
    reference and name, else the heading it sits under in the file; never from a neighbour."""
    from app.workitem.model import WorkItemMode

    doc, contract = _asset_doc()
    placed = lambda ref, page, path: ref.model_copy(update={"page": page, "section_path": path})  # noqa: E731
    doc.figures[4] = doc.figures[4].model_copy(update={"name": "Unrelated photo", "source_ref": placed(doc.figures[4].source_ref, 11, ["Power", "Grinding"])})
    doc.tables[2] = doc.tables[2].model_copy(update={"caption": "Grind settings", "source_ref": placed(doc.tables[2].source_ref, 12, ["Power"])})
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["asset_places"] == {
        # No page or section path of its own: the heading it sits under in the file.
        "F4": {"page": None, "section": "Power", "caption": None},
        "F5": {"page": 11, "section": "Grinding", "caption": "Unrelated photo"},
        "T-lost": {"page": 12, "section": "Power", "caption": "Grind settings"},
    }


def test_an_item_with_no_block_of_its_own_is_placed_between_blocks_for_the_figure_suggestion() -> None:
    """A requirement read from a table row has its table's place, not a block (owner finding 2026-12-13), so the figure suggestion could
    not see it. Its position is half a block after the last block at or before its table: a figure after the table finds it, one
    before does not."""
    from app.workitem.model import WorkItemMode

    doc, contract = _asset_doc()
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    row = next(n for n in tree.nodes if n.local_id == "c_r1")
    row.source_ref = row.source_ref.model_copy(update={"block_id": None, "last_block_id": None, "start_offset": 3})
    # Blocks h, p, fig-wiring, fig-blank (offsets 0..3) are at or before it: the 4th block (index 3), so 3.5.
    assert I._item_positions(tree.nodes, doc) == {"c_r1": 3.5}
    row.source_ref = row.source_ref.model_copy(update={"start_offset": 0})
    assert I._item_positions(tree.nodes, doc) == {"c_r1": 0.5}
    # An item with its own block needs none.
    assert "c_s1" not in I._item_positions(tree.nodes, doc)
    # With pages on both sides, the page decides first: blocks on a later page are after it, whatever their offset.
    paged = doc.model_copy(update={"blocks": [b.model_copy(update={"source_ref": b.source_ref.model_copy(update={"page": 1 if i < 2 else 2})}) for i, b in enumerate(doc.blocks)]})
    row.source_ref = row.source_ref.model_copy(update={"page": 1, "start_offset": 99})
    assert I._item_positions(tree.nodes, paged) == {"c_r1": 1.5}


def test_the_unattached_assets_record_carries_the_positions_of_items_with_no_block() -> None:
    from app.workitem.model import WorkItemMode

    doc, contract = _asset_doc()
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["item_positions"] == I._item_positions(tree.nodes, doc)


def test_enrichment_cannot_move_or_drop_an_attached_asset_and_both_modes_attach_the_same(engine_on) -> None:  # noqa: ANN001
    doc, contract = _asset_doc()
    baseline = build_baseline_tree(_with_reading(doc, contract))
    for node in baseline.nodes:
        node.figure_ids = []  # an enrichment pass that lost them
    final = I.finalize_canonical(baseline, doc)
    assert next(n for n in final.nodes if n.local_id == "c_r1").figure_ids == ["F1"]
    survey = build_survey_tree(_with_reading(*_asset_doc()), object(), _NoScores())
    shape = lambda t: sorted((n.local_id, tuple(n.figure_ids), tuple(n.table_ids)) for n in t.nodes)  # noqa: E731
    assert shape(survey) == shape(build_baseline_tree(_with_reading(*_asset_doc())))


def test_a_reading_of_the_tables_fixture_keeps_every_table() -> None:
    from app.workitem.model import WorkItemMode

    doc, contract = _doc_and_contract("d3_tables")
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    attached = {t for n in tree.nodes for t in n.table_ids}
    listed = {t for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED for t in w.detail["table_ids"]}
    # A table whose rows are read as requirements is where they came from: written into them, attached to none (owner finding 2026-12-13).
    read_as_requirements = {I._table_of(r["source"]) for q in contract["requirements"] for r in q["statement_refs"] if I._table_of(r["source"])}
    assert attached | listed | read_as_requirements == {t.id for t in doc.tables} and attached  # every table placed, none dropped


# -- the whole flow, offline: preview -> claim -> queue data -> /level in either mode -> finalize (synthetic file, oracle reading) ----


def test_the_whole_flow_builds_every_job_from_the_one_reading_the_preview_showed(engine_on, monkeypatch) -> None:  # noqa: ANN001
    from app.canonical.model import CanonicalDoc

    doc, contract = _doc_and_contract("d6_file2_shape")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    units = E.units_of(doc)
    calls = {"n": 0}

    def ask(client, user_id):  # noqa: ANN001, ANN202, ARG001
        calls["n"] += 1
        return oracle_ask(units, truth_of("d6_file2_shape"))

    monkeypatch.setattr(E, "client_ask", ask)
    body = {"doc": doc.model_dump(mode="json"), "file_sha256": "sha", "model": "claude-opus-5-5", "user_id": "u"}
    preview = client.post("/structure/reading", json=body).json()
    claim = {"session_id": preview["session_id"], "user_id": "u", "file_sha256": "sha", "model": "claude-opus-5-5", "job_id": "job-1"}
    claimed = client.post("/structure/reading/claim", json=claim).json()
    assert claimed["contract"] == preview["contract"] == contract  # the job takes exactly what the preview showed

    # The reading rides in the job's queue data as JSON, and /level gets it on the document.
    queued = CanonicalDoc.model_validate({**doc.model_dump(mode="json"), "structure_reading": claimed})
    standard = build_baseline_tree(queued.model_copy(deep=True))
    review = build_survey_tree(queued.model_copy(deep=True), object(), _NoScores())
    assert _shape(standard) == _shape(review)  # a mode change never rebuilds the source hierarchy
    assert calls["n"] == 1  # the structure was read once, in the preview; neither job read it again

    # A Settings change after submit (engine off) never changes the job's structure.
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    assert _shape(build_baseline_tree(queued.model_copy(deep=True))) == _shape(standard)
    assert calls["n"] == 1

    # With the engine off, the routes refuse (an open wizard's submit is refused, never served from the legacy flow silently).
    assert client.post("/structure/reading/claim", json=claim).json()["detail"]["code"] == "disabled"
    monkeypatch.setattr(settings, "structure_engine", "sse")
    # The submit completed the session: a second job, or a retry after expiry, never silently gets a new reading.
    assert client.post("/structure/reading/complete", json={k: claim[k] for k in ("session_id", "user_id", "job_id")}).status_code == 200
    assert client.post("/structure/reading/claim", json={**claim, "job_id": "job-2"}).status_code == 410
    assert calls["n"] == 1


def test_a_model_change_needs_a_new_reading(engine_on, monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    monkeypatch.setattr(main, "_reading_sessions", ReadingSessionStore(FakeRedis(), 3600))
    units = E.units_of(doc)
    monkeypatch.setattr(E, "client_ask", lambda client, user_id: oracle_ask(units, truth_of("d5_multi")))
    made = client.post("/structure/reading", json={"doc": doc.model_dump(mode="json"), "file_sha256": "sha", "model": "claude-opus-5-5", "user_id": "u"})
    claim = {"session_id": made.json()["session_id"], "user_id": "u", "file_sha256": "sha", "model": "OpenAI/gpt-5.4", "job_id": "j"}
    refused = client.post("/structure/reading/claim", json=claim)
    assert refused.status_code == 409 and refused.json()["detail"]["field"] == "model"


# -- generic wrappers (R4): the canonical hierarchy is the document's; a wrapper exists only where Azure DevOps needs one ---------------


def _wrapper_doc(requirements_before_heading: bool):  # noqa: ANN202
    doc, _ = _doc_and_contract("d5_multi")
    ref = lambda unit: {"source": f"block:x{unit}", "page": 1, "start": unit, "end": unit + 1, "text": "x"}  # noqa: E731
    requirement = lambda key, parent: {  # noqa: E731
        "key": key, "customer_id": None, "customer_id_ref": None, "statement": f"The unit shall do {key}.", "statement_refs": [ref(len(key))],
        "notes": [], "trace": [], "parent": parent, "parent_kind": "section" if parent else None, "section_path": [],
    }  # fmt: skip
    contract = {
        "sections": [{"key": "s1", "title": "Power", "parent": None, "title_ref": ref(0)}],
        "requirements": [requirement("r1", "s1"), *([requirement("r0", None)] if requirements_before_heading else [])],
        "context": [], "left_out": [], "findings": [],
    }  # fmt: skip
    return doc, contract


def test_a_single_top_level_section_is_the_epic_itself_with_no_wrapper_named_after_the_file(engine_on) -> None:  # noqa: ANN001
    doc, contract = _wrapper_doc(requirements_before_heading=False)
    tree = build_baseline_tree(_with_reading(doc, contract))
    roots = [n for n in tree.nodes if n.parent_local_id is None]
    assert [(n.local_id, n.type, n.mapping_artifact) for n in roots] == [("c_s1", WorkItemType.EPIC, False)]
    assert not any(w.kind == WarningKind.CATCHALL_EPIC_WRAP for w in tree.warnings)


def test_requirements_before_the_first_heading_get_a_wrapper_only_in_the_projection_marked_generated_and_stable(engine_on) -> None:  # noqa: ANN001
    doc, contract = _wrapper_doc(requirements_before_heading=True)
    canonical = I.canonical_tree(_with_reading(doc.model_copy(deep=True), contract), mode=build_baseline_tree.__globals__["WorkItemMode"].BASELINE)
    assert next(n for n in canonical.nodes if n.local_id == "c_r0").parent_local_id is None  # the document's own position, unchanged
    tree = build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract))
    generated = [n for n in tree.nodes if n.mapping_artifact]
    by_id = {n.local_id: n for n in tree.nodes}
    holder = by_id["c_r0"]
    # Only Epics are roots: the requirement goes under a generated Epic and Feature, both marked, with no section invented for it.
    feature = by_id[holder.parent_local_id]
    epic = by_id[feature.parent_local_id]
    assert (feature.type, feature.mapping_artifact, epic.type, epic.mapping_artifact, epic.parent_local_id) == (
        WorkItemType.FEATURE, True, WorkItemType.EPIC, True, None,
    )  # fmt: skip
    assert holder.canonical_parent_local_id is None  # in the document it sits under no section
    assert not any(n.mapping_artifact for n in tree.nodes if n.local_id.startswith("c_"))  # no source node is ever marked generated
    again = build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract))
    assert [g.identity_hash for g in generated] == [n.identity_hash for n in again.nodes if n.mapping_artifact]


def test_repeated_mid_table_header_in_requirement_table_is_not_written_as_stray_table(engine_on) -> None:  # noqa: ANN001
    from app.canonical.model import Block, BlockKind, CanonicalDoc, Document, DocumentFormat, SourceRef, Table, TableCell
    from app.workitem.model import WorkItemMode

    at = lambda n: SourceRef(document_path="sub.docx", start_offset=n * 10, end_offset=n * 10 + 5, page=8)  # noqa: E731
    hdr = [TableCell(text="Requirement ID", is_header=True), TableCell(text="Requirement", is_header=True), TableCell(text="Status/owner", is_header=True)]
    row1 = [TableCell(text="004.1-01"), TableCell(text="The housing shall withstand 20 G shock."), TableCell(text="Approved / Mech Lead")]
    # Simulated repeated header row after a page break (even without is_header=True flag)
    rep_hdr = [TableCell(text="Requirement ID"), TableCell(text="Requirement"), TableCell(text="Status/owner")]
    row2 = [TableCell(text="004.1-02"), TableCell(text="The chassis mass shall not exceed 12.5 kg."), TableCell(text="Open / Systems")]
    doc = CanonicalDoc(
        document=Document(format=DocumentFormat.DOCX, path="sub.docx", sha256="a" * 64),
        blocks=[
            Block(id="h0", kind=BlockKind.HEADING, heading_level=1, text="4 Requirements", source_ref=at(0)),
            Block(id="h1", kind=BlockKind.HEADING, heading_level=2, text="4.1 Mass and Structure", source_ref=at(1)),
        ],
        tables=[Table(id="T1", cells=[hdr, row1, rep_hdr, row2], source_ref=at(2))],
        figures=[],
    )
    ref = lambda source, text: {"source": source, "page": 8, "start": 0, "end": len(text), "text": text}  # noqa: E731
    contract = {
        "sections": [
            {"key": "s4", "title": "4 Requirements", "parent": None, "title_ref": ref("block:h0", "4 Requirements")},
            {"key": "s41", "title": "4.1 Mass and Structure", "parent": "s4", "title_ref": ref("block:h1", "4.1 Mass and Structure")},
        ],
        "requirements": [
            {
                "key": "r1", "customer_id": "004.1-01", "customer_id_ref": ref("table:T1:row:1", "004.1-01"),
                "statement": "The housing shall withstand 20 G shock.",
                "statement_refs": [ref("table:T1:row:1", "The housing shall withstand 20 G shock.")],
                "notes": [], "trace": [], "parent": "s41", "parent_kind": "section",
                "section_path": ["4 Requirements", "4.1 Mass and Structure"],
            },
            {
                "key": "r2", "customer_id": "004.1-02", "customer_id_ref": ref("table:T1:row:3", "004.1-02"),
                "statement": "The chassis mass shall not exceed 12.5 kg.",
                "statement_refs": [ref("table:T1:row:3", "The chassis mass shall not exceed 12.5 kg.")],
                "notes": [], "trace": [], "parent": "s41", "parent_kind": "section",
                "section_path": ["4 Requirements", "4.1 Mass and Structure"],
            },
        ],
        "context": [
            {"section": "s41", **ref("table:T1:row:0", "Requirement ID | Requirement | Status/owner")},
            {"section": "s41", **ref("table:T1:row:2", "Requirement ID | Requirement | Status/owner")},
        ],
        "left_out": [],
        "findings": [],
    }
    tree = I.canonical_tree(_with_reading(doc, contract), WorkItemMode.BASELINE)
    by_id = {n.local_id: n for n in tree.nodes}
    assert by_id["c_r1"].customer_id == "004.1-01"
    assert by_id["c_r2"].customer_id == "004.1-02"
    # The row's other columns follow the requirement as "Column: value" lines (owner decision 2026-12-13), except a workflow column such as Status/owner,
    # which is not description (owner decision 2026-12-17): it stays in the source row the item points at.
    assert by_id["c_r1"].description == "The housing shall withstand 20 G shock."
    assert "<table>" not in by_id["c_s41"].description
    assert "T1" not in by_id["c_s41"].table_ids


def test_duplicate_customer_id_in_sse_preserves_both_rows_and_emits_warning() -> None:
    from app.main import _enforce_requirement_only_fields
    from app.workitem.model import SourceRef, WorkItemMode, WorkItemNode, WorkItemTree, WorkItemType

    ref = lambda n: SourceRef(document_path="sub.docx", start_offset=n, end_offset=n + 1)  # noqa: E731
    tree = WorkItemTree(
        nodes=[
            WorkItemNode(local_id="c_s1", type=WorkItemType.EPIC, parent_local_id=None, title="4 Requirements", description="4 Requirements", source_ref=ref(0), fidelity_hash="h0", identity_hash="i0", mode=WorkItemMode.SURVEY),
            WorkItemNode(local_id="c_r1", type=WorkItemType.REQUIREMENT, parent_local_id="c_s1", title="Req 1", description="A", statement="A", customer_id="DUP-01", source_ref=ref(1), fidelity_hash="h1", identity_hash="i1", mode=WorkItemMode.SURVEY),
            WorkItemNode(local_id="c_r2", type=WorkItemType.REQUIREMENT, parent_local_id="c_s1", title="Req 2", description="B", statement="B", customer_id="DUP-01", source_ref=ref(2), fidelity_hash="h2", identity_hash="i2", mode=WorkItemMode.SURVEY),
        ],
    )
    enforced = _enforce_requirement_only_fields(tree)
    assert len([n for n in enforced.nodes if n.type == WorkItemType.REQUIREMENT]) == 2
    assert all(n.customer_id is None for n in enforced.nodes if n.type == WorkItemType.REQUIREMENT)
    [dup_warning] = [w for w in enforced.warnings if w.kind == WarningKind.DUPLICATE_CUSTOMER_ID]
    assert dup_warning.detail["duplicateValue"] == "DUP-01"
    assert sorted(dup_warning.node_ids) == ["c_r1", "c_r2"]


# -- front matter: read from the whole file, left out of the job's document ------------------------------------------------------------


def _front_matter_doc():  # noqa: ANN202
    """A cover with a logo, a revision history table before the first numbered section, and two body figures. The reading was made on
    the whole file, so it refers to the revision table (as its heading's context) and to the cover blocks (left out)."""
    from app.canonical.model import Block, BlockKind, Figure, SourceRef, Table, TableCell

    doc, _ = _doc_and_contract("d3_tables")
    at = lambda n, page: SourceRef(document_path=doc.document.path, start_offset=n * 10, end_offset=n * 10 + 5, page=page, section_path=[])  # noqa: E731
    block = lambda i, kind, text, n, page, level=None: Block(id=i, kind=kind, text=text, heading_level=level, source_ref=at(n, page))  # noqa: E731
    H, P, F = BlockKind.HEADING, BlockKind.PARAGRAPH, BlockKind.FIGURE  # noqa: N806
    doc.blocks = [
        block("cover", H, "Power Supply Specification", 0, 1, 1),
        block("fig-logo", F, "[FIGURE: Company logo]", 1, 1),
        block("rev", H, "Revision History", 2, 2, 1),
        block("s1", H, "1 Power", 4, 3, 1),
        block("s11", H, "1.1 Input", 5, 3, 2),
        block("p1", P, "The PSU shall accept 28 V DC input.", 6, 3),
        block("fig-wiring", F, "[FIGURE: Wiring diagram]", 7, 3),
        block("s12", H, "1.2 Output", 8, 4, 2),
        block("p2", P, "The PSU shall deliver 5 V DC output.", 9, 4),
        block("fig-block", F, "[FIGURE: Block diagram]", 10, 4),
    ]
    doc.figures = [
        Figure(id="F-logo", caption="Company logo", source_ref=at(1, 1)),
        Figure(id="F-wiring", caption="Wiring diagram", source_ref=at(7, 3)),
        Figure(id="F-block", caption="Block diagram", source_ref=at(10, 4)),
    ]
    cells = [[TableCell(text="Rev"), TableCell(text="Date")], [TableCell(text="A"), TableCell(text="2026-01-01")]]
    doc.tables = [Table(id="t1", cells=cells, source_ref=at(3, 2))]
    ref = lambda source: {"source": source, "page": 1, "start": 0, "end": 1, "text": "x"}  # noqa: E731
    section = lambda key, title, parent, at_block: {"key": key, "title": title, "parent": parent, "title_ref": ref(f"block:{at_block}")}  # noqa: E731
    requirement = lambda key, statement, parent, path, at_block, figure: {  # noqa: E731
        "key": key, "customer_id": None, "customer_id_ref": None, "statement": statement, "statement_refs": [ref(f"block:{at_block}")],
        "notes": [ref(f"block:{figure}")], "trace": [], "parent": parent, "parent_kind": "section", "section_path": path,
    }  # fmt: skip
    contract = {
        "sections": [section("s0", "Revision History", None, "rev"), section("s1", "Power", None, "s1"),
                     section("s11", "Input", "s1", "s11"), section("s12", "Output", "s1", "s12")],  # fmt: skip
        "requirements": [requirement("r1", "The PSU shall accept 28 V DC input.", "s11", ["Power", "Input"], "p1", "fig-wiring"),
                         requirement("r2", "The PSU shall deliver 5 V DC output.", "s12", ["Power", "Output"], "p2", "fig-block")],  # fmt: skip
        "context": [{"section": "s0", **ref("table:t1:row:1")}],
        "left_out": [ref("block:cover"), ref("block:fig-logo")],
        "findings": [],
    }
    return doc, contract


def _figures_of(tree) -> dict[str, list[str]]:  # noqa: ANN001
    return {n.local_id: [*n.figure_ids, *n.uncaptioned_figure_ids] for n in tree.nodes if n.figure_ids or n.uncaptioned_figure_ids}


def test_a_front_matter_table_the_reading_refers_to_does_not_fail_the_job_and_is_still_listed(engine_on) -> None:  # noqa: ANN001
    # Production 0.3.52: AI Review left the revision table out of the job's document while the reading (of the whole file) still
    # referred to it, and the job failed with KeyError 't1'.
    survey = build_survey_tree(_with_reading(*_front_matter_doc()), object(), _NoScores())
    assert _figures_of(survey) == {"c_r1": ["F-wiring"], "c_r2": ["F-block"]}
    assert all("t1" not in n.table_ids for n in survey.nodes if n.local_id != "c_s0")
    [listed] = [w for w in survey.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert "t1" in listed.detail["table_ids"]  # left out of the items, never dropped: the reviewer still sees it
    baseline = build_baseline_tree(_with_reading(*_front_matter_doc()))
    assert _figures_of(baseline) == _figures_of(survey)


@pytest.mark.parametrize("mode", ["baseline", "survey"])
def test_a_cover_figure_left_out_with_the_front_matter_does_not_shift_the_body_figures(monkeypatch, mode: str) -> None:  # noqa: ANN001
    # Figures pair with their blocks by position: a cover logo kept without its block put each body figure on the item before.
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    doc, _ = _front_matter_doc()
    tree = build_baseline_tree(doc) if mode == "baseline" else build_survey_tree(doc, object(), _NoScores())
    by_title = {n.title: [*n.figure_ids, *n.uncaptioned_figure_ids] for n in tree.nodes}
    assert by_title["1.1 Input"] == ["F-wiring"] and by_title["1.2 Output"] == ["F-block"]
    assert all("F-logo" not in figures for figures in by_title.values())


def test_leaving_out_the_front_matter_takes_each_figure_with_its_own_block() -> None:
    from app.leveling.document_layout import find_front_matter, without_front_matter
    from app.leveling.tree_builder import figure_id_by_block_id

    doc, _ = _front_matter_doc()
    front = find_front_matter(doc)
    assert {"cover", "fig-logo", "rev"} - {front.title_block_id} <= front.block_ids and front.table_ids == {"t1"}
    body = without_front_matter(doc, front)
    assert [f.id for f in body.figures] == ["F-wiring", "F-block"] and [t.id for t in body.tables] == []
    assert figure_id_by_block_id(body) == {"fig-wiring": "F-wiring", "fig-block": "F-block"}


@pytest.mark.parametrize(
    ("given", "title"),
    [
        ("Power Input", "Power Input"),
        ("4 Power Input", "Power Input"),
        ("Section 4: Power Input", "Power Input"),
        ("28 VDC Input", "28 VDC Input"),
        ("4G Modem", "4G Modem"),
        ("4.2 Interfaces", "4.2 Interfaces"),  # not this section's number: left as the model wrote it
        ("4", "Section 4"),  # nothing but the number: the container stays as it was
    ],
)
def test_a_named_section_never_carries_its_section_number(given: str, title: str) -> None:
    from app.canonical.model import SourceRef
    from app.workitem.model import WorkItemMode, WorkItemNode, WorkItemTree

    class Namer:
        def name_root_groups(self, titles_by_group_id: dict, user_id: str | None = None) -> dict:
            return dict.fromkeys(titles_by_group_id, given)

    def node(local_id: str, kind: WorkItemType, parent: str | None, name: str) -> WorkItemNode:
        return WorkItemNode(
            local_id=local_id, type=kind, parent_local_id=parent, title=name, description=name,
            source_ref=SourceRef(document_path="d.xlsx", start_offset=0, end_offset=1, page=1), fidelity_hash=local_id, identity_hash=local_id,
            mode=WorkItemMode.SURVEY,
        )

    section = node("s", WorkItemType.EPIC, None, "Section 4")
    tree = WorkItemTree(nodes=[section, node("r", WorkItemType.REQUIREMENT, "s", "Req")])
    I.name_synthetic_sections(tree, Namer())
    assert section.title == title


def test_a_section_named_when_the_file_was_studied_is_not_asked_about_again() -> None:
    from app.canonical.model import SourceRef
    from app.workitem.model import WorkItemMode, WorkItemNode, WorkItemTree

    asked: list[str] = []

    class Namer:
        def name_root_groups(self, titles_by_group_id: dict, user_id: str | None = None) -> dict:
            asked.extend(titles_by_group_id)
            return dict.fromkeys(titles_by_group_id, "Asked now")

    def node(local_id: str, kind: WorkItemType, parent: str | None, name: str) -> WorkItemNode:
        return WorkItemNode(
            local_id=local_id, type=kind, parent_local_id=parent, title=name, description=name,
            source_ref=SourceRef(document_path="d.xlsx", start_offset=0, end_offset=1, page=1), fidelity_hash=local_id, identity_hash=local_id,
            mode=WorkItemMode.SURVEY,
        )

    known, unknown = node("a", WorkItemType.EPIC, None, "Section 4"), node("b", WorkItemType.FEATURE, "a", "Section 4.1")
    tree = WorkItemTree(nodes=[known, unknown, node("r", WorkItemType.REQUIREMENT, "b", "Req")])
    I.name_synthetic_sections(tree, Namer(), known={"4": "Power"})
    assert (known.title, unknown.title, asked) == ("Power", "Asked now", ["b"])
