# START_MODULE_CONTRACT
#   PURPOSE: LLM summary встречи → transcript/summary.json и секции meeting.md (транскрипт не меняется).
#   SCOPE: summarize_meeting, transcript_excerpt, parse_sections_from_llm, format_time_citation.
#   DEPENDS: llm_client, templates, transcript, markdown_export
#   LINKS: M-PY-WORKER, P5-503, RW-203
# END_MODULE_CONTRACT

from __future__ import annotations

import json
import logging
import re
from datetime import datetime
from pathlib import Path
from typing import Any

from meeting_recorder.llm_client import LlmClient, LlmConfig
from meeting_recorder.markdown_export import (
    extract_transcript_section,
    hms,
    save_summary,
    time_anchor,
    write_meeting_md,
)
from meeting_recorder.templates import SECTION_LABELS, load_template
from meeting_recorder.transcript import load_merged

logger = logging.getLogger(__name__)

__all__ = [
    "extract_transcript_section",
    "format_time_citation",
    "parse_sections_from_llm",
    "summarize_meeting",
    "transcript_excerpt",
]

# Транскрипт часовой встречи ≈ 50–70 тыс. символов; современные модели вмещают это целиком.
MAX_TRANSCRIPT_CHARS = 120_000


def format_time_citation(start_sec: float) -> str:
    """Ссылка вида [00:12:34](#t-00-12-34) на якорь фразы в транскрипте."""
    return f"[{hms(start_sec)}](#{time_anchor(start_sec)})"


def transcript_excerpt(merged: dict[str, Any], max_chars: int = MAX_TRANSCRIPT_CHARS) -> tuple[str, bool]:
    """(текст для LLM, был ли обрезан)."""
    lines = [
        f"[{hms(float(seg.get('start_sec', 0)))}] {seg.get('speaker') or 'Спикер'}: {seg.get('text', '')}"
        for seg in merged.get("segments", [])
    ]
    text = "\n".join(lines)
    if len(text) > max_chars:
        return text[:max_chars] + "\n…", True
    return text, False


def parse_sections_from_llm(raw: str, section_keys: list[str]) -> dict[str, str]:
    cleaned = raw.strip()
    fence = re.match(r"^```(?:json)?\s*(.*?)\s*```$", cleaned, re.DOTALL)
    if fence:
        cleaned = fence.group(1)
    try:
        data = json.loads(cleaned)
        if isinstance(data, dict):
            return {k: _as_markdown(data.get(k, "")) for k in section_keys if k in data}
    except json.JSONDecodeError:
        pass
    out: dict[str, str] = {}
    for key in section_keys:
        label = SECTION_LABELS.get(key, key)
        m = re.search(rf"##\s*{re.escape(label)}\s*\n(.*?)(?=\n##\s|\Z)", raw, re.DOTALL | re.IGNORECASE)
        if m:
            out[key] = m.group(1).strip()
    return out


def _as_markdown(value: Any) -> str:
    if isinstance(value, list):
        return "\n".join(f"- {str(v).strip()}" for v in value if str(v).strip())
    return str(value or "").strip()


# START_FUNCTION_summarize_meeting
def summarize_meeting(
    meeting_dir: Path,
    templates_dir: Path,
    template_name: str,
    llm_cfg: LlmConfig,
) -> dict[str, Any]:
    tpl = load_template(templates_dir, template_name)
    merged = load_merged(meeting_dir)
    if not merged.get("segments"):
        raise ValueError("Транскрипт пуст — нечего суммировать.")
    excerpt, truncated = transcript_excerpt(merged)
    if truncated:
        logger.warning(
            "[PyWorker][summarize][BLOCK_TRANSCRIPT_TRUNCATED] transcript truncated for LLM",
            extra={"branch": "truncated", "max_chars": MAX_TRANSCRIPT_CHARS},
        )
    system = (
        tpl.prompt
        + "\n\nСпикер «Вы» — автор заметок, «Собеседник» — остальные участники звонка."
        + "\nСсылайся на моменты встречи в формате [ЧЧ:ММ:СС](#t-ЧЧ-ММ-СС), беря время из транскрипта."
        + "\nОтвет верни строго как JSON-объект с ключами: "
        + ", ".join(tpl.sections)
        + ". Значения — markdown на русском. Пустые разделы — пустая строка."
    )
    with LlmClient(llm_cfg) as client:
        raw = client.chat_completion(system, f"Транскрипт встречи:\n\n{excerpt}")
    sections = parse_sections_from_llm(raw, tpl.sections)
    if not any(v for v in sections.values()):
        raise ValueError("LLM вернул ответ без ожидаемых разделов.")
    save_summary(
        meeting_dir,
        {
            "template": tpl.name,
            "llm_model": llm_cfg.model,
            "created_at": datetime.now().astimezone().isoformat(),
            "truncated": truncated,
            "sections": {k: sections.get(k, "") for k in tpl.sections},
        },
    )
    md_path = write_meeting_md(meeting_dir, status="ready")
    logger.info(
        "[PyWorker][summarize][BLOCK_SUMMARIZE] summary written",
        extra={"sections": [k for k, v in sections.items() if v], "branch": "summarize_ok"},
    )
    return {
        "md_path": str(md_path),
        "sections_written": [k for k, v in sections.items() if v],
    }
# END_FUNCTION_summarize_meeting
