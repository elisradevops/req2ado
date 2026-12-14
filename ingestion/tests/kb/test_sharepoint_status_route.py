# ingestion/tests/kb/test_sharepoint_status_route.py
import logging

import pytest
from fastapi.testclient import TestClient

from app.kb.graph_client import GraphApiError, GraphClient
from app.main import app

client = TestClient(app)


def test_status_is_not_configured_without_a_users_token_even_with_a_server_token(monkeypatch) -> None:
    """Each user connects their own token (owner finding, 2026-11-26): a token in the environment is never anyone's connection."""
    monkeypatch.setenv("SHAREPOINT_TOKEN", "server-token")
    monkeypatch.setenv("GRAPH_TOKEN", "server-token")

    response = client.post("/kb/sharepoint/status", json={})

    assert response.status_code == 200
    assert response.json() == {"status": "not_configured", "expires_in_seconds": None}


def test_status_checks_the_token_in_the_request(monkeypatch) -> None:
    captured = {}

    def fake_validate(self) -> None:
        captured["token"] = self.token

    monkeypatch.setattr(GraphClient, "validate", fake_validate)

    response = client.post("/kb/sharepoint/status", json={"graph_token": "user-token"})

    assert response.status_code == 200
    assert response.json()["status"] == "valid"
    assert captured["token"] == "user-token"


def test_status_is_invalid_on_a_401_from_graph(monkeypatch) -> None:
    def fake_validate(self) -> None:
        raise GraphApiError(401, "token expired or invalid")

    monkeypatch.setattr(GraphClient, "validate", fake_validate)

    response = client.post("/kb/sharepoint/status", json={"graph_token": "user-token"})

    assert response.status_code == 200
    assert response.json()["status"] == "invalid"


def test_status_is_unreachable_on_a_502_class_graph_failure(monkeypatch) -> None:
    def fake_validate(self) -> None:
        raise GraphApiError(502, "could not reach Microsoft Graph")

    monkeypatch.setattr(GraphClient, "validate", fake_validate)

    response = client.post("/kb/sharepoint/status", json={"graph_token": "user-token"})

    assert response.status_code == 200
    assert response.json()["status"] == "unreachable"



@pytest.mark.parametrize(
    ("status", "kind", "result"),
    [(502, "tls", "unreachable"), (502, "dns", "unreachable"), (502, "timeout", "unreachable"), (502, "network", "unreachable"),
     (503, "http", "unreachable"), (401, "http", "invalid")],
)  # fmt: skip
def test_a_failed_status_check_logs_its_kind_and_status_never_the_token(monkeypatch, caplog, status: int, kind: str, result: str) -> None:
    # Production 2026-12-14: the badge said "not reachable" and nothing in the log said why (a missing CA certificate).
    def fake_validate(self) -> None:
        raise GraphApiError(status, "could not reach Microsoft Graph (graph.microsoft.com)", kind)

    monkeypatch.setattr(GraphClient, "validate", fake_validate)
    with caplog.at_level(logging.WARNING):
        response = client.post("/kb/sharepoint/status", json={"graph_token": "secret-user-token"})

    assert response.json()["status"] == result
    [record] = [r for r in caplog.records if "SharePoint status check failed" in r.getMessage()]
    assert f"kind={kind}" in record.getMessage() and f"status={status}" in record.getMessage()
    assert "secret-user-token" not in caplog.text
