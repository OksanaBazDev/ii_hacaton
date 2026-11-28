# START_MODULE_CONTRACT
#   PURPOSE: Инкрементальное распознавание дорожки окнами: память не зависит от длины встречи, распознанное
#            начало берётся из кэша, STT — только по новому звуку.
#   SCOPE: open_track (длительность + чтение окна с диска → 16 кГц моно), transcribe_incremental
#          (кэш transcript/.stt-cache/<wav>.json: модель, граница «зафиксировано до», фразы).
#   DEPENDS: stt_engine (SAMPLE_RATE, engine.transcribe_track)
#   LINKS: M-PY-WORKER. Живые встречи ВКС перетранскрибируются каждые 30 с по растущему WAV — без кэша
#          каждый проход шёл с нуля; кэш же даёт продолжение после падения воркера. Окна: дорожки ВКС
#          пишутся в 48 кГц, 2,5 ч = ~900 МБ; целиком в float32 + пересэмплирование не помещались в 4 ГБ (OOM).
# END_MODULE_CONTRACT
#
# Дорожка читается окнами по WINDOW_SEC. В окне фиксируются фразы, закончившиеся раньше чем за EDGE_SEC до его
# конца (фраза у края могла быть разрезана окном); следующее окно начинается с конца последней зафиксированной
# фразы (пауза по VAD). В последнем окне не фиксируется хвост TAIL_SEC — запись могла оборваться посреди фразы
# и дописаться на следующем чекпоинте. Граница и фразы сохраняются после каждого окна.

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, Callable

import numpy as np

logger = logging.getLogger(__name__)

CACHE_DIR = ".stt-cache"
CACHE_VERSION = 1
TAIL_SEC = 15.0
WINDOW_SEC = 300.0
EDGE_SEC = 5.0

Raw = list[tuple[float, float, str]]
Reader = Callable[[float, float], np.ndarray]


# START_FUNCTION_open_track
def open_track(wav: Path, target_rate: int) -> tuple[float, Reader]:
    """(длительность, чтение окна [a, b) секунд → float32 моно target_rate) — без загрузки файла целиком."""
    import soundfile as sf

    info = sf.info(str(wav))
    rate = info.samplerate

    def read(a: float, b: float) -> np.ndarray:
        data, _ = sf.read(str(wav), start=int(a * rate), stop=int(b * rate), dtype="float32", always_2d=True)
        mono = data[:, 0] if data.shape[1] == 1 else data.mean(axis=1, dtype=np.float32)
        return _to_rate(mono, rate, target_rate)

    return info.frames / rate, read
# END_FUNCTION_open_track


def _to_rate(x: np.ndarray, src: int, dst: int) -> np.ndarray:
    if src == dst or x.size == 0:
        return x
    if src % dst == 0:  # 48 → 16 кГц: среднее по k отсчётов (простой ФНЧ + прореживание)
        k = src // dst
        n = x.size // k
        return x[: n * k].reshape(n, k).mean(axis=1, dtype=np.float32)
    n = int(round(x.size * dst / src))
    return np.interp(np.linspace(0, x.size - 1, n), np.arange(x.size), x).astype(np.float32)


def _cache_path(meeting_dir: Path, wav: Path) -> Path:
    return meeting_dir / "transcript" / CACHE_DIR / f"{wav.name}.json"


def _load(path: Path, variant: str, total_sec: float) -> tuple[float, Raw]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0.0, []
    until = float(data.get("until", 0.0))
    # другая модель / формат или файл стал короче (перезаписан) — с нуля
    if data.get("v") != CACHE_VERSION or data.get("variant") != variant or until > total_sec:
        return 0.0, []
    return until, [(float(a), float(b), str(t)) for a, b, t in data.get("segments", [])]


def _save(path: Path, variant: str, until: float, segments: Raw) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps({"v": CACHE_VERSION, "variant": variant, "until": until, "segments": segments}, ensure_ascii=False),
        encoding="utf-8",
    )
    tmp.replace(path)


# START_FUNCTION_transcribe_incremental
def transcribe_incremental(
    engine: Any,
    meeting_dir: Path,
    wav: Path,
    total: float,
    read: Reader,
    *,
    variant: str,
    on_progress: Callable[[float], None] | None = None,
) -> Raw:
    """Все фразы дорожки (секунды от её начала): зафиксированные из кэша + распознанные заново."""
    path = _cache_path(meeting_dir, wav)
    until, committed = _load(path, variant, total)
    start_from = until
    while True:
        end = min(total, until + WINDOW_SEC)
        final = end >= total
        base = until

        def shifted(sec: float, base: float = base) -> None:
            if on_progress:
                on_progress(base + sec)

        segs = [(base + s.start, base + s.end, s.text) for s in engine.transcribe_track(read(base, end), shifted)]
        horizon = total - TAIL_SEC if final else end - EDGE_SEC
        settled = [s for s in segs if s[1] <= horizon]
        pending = [s for s in segs if s[1] > horizon]
        if settled:
            new_until = settled[-1][1]
        elif not pending:
            new_until = max(until, horizon)  # тишина — двигаем границу
        else:
            new_until = until
        if not final and new_until <= until:
            # одна фраза на всё окно — принимаем как есть, иначе не сдвинемся
            settled, pending, new_until = segs, [], end
        if new_until > until:
            committed = committed + settled
            until = new_until
            _save(path, variant, until, committed)
        if final:
            logger.info(
                "[PyWorker][sttCache][BLOCK_INCREMENTAL] track pass",
                extra={"branch": "stt_incremental", "wav": wav.name, "from_sec": round(start_from, 1),
                       "total_sec": round(total, 1), "segments": len(committed) + len(pending)},
            )
            return committed + pending
# END_FUNCTION_transcribe_incremental
