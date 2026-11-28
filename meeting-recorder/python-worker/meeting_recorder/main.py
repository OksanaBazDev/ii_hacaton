# START_MODULE_CONTRACT
#   PURPOSE: HTTP worker 127.0.0.1:17341 — STT (GigaAM-v3 ONNX + Silero VAD) и LLM summary.
#   SCOPE: health, модели (статус/загрузка/отмена/удаление), jobs (transcribe/summarize), llm/test.
#   DEPENDS: jobs, model_download, stt_engine, llm_client
#   LINKS: M-PY-WORKER, RW-203, docs/openapi-worker.yaml
# END_MODULE_CONTRACT
#
# START_CHANGE_SUMMARY
#   Phase-RW: удалены /transcribe_chunk, /merge_transcript и синхронный /summarize (живые 5-с чанки
#   с 30-с таймаутами). Вместо них — фоновые задачи /jobs/* с прогрессом.
#   Docker: MR_PATH_MAP переводит meeting_dir хоста в путь внутри контейнера (map_host_path).
# END_CHANGE_SUMMARY

from __future__ import annotations

import logging
import os
import posixpath
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from meeting_recorder.jobs import JobRunner, run_summarize_job, run_transcribe_job
from meeting_recorder.model_download import (
    DEFAULT_VARIANT,
    VALID_VARIANTS,
    cancel_download_in_dir,
    delete_model_variant,
    is_download_active,
    is_model_ready,
    list_variants_status,
    normalize_variant,
    read_download_progress,
    start_download_async,
)

logger = logging.getLogger(__name__)

VERSION = "0.2.0"
app = FastAPI(title="Meeting Recorder Worker", version=VERSION)

DEFAULT_MODELS_DIR = Path("./data/models")
DEFAULT_TEMPLATES_DIR = Path("./data/templates")


def models_dir() -> Path:
    return Path(os.environ.get("MEETING_RECORDER_MODELS_DIR", DEFAULT_MODELS_DIR))


def templates_dir() -> Path:
    return Path(os.environ.get("MEETING_RECORDER_TEMPLATES_DIR", DEFAULT_TEMPLATES_DIR))


def current_variant() -> str:
    return normalize_variant(os.environ.get("MEETING_RECORDER_MODEL_VARIANT", DEFAULT_VARIANT))


def _engine_factory(variant: str):
    from meeting_recorder.stt_engine import get_engine

    return lambda: get_engine(models_dir(), variant)


def _transcribe_handler(job, progress):
    variant = normalize_variant(job.params.get("variant") or current_variant())
    return run_transcribe_job(job, progress, engine_factory=_engine_factory(variant))


def _summarize_handler(job, progress):
    return run_summarize_job(job, progress, templates_dir=templates_dir())


runner = JobRunner({"transcribe": _transcribe_handler, "summarize": _summarize_handler})


class HealthResponse(BaseModel):
    status: str
    version: str
    model_variant: str | None = None
    # Файлы модели скачаны (исторически поле называлось так; UI показывает «модель готова»).
    model_loaded: bool = False
    model_in_memory: bool = False


class DownloadModelRequest(BaseModel):
    variant: str = Field(..., description="ID варианта GigaAM")
    models_dir: str | None = None


class DownloadModelResponse(BaseModel):
    variant: str
    status: str
    ready: bool = False
    message: str | None = None


class TranscribeJobRequest(BaseModel):
    meeting_dir: str
    variant: str | None = None
    final_status: str | None = None


class SummarizeJobRequest(BaseModel):
    meeting_dir: str
    template: str | None = None
    llm_overrides: dict[str, Any] | None = None


class LlmTestRequest(BaseModel):
    llm_overrides: dict[str, Any] | None = None


class LlmTestResponse(BaseModel):
    status: str
    sample: str


@app.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    from meeting_recorder.stt_engine import engine_loaded

    variant = current_variant()
    return HealthResponse(
        status="ok",
        version=VERSION,
        model_variant=variant,
        model_loaded=is_model_ready(models_dir(), variant),
        model_in_memory=engine_loaded(variant),
    )


@app.get("/models/status")
def get_models_status(models_dir: str | None = None) -> dict:
    return {"variants": list_variants_status(_target_dir(models_dir))}


def _target_dir(explicit: str | None) -> Path:
    return Path(explicit) if explicit else models_dir()


def _check_variant(variant: str) -> None:
    if variant not in VALID_VARIANTS:
        raise HTTPException(status_code=400, detail="unknown variant")


