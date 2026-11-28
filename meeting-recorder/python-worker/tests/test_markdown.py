from meeting_recorder.markdown_export import render_meeting_md, time_anchor

MEETING = {
    "id": "abc",
    "title": "Созвон с командой",
    "status": "transcribing",
    "started_at": "2026-05-18T14:02:03+03:00",
    "ended_at": "2026-05-18T14:48:11+03:00",
    "stt": {"model_variant": "gigaam-v3-e2e-rnnt"},
    "paths": {"mic": "audio/mic.wav", "system": "audio/system.wav"},
}
MERGED = {
    "segments": [
        {"start_sec": 3, "text": "Привет", "speaker": "Вы"},
        {"start_sec": 754.4, "text": "Начнём", "speaker": "Собеседник"},
    ]
}


def test_render_frontmatter_and_transcript():
    md = render_meeting_md(MEETING, MERGED, None, status="ready")
    head = md.split("---")[1]
    assert 'title: "Созвон с командой"' in head
    assert "date: 2026-05-18" in head
    assert 'started_at: "14:02:03"' in head
    assert "status: ready" in head
    assert "stt_model: gigaam-v3-e2e-rnnt" in head
    assert "audio_mic: ./audio/mic.wav" in head
    assert "# Созвон с командой" in md
    assert '<a id="t-00-12-34"></a>\n### 00:12:34 — Собеседник' in md
    assert "## Краткое содержание" not in md


def test_render_summary_sections_skip_empty():
    summary = {"template": "default", "llm_model": "gpt", "sections": {"summary": "Итог", "decisions": ""}}
    md = render_meeting_md(MEETING, MERGED, summary)
    assert "## Краткое содержание\n\nИтог" in md
    assert "## Решения" not in md
    assert md.index("## Краткое содержание") < md.index("## Транскрипт")
    assert 'llm_model: "gpt"' in md


def test_render_empty_transcript_note():
    md = render_meeting_md(MEETING, {"segments": []})
    assert "_Речь не распознана._" in md


def test_time_anchor():
    assert time_anchor(3725.9) == "t-01-02-05"


def test_render_skips_missing_audio_track():
    md = render_meeting_md(MEETING, MERGED, None, audio_present={"mic"})
    assert "audio_mic: ./audio/mic.wav" in md
    assert "audio_system" not in md


def test_anchors_unique_when_phrases_share_a_second():
    merged = {"segments": [
        {"start_sec": 12.1, "text": "А", "speaker": "Вы"},
        {"start_sec": 12.6, "text": "Б", "speaker": "Собеседник"},
    ]}
    md = render_meeting_md(MEETING, merged)
    assert '<a id="t-00-00-12"></a>' in md and '<a id="t-00-00-12-2"></a>' in md
