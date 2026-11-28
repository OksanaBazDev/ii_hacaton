"""Расшифровка аудиофайла через GigaAM из meeting-recorder (venv проекта).

Запуск: <venv>/python.exe vendor/stt/transcribe.py <audio> [--models <dir>]
Печатает JSON: [{"start":..,"end":..,"text":".."}]
"""
import argparse
import json
import pathlib
import subprocess
import sys
import tempfile

MEETING_RECORDER = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\meeting-recorder")
sys.path.insert(0, str(MEETING_RECORDER / "python-worker"))

from meeting_recorder.stt_engine import SttEngine, load_track  # noqa: E402

MODELS = MEETING_RECORDER / "data" / "models"
VARIANT = "gigaam-v3-e2e-rnnt"
FFMPEG = r"C:\Users\IKotelnikov\AppData\Local\ffmpeg\ffmpeg-8.1-full_build\bin\ffmpeg.exe"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--models", default=str(MODELS))
    args = ap.parse_args()

    src = pathlib.Path(args.audio)
    with tempfile.TemporaryDirectory() as tmp:
        wav = pathlib.Path(tmp) / "audio.wav"
        subprocess.run(
            [FFMPEG, "-y", "-i", str(src), "-ar", "16000", "-ac", "1", str(wav)],
            check=True, capture_output=True,
        )
        samples = load_track(wav)

    engine = SttEngine(pathlib.Path(args.models), VARIANT)
    segments = engine.transcribe_track(samples)
    print(json.dumps([{"start": s.start, "end": s.end, "text": s.text} for s in segments], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
