import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from meeting_recorder import model_download as md
from meeting_recorder.main import app


def fake_hub(monkeypatch, calls: list[str]):
    import huggingface_hub

    def fake_download(repo_id: str, filename: str, local_dir: str) -> str:
        calls.append(f"{repo_id}/{filename}")
        p = Path(local_dir) / filename
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x" * 16)
        (Path(local_dir) / ".cache").mkdir(exist_ok=True)
        return str(p)

    class NoApi:
        def model_info(self, *a, **k):
            raise OSError("offline")

    monkeypatch.setattr(huggingface_hub, "hf_hub_download", fake_download)
    monkeypatch.setattr(huggingface_hub, "HfApi", NoApi)


def test_download_model_fetches_variant_and_vad(tmp_path: Path, monkeypatch):
    calls: list[str] = []
    fake_hub(monkeypatch, calls)
    assert not md.is_model_ready(tmp_path, "gigaam-v3-e2e-rnnt")
    reports: list[int] = []
    md.download_model("gigaam-v3-e2e-rnnt", tmp_path, progress=lambda p, m: reports.append(p))
    assert md.is_model_ready(tmp_path, "gigaam-v3-e2e-rnnt")
    assert "istupakov/silero-vad-onnx/silero_vad.onnx" in calls
    assert "istupakov/gigaam-v3-onnx/v3_e2e_rnnt_encoder.int8.onnx" in calls
    assert not (tmp_path / "gigaam-v3-e2e-rnnt" / ".cache").exists()
    assert reports[-1] == 100
    # Повторная загрузка ничего не качает.
    calls.clear()
    md.download_model("gigaam-v3-e2e-rnnt", tmp_path)
    assert calls == []


def test_legacy_variant_maps_to_default():
    assert md.normalize_variant("gigaam-v3-long-pytorch") == "gigaam-v3-e2e-rnnt"
    assert md.normalize_variant("gigaam-v3-e2e-ctc") == "gigaam-v3-e2e-ctc"
    assert md.variant_dir(Path("m"), "gigaam-v3-onnx") == Path("m") / "gigaam-v3-e2e-rnnt"


def test_download_endpoint_runs_in_background(tmp_path: Path, monkeypatch):
    fake_hub(monkeypatch, [])
    client = TestClient(app)
    r = client.post("/download_model", json={"variant": "gigaam-v3-e2e-ctc", "models_dir": str(tmp_path)})
    assert r.status_code == 202
    assert r.json()["status"] in ("started", "already_running")
    for _ in range(100):
        pr = client.get("/download_model/progress", params={"variant": "gigaam-v3-e2e-ctc", "models_dir": str(tmp_path)})
        if pr.json().get("ready"):
            break
        time.sleep(0.05)
    assert md.is_model_ready(tmp_path, "gigaam-v3-e2e-ctc")
    status = client.get("/models/status", params={"models_dir": str(tmp_path)}).json()["variants"]
    assert {v["variant"] for v in status} == set(md.VALID_VARIANTS)
    assert next(v for v in status if v["variant"] == "gigaam-v3-e2e-ctc")["ready"] is True


def test_delete_unknown_variant(tmp_path: Path):
    with pytest.raises(ValueError):
        md.delete_model_variant(tmp_path, "unknown-model")
