import os

from fastapi.testclient import TestClient

from meeting_recorder.main import app


def test_llm_test_endpoint_mock_only_when_env_set():
    os.environ["MR_LLM_MOCK"] = "1"
    client = TestClient(app)
    resp = client.post("/llm/test", json={})
    assert resp.status_code == 400
    assert "API-ключ" in resp.json()["detail"]
    del os.environ["MR_LLM_MOCK"]


def test_llm_test_endpoint_requires_api_key():
    client = TestClient(app)
    resp = client.post(
        "/llm/test",
        json={"llm_overrides": {"base_url": "https://api.example/v1", "api_key": ""}},
    )
    assert resp.status_code == 400
    detail = resp.json()["detail"]
    assert "API-ключ" in detail or "ключ" in detail.lower()
