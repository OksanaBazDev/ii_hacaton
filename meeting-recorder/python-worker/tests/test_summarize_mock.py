import json
from pathlib import Path

import pytest

from meeting_recorder.llm_client import LlmClient, LlmConfig
from meeting_recorder.summarize import (
    extract_transcript_section,
    format_time_citation,
    parse_sections_from_llm,
    summarize_meeting,
    transcript_excerpt,
)

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = ROOT / "templates"


def test_format_time_citation():
    assert format_time_citation(0) == "[00:00:00](#t-00-00-00)"
    assert format_time_citation(754) == "[00:12:34](#t-00-12-34)"


def test_summarize_preserves_transcript(tmp_path, monkeypatch):
    monkeypatch.setenv("MR_LLM_MOCK", "1")
    (tmp_path / "transcript").mkdir()
    merged = {"segments": [{"start_sec": 0, "end_sec": 1, "text": "Привет всем", "speaker": "Вы"}]}
    (tmp_path / "transcript" / "merged.json").write_text(json.dumps(merged), encoding="utf-8")
    (tmp_path / "meeting.json").write_text(json.dumps({"id": "1", "title": "Встреча"}), encoding="utf-8")
    from meeting_recorder.markdown_export import write_meeting_md

    write_meeting_md(tmp_path, status="ready")
    transcript_before = extract_transcript_section((tmp_path / "meeting.md").read_text(encoding="utf-8"))
    before = (tmp_path / "transcript" / "merged.json").read_bytes()
    summarize_meeting(tmp_path, TEMPLATES, "default", LlmConfig())
    assert (tmp_path / "transcript" / "merged.json").read_bytes() == before
    md = (tmp_path / "meeting.md").read_text(encoding="utf-8")
    assert "## Краткое содержание" in md
    assert "#t-00-00-00" in md
    assert extract_transcript_section(md) == transcript_before
    assert json.loads((tmp_path / "transcript" / "summary.json").read_text(encoding="utf-8"))["sections"]["summary"]


def test_parse_sections_accepts_fenced_json_and_lists():
    raw = '```json\n{"summary": "Итог", "action_items": ["Сделать А", "Сделать Б"]}\n```'
    out = parse_sections_from_llm(raw, ["summary", "action_items", "decisions"])
    assert out["summary"] == "Итог"
    assert out["action_items"] == "- Сделать А\n- Сделать Б"
    assert "decisions" not in out


def test_transcript_excerpt_has_speakers_and_truncation_flag():
    merged = {"segments": [{"start_sec": 65, "text": "Да", "speaker": "Собеседник"}]}
    text, truncated = transcript_excerpt(merged)
    assert text == "[00:01:05] Собеседник: Да" and not truncated
    _, truncated = transcript_excerpt({"segments": [{"start_sec": 0, "text": "x" * 50}]}, max_chars=10)
    assert truncated


def test_empty_api_key_is_error_not_silent_mock(monkeypatch):
    monkeypatch.delenv("MR_LLM_MOCK", raising=False)
    with LlmClient(LlmConfig(api_key="")) as client:
        with pytest.raises(ValueError):
            client.chat_completion("sys", "user")
