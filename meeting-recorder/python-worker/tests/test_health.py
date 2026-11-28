from fastapi.testclient import TestClient

from meeting_recorder.main import app

client = TestClient(app)


def test_health_returns_200(tmp_path, monkeypatch):
    monkeypatch.setenv("MEETING_RECORDER_MODELS_DIR", str(tmp_path))
    r = client.get("/health")
    assert r.status_code == 200
    data = r.json()
    assert data["status"] == "ok"
    assert data["version"] == "0.2.0"
    assert data["model_variant"] == "gigaam-v3-e2e-rnnt"
    assert data["model_loaded"] is False


def test_health_maps_legacy_variant(monkeypatch):
    monkeypatch.setenv("MEETING_RECORDER_MODEL_VARIANT", "gigaam-v3-onnx")
    assert client.get("/health").json()["model_variant"] == "gigaam-v3-e2e-rnnt"


def test_legacy_live_endpoints_removed():
    assert client.post("/transcribe_chunk", json={}).status_code == 404
    assert client.post("/merge_transcript", json={}).status_code == 404
