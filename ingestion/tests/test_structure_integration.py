"""Candidate C in the job pipeline, offline: the reading session, both modes building from one reading, the canonical guard, the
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
    monkeypatch.setattr(settings, "structure_engine", "candidate_c")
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


def test_enrichment_cannot_change_the_canonical_reading(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    tree = I.canonical_tree(_with_reading(doc, contract), mode=build_baseline_tree.__globals__["WorkItemMode"].SURVEY)
    requirement = next(n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT)
    original = (requirement.statement, requirement.customer_id)
    requirement.statement, requirement.customer_id = "changed", "X-1"
    I.finalize_canonical(tree, doc)
    assert (requirement.statement, requirement.customer_id) == original
    assert any(w.kind == WarningKind.CANONICAL_CHANGE_REVERTED for w in tree.warnings)


def test_no_model_is_qualified_for_any_feature_until_the_deployment_says_so() -> None:
    from app.config import Settings

    defaults = Settings()
    for feature in ("structure", "kb_scoring", "duplicate_judge", "conflict_judge"):
        assert getattr(defaults, f"{feature}_qualified_models") == []
        assert not defaults.qualified_for(feature, "claude-opus-5-5")
    assert not defaults.qualified_for("structure", None)


def test_a_reading_by_an_unqualified_model_waits_for_a_persons_confirmation(engine_on, monkeypatch) -> None:  # noqa: ANN001
    monkeypatch.setattr(settings, "structure_qualified_models", ["claude-opus-5-5"])  # this deployment's probe results
    doc, contract = _doc_and_contract("d5_multi")
    qualified = build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract, model="claude-opus-5-5"))
    unqualified = build_baseline_tree(_with_reading(doc.model_copy(deep=True), contract, model="some-new-model"))
    assert not any(w.kind == WarningKind.STRUCTURE_MODEL_UNQUALIFIED for w in qualified.warnings)
    assert [w.kind for w in unqualified.warnings if w.kind == WarningKind.STRUCTURE_MODEL_UNQUALIFIED] == [WarningKind.STRUCTURE_MODEL_UNQUALIFIED]


def test_a_coded_line_that_is_not_a_requirement_still_blocks_the_write(engine_on) -> None:  # noqa: ANN001
    doc, contract = _doc_and_contract("d5_multi")
    contract = {**contract, "findings": [{"code": "coded_unit_not_a_requirement", "unit": 3, "blocks_write": True}]}
    tree = build_baseline_tree(_with_reading(doc, contract))
    assert any(w.kind == WarningKind.REQUIREMENTS_NOT_ITEMS for w in tree.warnings)


# -- the HTTP routes -----------------------------------------------------------------------------------------------------------------


client = TestClient(main.app)


def test_the_routes_refuse_until_the_engine_and_its_storage_are_both_enabled(monkeypatch) -> None:  # noqa: ANN001
    doc, _ = _doc_and_contract("d5_multi")
    body = {"doc": doc.model_dump(mode="json"), "file_sha256": "h", "model": "m", "user_id": "u"}
    monkeypatch.setattr(settings, "structure_engine", "candidate_c")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", False)  # storage not authorised: no reading is kept
    response = client.post("/structure/reading", json=body)
    assert response.status_code == 409 and response.json()["detail"]["code"] == "disabled"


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
    assert attached | listed == {t.id for t in doc.tables} and attached  # every table attached or listed, none dropped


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

    # A Settings change after submit (engine off, another qualified-model list) never changes the job's structure.
    monkeypatch.setattr(settings, "structure_engine", "legacy")
    monkeypatch.setattr(settings, "structure_qualified_models", [])
    assert _shape(build_baseline_tree(queued.model_copy(deep=True))) == _shape(standard)
    assert calls["n"] == 1

    # With the engine off, the routes refuse (an open wizard's submit is refused, never served from the legacy flow silently).
    assert client.post("/structure/reading/claim", json=claim).json()["detail"]["code"] == "disabled"
    monkeypatch.setattr(settings, "structure_engine", "candidate_c")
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


# -- per-feature model qualification: an unqualified model still runs, its output is marked as not validated --------------------------


def test_scores_and_conflict_checks_by_an_unqualified_model_are_marked_not_validated(monkeypatch) -> None:  # noqa: ANN001
    from app.canonical.model import SourceRef
    from app.leveling.llm_leveling import _unqualified_model_notices
    from app.workitem.model import WorkItemMode, WorkItemNode

    ref = SourceRef(document_path="x.md", start_offset=0, end_offset=1, section_path=[])
    node = WorkItemNode(
        local_id="r", parent_local_id=None, type=WorkItemType.REQUIREMENT, title="t", description="d", source_ref=ref,
        mode=WorkItemMode.SURVEY, quality_score=80,
    )  # fmt: skip
    kinds = [w.kind for w in _unqualified_model_notices([node], "model-x", conflicts_checked=True)]
    assert kinds == [WarningKind.SCORING_MODEL_UNQUALIFIED, WarningKind.JUDGE_MODEL_UNQUALIFIED]

    # Qualified for scoring only: the conflict notice stays (one feature's result says nothing about another's).
    monkeypatch.setattr(settings, "kb_scoring_qualified_models", ["model-x"])
    kinds = [w.kind for w in _unqualified_model_notices([node], "model-x", conflicts_checked=True)]
    assert kinds == [WarningKind.JUDGE_MODEL_UNQUALIFIED]
    assert node.quality_score == 80  # nothing is changed or hidden

    unscored = node.model_copy(update={"quality_score": None})
    assert _unqualified_model_notices([unscored], "model-x", conflicts_checked=False) == []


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
