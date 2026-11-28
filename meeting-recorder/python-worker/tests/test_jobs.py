import json
import time
import wave
from pathlib import Path

import numpy as np
import pytest

from meeting_recorder.jobs import JobRunner, run_summarize_job, run_transcribe_job
from meeting_recorder.stt_engine import Segment

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = ROOT / "templates"


def write_wav(path: Path, seconds: float, amp: float = 0.2) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = int(16000 * seconds)
    x = (amp * np.sin(np.arange(n) * 2 * np.pi * 220 / 16000) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(x.tobytes())


class FakeEngine:
    def __init__(self):
        self.calls = 0

    def transcribe_track(self, samples, on_progress=None):
        self.calls += 1
        dur = len(samples) / 16000
        if on_progress:
            on_progress(dur)
        text = "Привет, это я" if self.calls == 1 else "Здравствуйте, коллеги"
        return [Segment(0.5, min(dur, 2.0), text)]


def meeting(tmp_path: Path, tracks=("mic", "system")) -> Path:
    d = tmp_path / "2026-10-21_10-00-00_abcdef"
    for t in tracks:
        write_wav(d / "audio" / f"{t}.wav", 3.0)
    (d / "meeting.json").write_text(
        json.dumps({"id": "x", "title": "Тест", "status": "transcribing", "started_at": "2026-10-21T10:00:00+03:00"}),
        encoding="utf-8",
    )
    return d


def wait(runner: JobRunner, job_id: str, timeout: float = 10):
    t0 = time.time()
    while time.time() - t0 < timeout:
        job = runner.get(job_id)
        if job.state in ("done", "error"):
            return job
        time.sleep(0.02)
    raise AssertionError("job timeout")


def test_transcribe_job_writes_transcript_and_md(tmp_path):
    d = meeting(tmp_path)
    eng = FakeEngine()
    runner = JobRunner({"transcribe": lambda j, p: run_transcribe_job(j, p, engine_factory=lambda: eng)})
    job = wait(runner, runner.submit("transcribe", str(d), {"final_status": "ready"}).id)
    assert job.state == "done", job.error
    assert job.progress == 100
    merged = json.loads((d / "transcript" / "merged.json").read_text(encoding="utf-8"))
    assert {s["speaker"] for s in merged["segments"]} == {"Вы", "Собеседник"}
    lines = (d / "transcript" / "segments.jsonl").read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 2
    md = (d / "meeting.md").read_text(encoding="utf-8")
    assert "status: ready" in md and "Здравствуйте, коллеги" in md

    # Повторная транскрибация перезаписывает, а не дописывает.
    eng.calls = 0
    wait(runner, runner.submit("transcribe", str(d)).id)
    lines = (d / "transcript" / "segments.jsonl").read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 2


def test_transcribe_job_without_audio_fails_with_message(tmp_path):
    d = tmp_path / "m"
    d.mkdir()
    runner = JobRunner({"transcribe": lambda j, p: run_transcribe_job(j, p, engine_factory=FakeEngine)})
    job = wait(runner, runner.submit("transcribe", str(d)).id)
    assert job.state == "error"
    assert "нет аудио" in job.error


def test_submit_dedups_pending_job(tmp_path):
    d = meeting(tmp_path, ("mic",))
    gate = {"go": False}

    def slow(job, progress):
        while not gate["go"]:
            time.sleep(0.01)
        return {}

    runner = JobRunner({"transcribe": slow})
    a = runner.submit("transcribe", str(d))
    b = runner.submit("transcribe", str(d))
    assert a.id == b.id
    gate["go"] = True
    assert wait(runner, a.id).state == "done"


def test_handler_exception_does_not_kill_runner(tmp_path):
    d = meeting(tmp_path, ("mic",))

    def boom(job, progress):
        raise RuntimeError("сбой модели")

    runner = JobRunner({"transcribe": boom, "ok": lambda j, p: {"fine": True}})
    assert wait(runner, runner.submit("transcribe", str(d)).id).error == "сбой модели"
    assert wait(runner, runner.submit("ok", str(d)).id).result == {"fine": True}


def test_summarize_job_keeps_transcript(tmp_path, monkeypatch):
    monkeypatch.setenv("MR_LLM_MOCK", "1")
    d = meeting(tmp_path, ("mic",))
    eng = FakeEngine()
    runner = JobRunner(
        {
            "transcribe": lambda j, p: run_transcribe_job(j, p, engine_factory=lambda: eng),
            "summarize": lambda j, p: run_summarize_job(j, p, templates_dir=TEMPLATES),
        }
    )
    wait(runner, runner.submit("transcribe", str(d)).id)
    merged_before = (d / "transcript" / "merged.json").read_bytes()
    job = wait(runner, runner.submit("summarize", str(d), {"template": "default"}).id)
    assert job.state == "done", job.error
    assert (d / "transcript" / "merged.json").read_bytes() == merged_before
    md = (d / "meeting.md").read_text(encoding="utf-8")
    assert "## Краткое содержание" in md and "Привет, это я" in md
    # Перетранскрибация не теряет summary.
    wait(runner, runner.submit("transcribe", str(d)).id)
    assert "## Краткое содержание" in (d / "meeting.md").read_text(encoding="utf-8")


def test_summarize_empty_transcript_is_error(tmp_path, monkeypatch):
    monkeypatch.setenv("MR_LLM_MOCK", "1")
    d = tmp_path / "m"
    d.mkdir()
    runner = JobRunner({"summarize": lambda j, p: run_summarize_job(j, p, templates_dir=TEMPLATES)})
    job = wait(runner, runner.submit("summarize", str(d)).id)
    assert job.state == "error" and "пуст" in job.error


def test_job_endpoints(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from meeting_recorder import main

    d = meeting(tmp_path, ("mic",))
    eng = FakeEngine()
    monkeypatch.setattr(main, "_engine_factory", lambda variant: (lambda: eng))
    client = TestClient(main.app)
    r = client.post("/jobs/transcribe", json={"meeting_dir": str(d)})
    assert r.status_code == 202
    job_id = r.json()["id"]
    for _ in range(200):
        state = client.get(f"/jobs/{job_id}").json()
        if state["state"] in ("done", "error"):
            break
        time.sleep(0.02)
    assert state["state"] == "done", state
    assert client.get("/jobs/unknown").status_code == 404
    assert client.post("/jobs/transcribe", json={"meeting_dir": str(tmp_path / "nope")}).status_code == 400
