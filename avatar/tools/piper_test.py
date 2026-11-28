# -*- coding: utf-8 -*-
"""Проверка локального нейроголоса Piper (русский, без регистрации)."""
import sys
import time
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL = ROOT / "data" / "piper" / "ru_RU-irina-medium.onnx"
OUT = ROOT / "data" / "piper_test.wav"
TEXT = "Привет! Это локальный нейроголос, без регистрации и без интернета."


def main() -> int:
    from piper import PiperVoice

    t0 = time.perf_counter()
    voice = PiperVoice.load(str(MODEL))
    t_load = time.perf_counter() - t0

    t1 = time.perf_counter()
    with wave.open(str(OUT), "wb") as w:
        voice.synthesize_wav(TEXT, w)
    t_synth = time.perf_counter() - t1

    with wave.open(str(OUT), "rb") as w:
        dur = w.getnframes() / w.getframerate()
        sr = w.getframerate()

    print(f"модель загружена за {t_load:.2f} c")
    print(f"синтез {dur:.2f} c аудио занял {t_synth:.2f} c → RTF {t_synth/dur:.2f}")
    print(f"файл: {OUT} ({OUT.stat().st_size} байт, {sr} Гц)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
