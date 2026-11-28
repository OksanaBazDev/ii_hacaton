"""P9-902b: воркер потребляет пер-трековые дорожки Толка + участников (без диаризации)."""

import json
from pathlib import Path

from meeting_recorder.jobs import load_ktalk_sidecar
from meeting_recorder.transcript import build_merged


def test_build_merged_names_speakers_by_participant_key():
    # дорожки Толка: ключ = participant_key; participants даёт имя
    tracks = {
        "k-ivan": [(0.0, 2.0, "привет коллеги")],
        "k-maria": [(2.5, 4.0, "привет")],
    }
    participants = {"k-ivan": "Иван Котельников", "k-maria": "Мария Лебедева"}
    merged = build_merged(tracks, participants)
    speakers = merged["speakers"]
    assert "Иван Котельников" in speakers
    assert "Мария Лебедева" in speakers
    # сегменты размечены именами, не «Собеседник»
    by_text = {s["text"]: s["speaker"] for s in merged["segments"]}
    assert by_text["привет коллеги"] == "Иван Котельников"


def test_build_merged_no_bleed_filter_for_ktalk():
    # без ключа "mic" mic-bleed фильтр не трогает дорожки (каждый спикер отдельный)
    tracks = {
        "k-a": [(0.0, 2.0, "давайте обсудим релиз")],
        "k-b": [(0.1, 2.1, "давайте обсудим релиз")],
    }
    merged = build_merged(tracks, {"k-a": "A", "k-b": "B"})
    assert merged["raw_segment_count"] == 2, "обе реплики сохранены (не эхо)"


def _write_sidecar(meeting_dir: Path, payload: dict) -> None:
    (meeting_dir / "audio").mkdir(parents=True, exist_ok=True)
    (meeting_dir / "audio" / "ktalk.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def test_load_ktalk_sidecar_parses_participants_and_specs(tmp_path):
    _write_sidecar(
        tmp_path,
        {
            "participants": [{"key": "k1", "display_name": "Иван"}],
            "tracks": [
                {"track_id": "remote-audio-1", "participant_key": "k1", "kind": "per_speaker"},
                {"track_id": "self-mic", "kind": "self"},
            ],
        },
    )
    result = load_ktalk_sidecar(tmp_path)
    assert result is not None
    participants, specs = result
    assert participants == {"k1": "Иван"}
    labels = {label: p.name for label, p in specs}
    # per_speaker → ключ участника; self → kind
    assert labels["k1"] == "remote-audio-1.wav"
    assert labels["self"] == "self-mic.wav"


def test_load_ktalk_sidecar_absent_returns_none(tmp_path):
    (tmp_path / "audio").mkdir(parents=True, exist_ok=True)
    assert load_ktalk_sidecar(tmp_path) is None


def test_sidecar_track_id_sanitized(tmp_path):
    _write_sidecar(
        tmp_path,
        {"participants": [], "tracks": [{"track_id": "a/b c:1", "kind": "mixed"}]},
    )
    _, specs = load_ktalk_sidecar(tmp_path)
    assert specs[0][1].name == "a_b_c_1.wav"
