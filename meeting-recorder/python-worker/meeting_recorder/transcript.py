# START_MODULE_CONTRACT
#   PURPOSE: Сборка транскрипта встречи из фраз дорожек mic («Вы») и system («Собеседник»).
#   SCOPE: filter_mic_bleed, build_merged, write_transcript_files, load_merged.
#   DEPENDS: нет
#   LINKS: M-PY-WORKER, RW-202, docs/core-rework-plan.xml#D-7,D-8
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   SPEAKER_BY_TRACK   — mic → «Вы», system → «Собеседник»
#   filter_mic_bleed   — убрать mic-фразы, повторяющие system (звук колонок попал в микрофон)
#   build_merged       — сортировка по времени + абзацы одного спикера
#   write_transcript_files — transcript/segments.jsonl (сырые) и transcript/merged.json
#   split_by_timeline  — разрезать фразы общего микса по говорящим из таймлайна SFU (Dion VAD)
# END_MODULE_MAP
#
# Пример bleed: system [10.0–12.5] «давайте обсудим релиз», mic [10.2–12.4] «давайте обсудим
# релиз» → mic-фраза удаляется. Mic «да, согласен» в то же время остаётся (слов нет в system).

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Iterable

logger = logging.getLogger(__name__)

SPEAKER_BY_TRACK = {"mic": "Вы", "system": "Собеседник", "self": "Вы", "mixed": "Собеседник"}


# START_FUNCTION_resolve_speaker
def resolve_speaker(track: str, participants: dict[str, str] | None = None) -> str:
    """Имя спикера для сегмента.

    Для источников Толка (CaptureBundle, kind=per_speaker) `track` — это participant_key,
    и имя берётся из карты participants {key -> display_name} (P9-903, без диаризации).
    Иначе — легаси/fallback дорожки: mic/self → «Вы», system/mixed → «Собеседник».
    """
    if participants and track in participants:
        name = participants[track]
        if name:
            return name
    return SPEAKER_BY_TRACK.get(track, "Спикер")
# END_FUNCTION_resolve_speaker
# Доля слов mic-фразы, найденных в перекрывающихся system-фразах, выше которой это эхо.
BLEED_CONTAINMENT = 0.6
BLEED_TIME_SLACK_SEC = 1.0
# Абзац: фразы одного спикера с паузой не больше и общей длиной не больше.
PARAGRAPH_GAP_SEC = 2.5
PARAGRAPH_MAX_SEC = 60.0

_WORD = re.compile(r"[\w']+", re.UNICODE)


def _words(text: str) -> list[str]:
    return [w.lower().replace("ё", "е") for w in _WORD.findall(text)]


def _overlaps(a: dict[str, Any], b: dict[str, Any], slack: float) -> bool:
    return a["start_sec"] < b["end_sec"] + slack and b["start_sec"] < a["end_sec"] + slack


