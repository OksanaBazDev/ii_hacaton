# START_MODULE_CONTRACT
#   PURPOSE: Фоновые задачи воркера (транскрибация встречи, summary) с прогрессом — без долгих HTTP-запросов.
#   SCOPE: JobRunner.submit / get; run_transcribe_job; run_summarize_job.
#   DEPENDS: stt_engine, transcript, markdown_export, summarize
#   LINKS: M-PY-WORKER, RW-203, docs/core-rework-plan.xml#D-7, docs/openapi-worker.yaml
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   Job               — состояние: queued | running | done | error, progress 0..100
#   JobRunner         — один поток-исполнитель, FIFO; повторный submit той же задачи → тот же job
#   run_transcribe_job — audio/mic.wav + audio/system.wav → transcript/* + meeting.md
#   run_summarize_job  — merged.json → summary.json + meeting.md
# END_MODULE_MAP
#
# Rust опрашивает GET /jobs/{id} раз в 2 с. Если воркер перезапустился, id неизвестен (404) —
# Rust ставит задачу заново; результат детерминирован, transcript/ перезаписывается целиком.
# Распознанное начало дорожек кэшируется (stt_cache): повтор/чекпоинт распознаёт только новый звук.

from __future__ import annotations

import json
import logging
import queue
import threading
import time
import traceback
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

TRACKS = ("mic", "system")
MAX_FINISHED_JOBS = 50


