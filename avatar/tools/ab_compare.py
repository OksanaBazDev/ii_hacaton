# -*- coding: utf-8 -*-
"""A/B: одна и та же фраза голосом Piper и клоном Fish. Складывает файлы для прослушивания."""
import asyncio
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / ".pylibs"))

from avatar_app import media  # noqa: E402
from avatar_app.config import load_settings  # noqa: E402
from avatar_app.voices import FishVoice, PiperVoice  # noqa: E402

TEXT = "Здравствуйте! Это проверка клонированного голоса. Я говорю своим тембром, а не голосом робота."


async def main() -> int:
    s = load_settings(ROOT / ".env")
    out = ROOT / "data" / "compare"
    out.mkdir(parents=True, exist_ok=True)

    engines = [("piper", PiperVoice(s.piper_model)), ("fish", FishVoice(s))]
    for name, engine in engines:
        t0 = time.perf_counter()
        try:
            path = await engine.synth(TEXT, out / f"{name}.wav")
            dt = time.perf_counter() - t0
            dur = media.media_len(path)
            print(f"{name:<6}: {dur:.2f} c звука, синтез {dt:.2f} c (RTF {dt/dur:.2f}) → {path}")
            audio = (path).read_bytes()
            rms = 0.0
            import numpy as np

            data, sr = media.read_wav(path)
            rms = float(np.sqrt((data ** 2).mean()))
            print(f"         RMS {rms:.3f}, файл {len(audio)//1024} КБ")
        except Exception as exc:  # noqa: BLE001
            print(f"{name:<6}: ОШИБКА {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
