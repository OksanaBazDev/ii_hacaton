# START_MODULE_CONTRACT
#   PURPOSE: Распознавание целой дорожки встречи: Silero VAD → фразы ≤ 20 с → GigaAM-v3 (ONNX, onnx-asr).
#   SCOPE: load_track, prepare_track, SttEngine.transcribe_track, get_engine (кэш модели под lock).
#   DEPENDS: model_download (пути к файлам моделей)
#   LINKS: M-PY-WORKER, RW-201, docs/core-rework-plan.xml#D-6
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   Segment          — фраза: start/end (сек от начала дорожки), text
#   load_track       — WAV → mono float32 16 kHz
#   prepare_track    — пропуск цифровой тишины, выравнивание громкости тихого микрофона
#   SttEngine        — модель + VAD; transcribe_track(samples, on_progress)
#   get_engine       — один экземпляр на (models_dir, variant), потокобезопасно
# END_MODULE_MAP

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Protocol

import numpy as np

from meeting_recorder.model_download import (
    QUANTIZATION,
    VAD_DIR_NAME,
    is_model_ready,
    normalize_variant,
    variant_dir,
)

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16_000
# Пик ниже — дорожка считается цифровой тишиной (например, loopback без звука).
SILENCE_PEAK = 1e-4
# Тихий микрофон поднимаем до этого уровня 99.9-перцентиля, но не больше MAX_GAIN раз.
TARGET_LEVEL = 0.5
MAX_GAIN = 20.0
VAD_OPTIONS = {
    "min_silence_duration_ms": 500,
    "max_speech_duration_s": 20,
    "min_speech_duration_ms": 250,
    "speech_pad_ms": 100,
}


@dataclass
class Segment:
    start: float
    end: float
    text: str


ProgressFn = Callable[[float], None]


class Recognizer(Protocol):
    def transcribe_track(self, samples: np.ndarray, on_progress: ProgressFn | None = None) -> list[Segment]: ...


class ModelNotReadyError(RuntimeError):
    """Модель не скачана — нужно «Скачать модель» в настройках."""


# START_FUNCTION_load_track
def load_track(path: Path) -> np.ndarray:
    import soundfile as sf

    data, rate = sf.read(str(path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1).astype(np.float32)
    if rate != SAMPLE_RATE:
        mono = _resample_linear(mono, rate, SAMPLE_RATE)
    return mono
# END_FUNCTION_load_track


def _resample_linear(x: np.ndarray, src: int, dst: int) -> np.ndarray:
    # Только для внешних файлов (CLI transcribe <wav>); записи приложения уже 16 kHz.
    n = int(round(len(x) * dst / src))
    if n <= 0:
        return np.zeros(0, dtype=np.float32)
    t = np.linspace(0, len(x) - 1, n)
    return np.interp(t, np.arange(len(x)), x).astype(np.float32)


# START_FUNCTION_prepare_track
def prepare_track(samples: np.ndarray) -> np.ndarray | None:
    """None — дорожка пустая (цифровая тишина). Иначе — с выровненной громкостью."""
    if samples.size == 0:
        return None
    peak = float(np.max(np.abs(samples)))
    if peak < SILENCE_PEAK:
        logger.info(
            "[PyWorker][prepareTrack][BLOCK_TRACK_SILENT] digital silence, skipped",
            extra={"branch": "track_silent", "peak": peak},
        )
        return None
    level = float(np.quantile(np.abs(samples), 0.999))
    gain = min(MAX_GAIN, TARGET_LEVEL / max(level, 1e-6))
    if gain > 1.0:
        samples = np.clip(samples * gain, -1.0, 1.0).astype(np.float32)
        logger.info(
            "[PyWorker][prepareTrack][BLOCK_TRACK_GAIN] quiet track amplified",
            extra={"branch": "track_gain", "gain": round(gain, 2)},
        )
    return samples
# END_FUNCTION_prepare_track


# START_CLASS_SttEngine
class SttEngine:
    def __init__(self, models_dir: Path, variant: str) -> None:
        import onnx_asr

        self.variant = normalize_variant(variant)
        if not is_model_ready(models_dir, self.variant):
            raise ModelNotReadyError(f"модель {self.variant} не скачана в {models_dir}")
        model = onnx_asr.load_model(
            self.variant,
            path=variant_dir(models_dir, self.variant),
            quantization=QUANTIZATION,
        )
        vad = onnx_asr.load_vad("silero", path=models_dir / VAD_DIR_NAME)
        self._model = model.with_vad(vad, **VAD_OPTIONS)
        self._lock = threading.Lock()
        logger.info(
            "[PyWorker][sttEngine][BLOCK_MODEL_LOADED] model loaded",
            extra={"branch": "model_loaded", "variant": self.variant},
        )

    # START_METHOD_transcribe_track
    def transcribe_track(self, samples: np.ndarray, on_progress: ProgressFn | None = None) -> list[Segment]:
        prepared = prepare_track(samples)
        if prepared is None:
            if on_progress:
                on_progress(len(samples) / SAMPLE_RATE)
            return []
        out: list[Segment] = []
        with self._lock:
            for res in self._model.recognize(prepared, sample_rate=SAMPLE_RATE):
                text = (res.text or "").strip()
                if text and any(ch.isalnum() for ch in text):
                    out.append(Segment(start=float(res.start), end=float(res.end), text=text))
                if on_progress:
                    on_progress(float(res.end))
        if on_progress:
            on_progress(len(samples) / SAMPLE_RATE)
        return out
    # END_METHOD_transcribe_track
# END_CLASS_SttEngine


_engine_lock = threading.Lock()
_engines: dict[tuple[str, str], SttEngine] = {}


# START_FUNCTION_get_engine
def get_engine(models_dir: Path, variant: str) -> SttEngine:
    key = (str(Path(models_dir).resolve()), normalize_variant(variant))
    with _engine_lock:
        eng = _engines.get(key)
        if eng is None:
            eng = SttEngine(Path(models_dir), variant)
            _engines[key] = eng
        return eng
# END_FUNCTION_get_engine


def engine_loaded(variant: str) -> bool:
    v = normalize_variant(variant)
    with _engine_lock:
        return any(k[1] == v for k in _engines)
