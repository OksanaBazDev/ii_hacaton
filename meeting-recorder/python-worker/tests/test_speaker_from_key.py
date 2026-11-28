"""P9-903: разметка спикера по participant_key (источники Толка, без диаризации)."""

from meeting_recorder.transcript import resolve_speaker


def test_speaker_by_participant_key():
    participants = {"dd7123a8-44c6-4035-8e72-97456f4745c7": "Иван Котельников"}
    assert resolve_speaker("dd7123a8-44c6-4035-8e72-97456f4745c7", participants) == "Иван Котельников"


def test_legacy_mic_system_fallback():
    assert resolve_speaker("mic") == "Вы"
    assert resolve_speaker("system") == "Собеседник"


def test_ktalk_self_and_mixed_fallback():
    # self-дорожка (свой микрофон) → «Вы»; mixed (общий микс записи) → «Собеседник»
    assert resolve_speaker("self") == "Вы"
    assert resolve_speaker("mixed") == "Собеседник"


def test_unknown_key_falls_back_to_generic():
    participants = {"k1": "Иван"}
    assert resolve_speaker("nope", participants) == "Спикер"


def test_empty_display_name_falls_back():
    assert resolve_speaker("k1", {"k1": ""}) == "Спикер"


def test_participants_none_is_safe():
    assert resolve_speaker("k1", None) == "Спикер"


def test_participants_roster_in_meeting_md():
    """ФИО + должность + отдел выводятся секцией «Участники» (для привязки к людям)."""
    from meeting_recorder.markdown_export import render_meeting_md
    md = render_meeting_md(
        {"id": "x", "title": "Созвон", "started_at": None},
        {"segments": []},
        None,
        participants=[
            {"display_name": "Иванов Иван Иванович", "post": "Главный разработчик", "department": "ИТ"},
            {"display_name": "Петров Пётр", "key": "k2"},
        ],
    )
    assert "## Участники" in md
    assert "- Иванов Иван Иванович — Главный разработчик, ИТ" in md
    assert "- Петров Пётр" in md