# START_FUNCTION_filter_mic_bleed
def filter_mic_bleed(mic: list[dict[str, Any]], system: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Возвращает (оставшиеся mic-фразы, сколько удалено как эхо system)."""
    if not system:
        return list(mic), 0
    kept: list[dict[str, Any]] = []
    dropped = 0
    for seg in mic:
        words = _words(seg["text"])
        if not words:
            continue
        near = [s for s in system if _overlaps(seg, s, BLEED_TIME_SLACK_SEC)]
        if near:
            sys_words = set(w for s in near for w in _words(s["text"]))
            contained = sum(1 for w in words if w in sys_words) / len(words)
            if contained >= BLEED_CONTAINMENT:
                dropped += 1
                continue
        kept.append(seg)
    if dropped:
        logger.info(
            "[PyWorker][transcript][BLOCK_BLEED_DROP] mic echo of system removed",
            extra={"branch": "bleed_drop", "dropped": dropped},
        )
    return kept, dropped
# END_FUNCTION_filter_mic_bleed


def _seg(track: str, start: float, end: float, text: str, participants: dict[str, str] | None = None) -> dict[str, Any]:
    return {
        "start_sec": round(float(start), 2),
        "end_sec": round(float(end), 2),
        "text": text.strip(),
        "track": track,
        "speaker": resolve_speaker(track, participants),
    }


def _join_text(a: str, b: str) -> str:
    a = a.rstrip()
    if not a:
        return b.strip()
    if a[-1] not in ".!?…:;,":
        a += "."
    return f"{a} {b.strip()}"


# Фраза без пересечения с таймлайном берёт говорящего, ставшего активным не раньше чем за столько до неё.
TIMELINE_LOOKBACK_SEC = 2.0


# START_FUNCTION_split_by_timeline
def split_by_timeline(
    segs: Iterable[tuple[float, float, str]],
    timeline: list[tuple[float, str | None]],
) -> dict[str | None, list[tuple[float, float, str]]]:
    """Фразы общего микса → {participant_key | None: фразы}.

    timeline: [(t_sec, key|None)] — точки смены активного говорящего (VAD сервера ВКС) в
    координатах ЭТОЙ дорожки; key=None — тишина/свой голос. Интервал i длится до точки i+1.
    Фраза достаётся участнику с наибольшим пересечением; без пересечения — последнему
    говорившему в пределах TIMELINE_LOOKBACK_SEC; иначе None (→ «Собеседник»).

    Пример: timeline [(0,"a"),(5,"b"),(9,None)], фраза (4.0, 8.0) → "b" (3с против 1с)."""
    points = sorted(timeline, key=lambda p: p[0])
    out: dict[str | None, list[tuple[float, float, str]]] = {}
    for start, end, text in segs:
        overlap: dict[str, float] = {}
        prev: tuple[float, str] | None = None
        for i, (t, key) in enumerate(points):
            t_next = points[i + 1][0] if i + 1 < len(points) else float("inf")
            if key and t <= start:
                prev = (t_next, key)
            if not key or t >= end or t_next <= start:
                continue
            overlap[key] = overlap.get(key, 0.0) + min(end, t_next) - max(start, t)
        if overlap:
            who: str | None = max(overlap.items(), key=lambda kv: kv[1])[0]
        elif prev is not None and start - prev[0] <= TIMELINE_LOOKBACK_SEC:
            who = prev[1]
        else:
            who = None
        out.setdefault(who, []).append((start, end, text))
    return out
# END_FUNCTION_split_by_timeline


# START_FUNCTION_build_merged
def build_merged(
    tracks: dict[str, Iterable[tuple[float, float, str]]],
    participants: dict[str, str] | None = None,
) -> dict[str, Any]:
    """tracks: {"mic": [(start, end, text), ...], "system": [...]} → merged.json.

    Для источников Толка ключ дорожки — participant_key, а `participants` {key -> имя}
    даёт спикера напрямую (P9-902b); mic-bleed фильтр — для "mic"/"self" против остальных дорожек."""
    per_track = {t: [_seg(t, s, e, x, participants) for s, e, x in segs if x and x.strip()] for t, segs in tracks.items()}
    # Свой микрофон: "mic" (обычная запись) или "self" (ВКС). Эхо — против ВСЕХ остальных дорожек
    # (колонки → микрофон: собеседник звучит и в своей дорожке, и в нашей).
    mic_key = "mic" if "mic" in per_track else "self"
    others = [s for t, segs in per_track.items() if t != mic_key for s in segs]
    mic, bleed_dropped = filter_mic_bleed(per_track.get(mic_key, []), others)
    all_segs = sorted(
        mic + others,
        key=lambda s: (s["start_sec"], s["end_sec"]),
    )
    paragraphs: list[dict[str, Any]] = []
    for seg in all_segs:
        last = paragraphs[-1] if paragraphs else None
        if (
            last is not None
            and last["speaker"] == seg["speaker"]
            and seg["start_sec"] - last["end_sec"] <= PARAGRAPH_GAP_SEC
            and seg["end_sec"] - last["start_sec"] <= PARAGRAPH_MAX_SEC
        ):
            last["text"] = _join_text(last["text"], seg["text"])
            last["end_sec"] = max(last["end_sec"], seg["end_sec"])
        else:
            paragraphs.append(dict(seg))
    return {
        "segments": paragraphs,
        "segment_count": len(paragraphs),
        "raw_segment_count": len(all_segs),
        "bleed_dropped": bleed_dropped,
        "speakers": sorted({p["speaker"] for p in paragraphs}),
    }
# END_FUNCTION_build_merged


def segments_path(meeting_dir: Path) -> Path:
    return meeting_dir / "transcript" / "segments.jsonl"


def merged_path(meeting_dir: Path) -> Path:
    return meeting_dir / "transcript" / "merged.json"


# START_FUNCTION_write_transcript_files
def write_transcript_files(
    meeting_dir: Path,
    tracks: dict[str, list[tuple[float, float, str]]],
    merged: dict[str, Any],
    participants: dict[str, str] | None = None,
) -> None:
    """Перезаписывает transcript/ целиком (повторная транскрибация не дублирует строки)."""
    tdir = meeting_dir / "transcript"
    tdir.mkdir(parents=True, exist_ok=True)
    lines = [
        json.dumps(_seg(track, s, e, x, participants), ensure_ascii=False)
        for track, segs in tracks.items()
        for s, e, x in segs
    ]
    tmp = segments_path(meeting_dir).with_suffix(".jsonl.tmp")
    tmp.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    tmp.replace(segments_path(meeting_dir))
    tmp = merged_path(meeting_dir).with_suffix(".json.tmp")
    tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(merged_path(meeting_dir))
    # Файлы старого live-pipeline больше не нужны и путают при чтении папки.
    (tdir / "chunks_done.jsonl").unlink(missing_ok=True)
# END_FUNCTION_write_transcript_files


def load_merged(meeting_dir: Path) -> dict[str, Any]:
    path = merged_path(meeting_dir)
    if not path.is_file():
        return {"segments": [], "segment_count": 0}
    return json.loads(path.read_text(encoding="utf-8"))
