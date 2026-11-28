import wave
from pathlib import Path

import pytest


@pytest.fixture
def fixture_wav_5s(tmp_path: Path) -> Path:
    """5 секунд тишины 16 kHz mono — для integration STT."""
    path = tmp_path / "fixture_5s.wav"
    rate = 16000
    duration = 5
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"\x00\x00" * rate * duration)
    return path