@dataclass
class Job:
    id: str
    kind: str
    meeting_dir: str
    params: dict[str, Any] = field(default_factory=dict)
    state: str = "queued"
    progress: int = 0
    message: str = "в очереди"
    error: str | None = None
    result: dict[str, Any] | None = None
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None

    def public(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("params", None)
        return d


ProgressFn = Callable[[int, str], None]
Handler = Callable[[Job, ProgressFn], dict[str, Any]]


# START_CLASS_JobRunner
class JobRunner:
    def __init__(self, handlers: dict[str, Handler]) -> None:
        self._handlers = handlers
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._queue: queue.Queue[str] = queue.Queue()
        self._thread = threading.Thread(target=self._loop, name="mr-jobs", daemon=True)
        self._thread.start()

    # START_METHOD_submit
    def submit(self, kind: str, meeting_dir: str, params: dict[str, Any] | None = None) -> Job:
        if kind not in self._handlers:
            raise ValueError(f"unknown job kind: {kind}")
        key = str(Path(meeting_dir).resolve())
        with self._lock:
            for job in self._jobs.values():
                if job.kind == kind and job.meeting_dir == key and job.state in ("queued", "running"):
                    logger.info(
                        "[PyWorker][jobs][BLOCK_JOB_DEDUP] same job already pending",
                        extra={"branch": "job_dedup", "job_id": job.id, "kind": kind},
                    )
                    return job
            job = Job(id=uuid.uuid4().hex, kind=kind, meeting_dir=key, params=dict(params or {}))
            self._jobs[job.id] = job
            self._trim_locked()
        self._queue.put(job.id)
        logger.info(
            "[PyWorker][jobs][BLOCK_JOB_SUBMIT] job queued",
            extra={"branch": "job_submit", "job_id": job.id, "kind": kind, "meeting_dir": key},
        )
        return job
    # END_METHOD_submit

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def _trim_locked(self) -> None:
        finished = sorted(
            (j for j in self._jobs.values() if j.state in ("done", "error")),
            key=lambda j: j.finished_at or 0,
        )
        for j in finished[: max(0, len(finished) - MAX_FINISHED_JOBS)]:
            self._jobs.pop(j.id, None)

    def _loop(self) -> None:
        while True:
            job_id = self._queue.get()
            job = self.get(job_id)
            if job is None:
                continue
            self._run(job)

    # START_METHOD_run
    def _run(self, job: Job) -> None:
        def progress(pct: int, message: str) -> None:
            with self._lock:
                job.progress = max(job.progress, min(99, int(pct)))
                job.message = message

        with self._lock:
            job.state = "running"
            job.message = "выполняется"
        t0 = time.time()
        try:
            result = self._handlers[job.kind](job, progress)
            with self._lock:
                job.state, job.progress, job.message, job.result = "done", 100, "готово", result
            logger.info(
                "[PyWorker][jobs][BLOCK_JOB_DONE] job finished",
                extra={"branch": "job_done", "job_id": job.id, "kind": job.kind, "sec": round(time.time() - t0, 1)},
            )
        except Exception as exc:  # задача не должна ронять поток исполнителя
            with self._lock:
                job.state, job.error, job.message = "error", str(exc) or type(exc).__name__, "ошибка"
            logger.warning(
                "[PyWorker][jobs][BLOCK_JOB_FAIL] %s",
                exc,
                extra={"branch": "job_fail", "job_id": job.id, "kind": job.kind, "trace": traceback.format_exc()},
            )
        finally:
            with self._lock:
                job.finished_at = time.time()
    # END_METHOD_run
# END_CLASS_JobRunner


# START_FUNCTION_run_transcribe_job
def _sanitize_track_id(track_id: str) -> str:
    """Та же санитизация имени файла, что в mr-ktalk FileTrackSink."""
    return "".join(c if (c.isalnum() or c in "-_") else "_" for c in track_id)


def load_ktalk_sidecar(meeting_dir: Path) -> tuple[dict[str, str], list[tuple[str, Path]]] | None:
    """Если встреча из Толка (audio/ktalk.json): вернуть (participants {key->имя},
    [(label, wav_path)]). label = participant_key для per_speaker, иначе kind (self/mixed).
    None — обычная встреча mic/system."""
    sidecar = meeting_dir / "audio" / "ktalk.json"
    if not sidecar.is_file():
        return None
    data = json.loads(sidecar.read_text(encoding="utf-8"))
    participants = {p["key"]: p.get("display_name", "") for p in data.get("participants", []) if p.get("key")}
    specs: list[tuple[str, Path]] = []
    for tr in data.get("tracks", []):
        track_id = tr.get("track_id")
        if not track_id:
            continue
        kind = tr.get("kind", "per_speaker")
        key = tr.get("participant_key")
        if key:
            label = key                      # есть identity → имя через participants
        elif kind == "mixed" and track_id in timeline_tracks(data):
            label = MIXED_TIMELINE_PREFIX + track_id  # общий микс с таймлайном говорящих → режем по спикерам
        elif kind in ("self", "mixed"):
            label = kind                     # self→«Вы», mixed→«Собеседник»
        else:
            label = track_id                 # per_speaker без identity → уникальная метка (fallback «Спикер»), без коллизий
        specs.append((label, meeting_dir / "audio" / f"{_sanitize_track_id(track_id)}.wav"))
    return participants, specs


MIXED_TIMELINE_PREFIX = "mixed@"


def timeline_tracks(data: dict[str, Any]) -> dict[str, list[tuple[float, str | None]]]:
    """{track_id: [(t_sec, key|None)]} из событий dominant_speaker с привязкой к дорожке
    (Dion: t_ms — позиция в аудио mixed-дорожки). События Толка без track_id сюда не попадают."""
    out: dict[str, list[tuple[float, str | None]]] = {}
    for ev in data.get("events", []):
        tid = ev.get("track_id")
        if tid and ev.get("kind") == "dominant_speaker":
            out.setdefault(tid, []).append((ev.get("t_ms", 0) / 1000.0, ev.get("participant_key")))
    return out


def load_sidecar_timelines(meeting_dir: Path) -> dict[str, list[tuple[float, str | None]]]:
    sidecar = meeting_dir / "audio" / "ktalk.json"
    if not sidecar.is_file():
        return {}
    return timeline_tracks(json.loads(sidecar.read_text(encoding="utf-8")))


def load_track_offsets(meeting_dir: Path) -> dict[str, float]:
    """{имя WAV: сдвиг, сек} — когда дорожка начала звучать относительно самой ранней
    (start_unix_ms сервера). Без отметок — пусто (сдвиг 0, как раньше)."""
    sidecar = meeting_dir / "audio" / "ktalk.json"
    if not sidecar.is_file():
        return {}
    data = json.loads(sidecar.read_text(encoding="utf-8"))
    starts = {
        f"{_sanitize_track_id(t['track_id'])}.wav": t["start_unix_ms"]
        for t in data.get("tracks", [])
        if t.get("track_id") and t.get("start_unix_ms")
    }
    if not starts:
        return {}
    t0 = min(starts.values())
    return {name: (ms - t0) / 1000.0 for name, ms in starts.items()}


# START_FUNCTION_run_transcribe_job
def run_transcribe_job(job: Job, progress: ProgressFn, *, engine_factory: Callable[[], Any]) -> dict[str, Any]:
    from meeting_recorder.markdown_export import write_meeting_md
    from meeting_recorder.stt_cache import open_track, transcribe_incremental
    from meeting_recorder.stt_engine import SAMPLE_RATE
    from meeting_recorder.transcript import build_merged, split_by_timeline, write_transcript_files

    meeting_dir = Path(job.meeting_dir)
    ktalk = load_ktalk_sidecar(meeting_dir)
    if ktalk is not None:
        participants, specs = ktalk
        audio_files = [(label, p) for label, p in specs if p.is_file() and p.stat().st_size > 44]
        if not audio_files:
            raise ValueError("нет аудиодорожек Толка: audio/<track>.wav отсутствуют")
    else:
        participants = None
        audio_files = [
            (t, meeting_dir / "audio" / f"{t}.wav")
            for t in TRACKS
        ]
        audio_files = [(t, p) for t, p in audio_files if p.is_file() and p.stat().st_size > 44]
        if not audio_files:
            raise ValueError("нет аудио: audio/mic.wav и audio/system.wav отсутствуют")

    progress(1, "загрузка модели")
    engine = engine_factory()
    # Список, не dict: несколько дорожек с одной меткой (self/mixed после переподключения) не затирают друг друга.
    # Звук не грузим заранее: дорожки читаются окнами с диска (open_track) — память не растёт с длиной встречи.
    samples = [(label, p, *open_track(p, SAMPLE_RATE)) for label, p in audio_files]
    total_sec = sum(dur for _, _, dur, _ in samples) or 1.0
    done_sec = 0.0
    timelines = load_sidecar_timelines(meeting_dir)
    offsets = load_track_offsets(meeting_dir)
    tracks: dict[str, list[tuple[float, float, str]]] = {}
    for track, path, duration, read in samples:
        base = done_sec

        def on_progress(sec: float, base: float = base, track: str = track) -> None:
            progress(int(2 + 95 * (base + sec) / total_sec), f"распознавание: {track}")

        raw = transcribe_incremental(
            engine, meeting_dir, path, duration, read,
            variant=str(job.params.get("variant") or ""), on_progress=on_progress,
        )
        # Общий микс с таймлайном говорящих (Dion) → фразы по участникам (таймлайн — в координатах дорожки),
        # затем сдвиг на старт дорожки, чтобы дорожки, начавшиеся в разное время, легли на одну шкалу.
        if track.startswith(MIXED_TIMELINE_PREFIX):
            parts = split_by_timeline(raw, timelines.get(track[len(MIXED_TIMELINE_PREFIX):], []))
        else:
            parts = {track: raw}
        shift = offsets.get(path.name, 0.0)
        for who, part in parts.items():
            tracks.setdefault(who or "mixed", []).extend((a + shift, b + shift, x) for a, b, x in part)
        segs = raw
        done_sec = base + duration
        logger.info(
            "[PyWorker][transcribeJob][BLOCK_TRACK_DONE] track transcribed",
            extra={"branch": "track_done", "track": track, "segments": len(segs)},
        )
    merged = build_merged(tracks, participants)
    write_transcript_files(meeting_dir, tracks, merged, participants)
    md = write_meeting_md(meeting_dir, status=job.params.get("final_status", "ready"))
    return {
        "segment_count": merged["segment_count"],
        "raw_segment_count": merged["raw_segment_count"],
        "bleed_dropped": merged["bleed_dropped"],
        "tracks": {t: len(v) for t, v in tracks.items()},
        "md_path": str(md),
    }
# END_FUNCTION_run_transcribe_job


# START_FUNCTION_run_summarize_job
def run_summarize_job(job: Job, progress: ProgressFn, *, templates_dir: Path) -> dict[str, Any]:
    from meeting_recorder.llm_client import LlmConfig, llm_config_from_dict
    from meeting_recorder.summarize import summarize_meeting

    progress(5, "запрос к LLM")
    overrides = job.params.get("llm_overrides") or {}
    cfg = llm_config_from_dict(overrides) if overrides else LlmConfig()
    return summarize_meeting(Path(job.meeting_dir), templates_dir, job.params.get("template") or "default", cfg)
# END_FUNCTION_run_summarize_job
