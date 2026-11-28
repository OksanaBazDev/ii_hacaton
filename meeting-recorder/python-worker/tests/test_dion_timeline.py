"""Dion: общий микс SFU + таймлайн VAD (dominant_speaker с track_id) → фразы по участникам."""

import json
from pathlib import Path

from meeting_recorder.jobs import MIXED_TIMELINE_PREFIX, load_ktalk_sidecar, load_sidecar_timelines
from meeting_recorder.transcript import build_merged, split_by_timeline


def test_split_by_max_overlap():
    tl = [(0.0, "a"), (5.0, "b"), (9.0, None)]
    out = split_by_timeline([(0.5, 3.0, "раз"), (4.0, 8.0, "два"), (20.0, 22.0, "три")], tl)
    assert [s[2] for s in out["a"]] == ["раз"]
    assert [s[2] for s in out["b"]] == ["два"]   # 3с у b против 1с у a
    assert [s[2] for s in out[None]] == ["три"]  # далеко от последнего говорившего → «Собеседник»


def test_split_lookback_when_vad_lags():
    # VAD пришёл с «тишиной» раньше конца фразы; фраза целиком в тишине, но сразу после «a»
    tl = [(0.0, "a"), (2.0, None)]
    out = split_by_timeline([(3.0, 4.0, "хвост")], tl)
    assert "a" in out


def test_sidecar_mixed_track_gets_timeline_label(tmp_path: Path):
    (tmp_path / "audio").mkdir()
    (tmp_path / "audio" / "ktalk.json").write_text(json.dumps({
        "source": "dion",
        "participants": [{"key": "u1", "display_name": "Иванов Иван"}],
        "tracks": [{"track_id": "mix-1", "kind": "mixed"}, {"track_id": "me", "kind": "self"},
                   {"track_id": "mix-old", "kind": "mixed"}],
        "events": [{"t_ms": 0, "kind": "dominant_speaker", "participant_key": "u1", "track_id": "mix-1"},
                   {"t_ms": 500, "kind": "dominant_speaker", "participant_key": "u1"}],  # Толк-стиль: без track_id
    }), encoding="utf-8")
    participants, specs = load_ktalk_sidecar(tmp_path)
    labels = [l for l, _ in specs]
    assert labels == [MIXED_TIMELINE_PREFIX + "mix-1", "self", "mixed"]
    assert load_sidecar_timelines(tmp_path) == {"mix-1": [(0.0, "u1")]}
    # после разметки — имя участника, а не «Собеседник»
    parts = split_by_timeline([(0.2, 1.0, "привет")], load_sidecar_timelines(tmp_path)["mix-1"])
    merged = build_merged({k or "mixed": v for k, v in parts.items()}, participants)
    assert merged["segments"][0]["speaker"] == "Иванов Иван"


def test_track_offsets_from_server_start(tmp_path: Path):
    # микрофон включили через 42с после начала микса → его фразы сдвигаются на 42с
    (tmp_path / "audio").mkdir()
    (tmp_path / "audio" / "ktalk.json").write_text(json.dumps({
        "tracks": [{"track_id": "mix-1", "kind": "mixed", "start_unix_ms": 1_000_000},
                   {"track_id": "me", "kind": "self", "start_unix_ms": 1_042_000},
                   {"track_id": "old", "kind": "self"}],
    }), encoding="utf-8")
    from meeting_recorder.jobs import load_track_offsets
    assert load_track_offsets(tmp_path) == {"mix-1.wav": 0.0, "me.wav": 42.0}


def test_self_echo_of_other_participant_dropped():
    # колонки → микрофон: реплика собеседника попала и в «self» через секунду — эхо убираем
    tracks = {
        "u1": [(59.0, 60.5, "ну ладно достаточно я пошёл")],
        "self": [(60.0, 61.5, "ну ладно достаточно я пошёл"), (64.0, 66.0, "снова один на встрече")],
    }
    merged = build_merged(tracks, {"u1": "Гость"})
    texts = [(s["speaker"], s["text"]) for s in merged["segments"]]
    assert merged["bleed_dropped"] == 1
    assert ("Вы", "снова один на встрече") in texts
