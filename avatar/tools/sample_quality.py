# -*- coding: utf-8 -*-
"""Оценка качества образца голоса: длительность, громкость, тишина, клиппинг."""
import sys
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
path = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "data" / "voice_sample.wav"

with wave.open(str(path), "rb") as w:
    sr, n, ch, sw = w.getframerate(), w.getnframes(), w.getnchannels(), w.getsampwidth()
    raw = w.readframes(n)

data = np.frombuffer(raw, dtype=np.int16).astype("float32") / 32768.0
dur = n / sr
rms = float(np.sqrt((data ** 2).mean()))
peak = float(np.abs(data).max())
clip = float((np.abs(data) > 0.99).mean() * 100)
frame = int(0.05 * sr)
frames = len(data) // frame
rms_frames = np.array([np.sqrt((data[i*frame:(i+1)*frame] ** 2).mean()) for i in range(frames)])
silence = float((rms_frames < rms * 0.15).mean() * 100)

print(f"файл        : {path.name}")
print(f"формат      : {sr} Гц, {ch} канал(а), {sw*8} бит")
print(f"длительность: {dur:.2f} c")
print(f"RMS         : {rms:.4f}   пик: {peak:.3f}")
print(f"тишина      : {silence:.1f}% кадров ниже 15% от среднего")
print(f"клиппинг    : {clip:.3f}% сэмплов на пределе")
verdict = "годится"
if dur < 8:
    verdict = "мало: нужно 10-30 c"
elif rms < 0.01:
    verdict = "слишком тихо"
elif clip > 0.05:
    verdict = "много клиппинга — запись перегружена"
elif silence > 60:
    verdict = "много тишины — клон будет «икать»"
print(f"вердикт     : {verdict}")
