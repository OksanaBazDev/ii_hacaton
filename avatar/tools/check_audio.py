# -*- coding: utf-8 -*-
"""Проверка сгенерированных аудио: длительность и громкость (не тишина?)."""
import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MEDIA = ROOT / "data" / "media"

files = sorted(MEDIA.glob("*.wav"), key=lambda p: p.stat().st_mtime, reverse=True)[:8]
if not files:
    print("нет WAV-файлов")
    raise SystemExit(1)

print(f"{'файл':<22}{'сек':>7}{'кБ':>8}{'RMS':>8}  вердикт")
for f in files:
    try:
        with wave.open(str(f), "rb") as w:
            sr, n = w.getframerate(), w.getnframes()
            raw = w.readframes(n)
    except Exception:  # noqa: BLE001
        print(f"{f.name:<22}{'—':>7}{f.stat().st_size/1024:>8.0f}{'—':>8}  битый/пустой")
        continue
    dur = n / sr if sr else 0
    data = np.frombuffer(raw, dtype=np.int16).astype("float32") / 32768.0 if raw else np.zeros(1)
    rms = float(np.sqrt((data ** 2).mean())) if len(data) else 0.0
    ok = "речь" if dur > 0.3 and rms > 0.004 else "ПУСТО"
    print(f"{f.name:<22}{dur:>7.2f}{f.stat().st_size/1024:>8.0f}{rms:>8.4f}  {ok}")
