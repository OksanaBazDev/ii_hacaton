# START_MODULE_CONTRACT
#   PURPOSE: Рендер meeting.md (tech_task §11): frontmatter, секции summary, транскрипт с якорями.
#   SCOPE: render_meeting_md, write_meeting_md, load_summary, save_summary, time_anchor.
#   DEPENDS: templates (SECTION_LABELS), transcript (load_merged)
#   LINKS: M-MARKDOWN, RW-202, P3-304
# END_MODULE_CONTRACT
#
# meeting.md всегда собирается целиком из meeting.json + transcript/merged.json +
# transcript/summary.json, поэтому перетранскрибация не теряет summary, а пересоздание
# summary не трогает транскрипт. Якорь фразы: <a id="t-HH-MM-SS"></a> перед заголовком.

from __future__ import annotations

import json
import logging
from datetime import datetime
from pathlib import Path
from typing import Any

from meeting_recorder.templates import SECTION_LABELS
from meeting_recorder.transcript import load_merged

logger = logging.getLogger(__name__)

TRANSCRIPT_HEADER = "## Транскрипт"


def hms(seconds: float) -> str:
    t = max(0, int(seconds))
    return f"{t // 3600:02d}:{(t % 3600) // 60:02d}:{t % 60:02d}"


def time_anchor(seconds: float) -> str:
    return "t-" + hms(seconds).replace(":", "-")


def summary_path(meeting_dir: Path) -> Path:
    return meeting_dir / "transcript" / "summary.json"


def load_summary(meeting_dir: Path) -> dict[str, Any] | None:
    path = summary_path(meeting_dir)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def save_summary(meeting_dir: Path, summary: dict[str, Any]) -> None:
    path = summary_path(meeting_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")


def load_meeting_json(meeting_dir: Path) -> dict[str, Any]:
    path = meeting_dir / "meeting.json"
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}


def _time_of(iso: str | None) -> str | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).strftime("%H:%M:%S")
    except ValueError:
        return None


def _date_of(iso: str | None) -> str | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).strftime("%Y-%m-%d")
    except ValueError:
        return None


def _yaml_str(v: Any) -> str:
    return json.dumps(str(v), ensure_ascii=False)


# START_FUNCTION_render_meeting_md
def render_meeting_md(
    meeting: dict[str, Any],
    merged: dict[str, Any],
    summary: dict[str, Any] | None = None,
    *,
    status: str | None = None,
    audio_present: set[str] | None = None,
    participants: list[dict[str, Any]] | None = None,
) -> str:
    """audio_present — какие дорожки реально записаны ({"mic", "system"}); None — не проверять."""
    title = meeting.get("title") or "Новая встреча"
    paths = meeting.get("paths") or {}
    has = (lambda track: True) if audio_present is None else (lambda track: track in audio_present)
    front: list[tuple[str, str | None]] = [
        ("id", _yaml_str(meeting["id"]) if meeting.get("id") else None),
        ("title", _yaml_str(title)),
        ("date", _date_of(meeting.get("started_at"))),
        ("started_at", _yaml_str(_time_of(meeting.get("started_at"))) if meeting.get("started_at") else None),
        ("ended_at", _yaml_str(_time_of(meeting.get("ended_at"))) if meeting.get("ended_at") else None),
        ("status", status or meeting.get("status")),
        ("source_hint", _yaml_str(meeting["source_hint"]) if meeting.get("source_hint") else None),
        ("stt_model", (meeting.get("stt") or {}).get("model_variant")),
        ("llm_model", _yaml_str(summary["llm_model"]) if summary and summary.get("llm_model") else None),
        ("template", summary.get("template") if summary else None),
        ("audio_mic", "./" + paths.get("mic", "audio/mic.wav") if has("mic") else None),
        ("audio_system", "./" + paths.get("system", "audio/system.wav") if has("system") else None),
    ]
    lines = ["---"] + [f"{k}: {v}" for k, v in front if v] + ["---", "", f"# {title}", ""]
    # START_BLOCK_SUMMARY_SECTIONS
    if summary:
        for key, body in (summary.get("sections") or {}).items():
            body = str(body or "").strip()
            if not body:
                continue
            lines += [f"## {SECTION_LABELS.get(key, key)}", "", body, ""]
    # END_BLOCK_SUMMARY_SECTIONS
    # START_BLOCK_PARTICIPANTS — ростер для привязки к людям (ФИО + должность + отдел из presence)
    if participants:
        lines += ["## Участники", ""]
        for p in participants:
            name = (p.get("display_name") or p.get("key") or "").strip()
            if not name:
                continue
            extra = ", ".join(x for x in (p.get("post"), p.get("department")) if x)
            email = p.get("email")
            line = f"- {name}"
            if extra:
                line += f" — {extra}"
            if email:
                line += f" <{email}>"
            lines.append(line)
        lines.append("")
    # END_BLOCK_PARTICIPANTS
    lines += [TRANSCRIPT_HEADER, ""]
    segments = merged.get("segments") or []
    if not segments:
        lines += ["_Речь не распознана._", ""]
    used: dict[str, int] = {}
    for seg in segments:
        start = float(seg.get("start_sec", 0))
        # Первая фраза секунды получает «каноничный» якорь (на него ссылается summary), повторы — суффикс.
        anchor = time_anchor(start)
        used[anchor] = used.get(anchor, 0) + 1
        if used[anchor] > 1:
            anchor = f"{anchor}-{used[anchor]}"
        lines.append(f'<a id="{anchor}"></a>')
        lines.append(f"### {hms(start)} — {seg.get('speaker') or 'Спикер'}")
        lines.append("")
        lines.append(str(seg.get("text", "")).strip())
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"
# END_FUNCTION_render_meeting_md


# START_FUNCTION_write_meeting_md
def _load_ktalk_participants(meeting_dir: Path) -> list[dict[str, Any]] | None:
    """Участники из audio/ktalk.json (ФИО/должность/отдел) для секции «Участники»."""
    p = meeting_dir / "audio" / "ktalk.json"
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8")).get("participants") or None
    except (OSError, ValueError):
        return None


def write_meeting_md(meeting_dir: Path, *, status: str | None = None) -> Path:
    md = render_meeting_md(
        load_meeting_json(meeting_dir),
        load_merged(meeting_dir),
        load_summary(meeting_dir),
        status=status,
        audio_present={t for t in ("mic", "system") if (meeting_dir / "audio" / f"{t}.wav").is_file()},
        participants=_load_ktalk_participants(meeting_dir),
    )
    path = meeting_dir / "meeting.md"
    tmp = path.with_suffix(".md.tmp")
    tmp.write_text(md, encoding="utf-8")
    tmp.replace(path)
    logger.info(
        "[PyWorker][markdown][BLOCK_MD_WRITTEN] meeting.md rendered",
        extra={"branch": "md_written", "path": str(path)},
    )
    return path
# END_FUNCTION_write_meeting_md


def extract_transcript_section(md: str) -> str:
    if TRANSCRIPT_HEADER in md:
        return md.split(TRANSCRIPT_HEADER, 1)[1]
    return ""
