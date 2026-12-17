# ingestion/tests/kb/test_ingest_drive_item_route.py
from fastapi.testclient import TestClient

import app.main as main
from app.kb.graph_client import GraphApiError, GraphClient
from app.kb.ingest_service import IngestResult

client = TestClient(main.app)

BODY = {
    "drive_id": "drive-1",
    "item_id": "item-1",
    "user_id": "Project\\Area1",
    "retrieval_mode": "always_include",
    # The orchestrator always sends the acting user's own token (owner finding, 2026-11-26: no server-wide SharePoint identity).
    "graph_token": "user-token",
}


def _result() -> IngestResult:
    return IngestResult(
        document_name="guide.docx",
        driveitem_id="item-1",
        mime_type=None,
        size_bytes=10,
        chunks_stored=3,
        skipped_unchanged=False,
        chunks_in_store=3,
    )


def test_ingest_drive_item_route_forwards_the_request_to_the_service(monkeypatch) -> None:
    captured = {}

    def fake_ingest_drive_item(
        drive_id, item_id, user_id, doc_type, graph_client, embed_client, vector_store, **kwargs
    ):
        captured.update(
            drive_id=drive_id, item_id=item_id, user_id=user_id, doc_type=doc_type, kwargs=kwargs
        )
        return _result()

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    response = client.post("/kb/ingest-drive-item", json={**BODY, "doc_type": "SRD"})

    assert response.status_code == 200
    assert response.json()["document_name"] == "guide.docx"
    assert captured["drive_id"] == "drive-1"
    assert captured["item_id"] == "item-1"
    assert captured["user_id"] == "Project\\Area1"
    assert captured["doc_type"] == "SRD"
    assert captured["kwargs"]["retrieval_mode"] == "always_include"


def test_ingest_drive_item_route_uses_the_token_in_the_request(monkeypatch) -> None:
    seen = {}

    def fake_ingest_drive_item(drive_id, item_id, user_id, doc_type, graph_client, *args, **kwargs):
        seen["token"] = graph_client.token
        return _result()

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    client.post("/kb/ingest-drive-item", json={**BODY, "graph_token": "vault-token"})

    assert seen["token"] == "vault-token"


def test_ingest_drive_item_route_answers_400_for_a_file_that_cannot_be_ingested(
    monkeypatch,
) -> None:

    def fake_ingest_drive_item(*args, **kwargs):
        raise ValueError("file exceeds 52428800-byte limit: 60000000")

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    response = client.post("/kb/ingest-drive-item", json=BODY)

    assert response.status_code == 400
    assert "exceeds" in response.json()["detail"]


def test_ingest_drive_item_route_passes_401_403_404_through_and_folds_the_rest_into_502(
    monkeypatch,
) -> None:

    def raising(status):
        def fake(*args, **kwargs):
            raise GraphApiError(status, "boom")

        return fake

    for upstream, expected in [(401, 401), (403, 403), (404, 404), (429, 502), (503, 502)]:
        monkeypatch.setattr("app.main.ingest_drive_item", raising(upstream))
        assert client.post("/kb/ingest-drive-item", json=BODY).status_code == expected


def test_graph_client_is_the_one_the_route_builds(monkeypatch) -> None:
    seen = {}

    def fake_ingest_drive_item(drive_id, item_id, user_id, doc_type, graph_client, *args, **kwargs):
        seen["is_graph_client"] = isinstance(graph_client, GraphClient)
        return _result()

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    client.post("/kb/ingest-drive-item", json=BODY)

    assert seen["is_graph_client"] is True


def test_ingest_drive_item_route_refuses_a_request_without_a_users_token_even_with_a_server_token(monkeypatch) -> None:
    """No SharePoint call is ever made with a server-wide identity: SHAREPOINT_TOKEN / GRAPH_TOKEN in the environment is ignored."""
    monkeypatch.setenv("SHAREPOINT_TOKEN", "server-token")
    called = []
    monkeypatch.setattr("app.main.ingest_drive_item", lambda *a, **k: called.append(1))

    response = client.post("/kb/ingest-drive-item", json={k: v for k, v in BODY.items() if k != "graph_token"})

    assert response.status_code == 424
    assert "not connected" in response.json()["detail"]
    assert not called


def test_ingest_drive_item_route_forwards_the_ocr_languages(monkeypatch) -> None:
    seen = {}

    def fake_ingest_drive_item(*args, **kwargs):
        seen["languages"] = kwargs.get("languages")
        return _result()

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    response = client.post("/kb/ingest-drive-item", json={**BODY, "languages": "heb+eng"})

    assert response.status_code == 200
    assert seen["languages"] == "heb+eng"


def test_ingest_drive_item_route_refuses_ocr_languages_that_are_not_language_codes(monkeypatch) -> None:
    monkeypatch.setattr("app.main.ingest_drive_item", lambda *a, **k: _result())

    response = client.post("/kb/ingest-drive-item", json={**BODY, "languages": "eng --psm 0"})

    assert response.status_code == 422


def test_ingest_drive_item_route_reads_comma_separated_ocr_languages_as_tesseract_does(monkeypatch) -> None:
    # The Helm values write OCR_LANGUAGES as "eng,heb"; Tesseract only loads "eng+heb".
    seen = {}

    def fake_ingest_drive_item(*args, **kwargs):
        seen["languages"] = kwargs.get("languages")
        return _result()

    monkeypatch.setattr("app.main.ingest_drive_item", fake_ingest_drive_item)

    response = client.post("/kb/ingest-drive-item", json={**BODY, "languages": "eng,heb"})

    assert response.status_code == 200
    assert seen["languages"] == "eng+heb"