@app.post("/download_model", response_model=DownloadModelResponse, status_code=202)
def post_download_model(body: DownloadModelRequest) -> DownloadModelResponse:
    variant = normalize_variant(body.variant)
    target_dir = _target_dir(body.models_dir)
    if is_model_ready(target_dir, variant):
        return DownloadModelResponse(variant=variant, status="ready", ready=True, message="Модель уже скачана.")
    if is_download_active(variant):
        return DownloadModelResponse(variant=variant, status="already_running", message="Загрузка уже выполняется.")
    state = start_download_async(target_dir, variant)
    return DownloadModelResponse(variant=variant, status=state, message="Загрузка запущена в фоне.")


@app.post("/download_model/cancel")
def post_download_model_cancel(variant: str, models_dir: str | None = None) -> dict:
    _check_variant(variant)
    return {"variant": variant, "cancelled": cancel_download_in_dir(_target_dir(models_dir), variant)}


@app.delete("/download_model")
def delete_download_model(variant: str, models_dir: str | None = None) -> dict:
    _check_variant(variant)
    delete_model_variant(_target_dir(models_dir), variant)
    return {"variant": variant, "deleted": True}


@app.get("/download_model/progress")
def get_download_model_progress(variant: str, models_dir: str | None = None) -> dict:
    variant = normalize_variant(variant)
    target_dir = _target_dir(models_dir)
    data = read_download_progress(target_dir, variant)
    ready = is_model_ready(target_dir, variant)
    if data is None:
        return {"variant": variant, "percent": 0, "message": "нет активной загрузки", "phase": "idle", "ready": ready}
    data["ready"] = ready
    return data


def map_host_path(path: str, mapping: str | None = None) -> str:
    """Воркер в Docker: recorder шлёт пути хоста (C:\\...\\data\\meetings\\x), контейнер видит /data/...
    MR_PATH_MAP="C:/.../data=/data;D:/other=/other" — префикс хоста → префикс контейнера."""
    mapping = os.environ.get("MR_PATH_MAP", "") if mapping is None else mapping
    # recorder склеивает home + "./data/meetings" → "C:\...\recorder\./data/meetings\<id>"
    norm = posixpath.normpath(path.replace("\\", "/"))
    for pair in filter(None, (p.strip() for p in mapping.split(";"))):
        host, sep, inner = pair.partition("=")
        if not sep:
            continue
        host = host.replace("\\", "/").rstrip("/")
        if norm.lower() == host.lower() or norm.lower().startswith(host.lower() + "/"):
            return inner.rstrip("/") + norm[len(host):]
    return path


def _meeting_dir(path: str) -> str:
    p = Path(map_host_path(path))
    if not p.is_dir():
        raise HTTPException(status_code=400, detail="meeting_dir not found")
    return str(p)


# START_BLOCK_JOB_ENDPOINTS
@app.post("/jobs/transcribe", status_code=202)
def post_job_transcribe(body: TranscribeJobRequest) -> dict:
    params = {"variant": body.variant, "final_status": body.final_status or "ready"}
    return runner.submit("transcribe", _meeting_dir(body.meeting_dir), params).public()


@app.post("/jobs/summarize", status_code=202)
def post_job_summarize(body: SummarizeJobRequest) -> dict:
    params = {"template": body.template, "llm_overrides": body.llm_overrides}
    return runner.submit("summarize", _meeting_dir(body.meeting_dir), params).public()


@app.get("/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = runner.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return job.public()
# END_BLOCK_JOB_ENDPOINTS


@app.post("/llm/test", response_model=LlmTestResponse)
def post_llm_test(body: LlmTestRequest) -> LlmTestResponse:
    from meeting_recorder.llm_client import LlmClient, LlmConfig, llm_config_from_dict

    llm_data = body.llm_overrides or {}
    llm_cfg = llm_config_from_dict(llm_data) if llm_data else LlmConfig()
    try:
        with LlmClient(llm_cfg) as client:
            sample = client.test_connection()
    except ValueError as exc:
        logger.warning("[PyWorker][llmTest][BLOCK_LLM_TEST_FAIL] %s", exc, extra={"branch": "llm_test_fail"})
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    logger.info("[PyWorker][llmTest][BLOCK_LLM_TEST_OK] connection test ok", extra={"branch": "llm_test_ok"})
    return LlmTestResponse(status="ok", sample=sample[:200])


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=17341)
