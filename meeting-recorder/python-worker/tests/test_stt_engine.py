"""Модуль STT: подготовка дорожки (юнит) и реальная модель на синтезированной речи (интеграция).

Интеграционный тест запускается, если модели скачаны в MEETING_RECORDER_TEST_MODELS_DIR
(или ./data/models) и в Windows есть русский голос TTS; иначе — skip.
"""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from meeting_recorder.model_download import is_model_ready
from meeting_recorder.stt_engine import ModelNotReadyError, SttEngine, load_track, prepare_track

PHRASE = "Добрый день, коллеги. Сегодня обсуждаем релиз. Иван подготовит отчёт по нагрузочному тестированию."


def test_prepare_track_skips_digital_silence():
    assert prepare_track(np.zeros(16000, dtype=np.float32)) is None
    assert prepare_track(np.zeros(0, dtype=np.float32)) is None


def test_prepare_track_amplifies_quiet_mic_with_cap():
    x = (0.05 * np.sin(np.arange(16000) * 0.1)).astype(np.float32)
    y = prepare_track(x)
    assert y is not None
    assert 0.45 < float(np.max(np.abs(y))) <= 0.55
    # Совсем тихий сигнал поднимается не больше чем в MAX_GAIN (20) раз — шум не раздуваем.
    tiny = prepare_track((0.01 * np.sin(np.arange(16000) * 0.1)).astype(np.float32))
    assert abs(float(np.max(np.abs(tiny))) - 0.2) < 0.01
    loud = (0.9 * np.sin(np.arange(16000) * 0.1)).astype(np.float32)
    assert np.array_equal(prepare_track(loud), loud)


def test_engine_requires_downloaded_model(tmp_path):
    with pytest.raises(ModelNotReadyError):
        SttEngine(tmp_path, "gigaam-v3-e2e-rnnt")


def _models_dir() -> Path:
    return Path(os.environ.get("MEETING_RECORDER_TEST_MODELS_DIR", "data/models"))


def _synthesize_ru(path: Path) -> bool:
    if sys.platform != "win32" or shutil.which("powershell") is None:
        return False
    script = (
        "Add-Type -AssemblyName System.Speech;"
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        "$v=$s.GetInstalledVoices()|?{$_.VoiceInfo.Culture.Name -eq 'ru-RU'}|select -First 1;"
        "if(-not $v){exit 3};$s.SelectVoice($v.VoiceInfo.Name);"
        "$f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,"
        "[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono);"
        f"$s.SetOutputToWaveFile('{path}',$f);$s.Speak('{PHRASE}');$s.Dispose()"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, timeout=60)
    return r.returncode == 0 and path.is_file()


@pytest.mark.skipif(not is_model_ready(_models_dir(), "gigaam-v3-e2e-rnnt"), reason="модель не скачана")
def test_real_model_recognizes_synthetic_russian(tmp_path):
    wav = tmp_path / "ru.wav"
    if not _synthesize_ru(wav):
        pytest.skip("нет русского голоса Windows TTS")
    engine = SttEngine(_models_dir(), "gigaam-v3-e2e-rnnt")
    samples = load_track(wav)
    # Как в реальной встрече: тихий микрофон и тишина вокруг речи.
    track = np.concatenate([np.zeros(32000, np.float32), samples * 0.05, np.zeros(32000, np.float32)])
    segs = engine.transcribe_track(track)
    text = " ".join(s.text for s in segs).lower().replace("ё", "е")
    expected = [w.strip(".,").lower().replace("ё", "е") for w in PHRASE.split()]
    hit = sum(1 for w in expected if w in text) / len(expected)
    assert hit >= 0.8, text
    assert segs[0].start >= 1.5
