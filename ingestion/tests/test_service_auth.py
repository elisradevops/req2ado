"""Only the orchestrator may call ingestion: every route except the probes needs the shared bearer."""

import pytest
from fastapi.testclient import TestClient

from app import main


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(main.settings, "llm_proxy_bearer", "shared-secret")
    # A bare client: no header of its own.
    return TestClient(main.app, headers={"Authorization": ""})


@pytest.mark.parametrize("header", ["", "Bearer wrong", "shared-secret"])
def test_refuses_a_caller_without_the_bearer(client, header):
    assert client.get("/cache-scope", headers={"Authorization": header}).status_code == 401
    assert client.post("/kb/ingest-item", json={}, headers={"Authorization": header}).status_code == 401


def test_lets_the_orchestrator_through(client):
    assert client.post("/kb/ingest-item", json={}, headers={"Authorization": "Bearer shared-secret"}).status_code == 422


def test_probes_need_no_bearer(client):
    assert client.get("/health").status_code == 200


def test_an_empty_setting_lets_nobody_through_and_stops_the_start(client, monkeypatch):
    monkeypatch.setattr(main.settings, "llm_proxy_bearer", "")
    assert client.get("/cache-scope", headers={"Authorization": "Bearer "}).status_code == 401
    with pytest.raises(RuntimeError, match="LLM_PROXY_BEARER"):
        with client:
            pass
