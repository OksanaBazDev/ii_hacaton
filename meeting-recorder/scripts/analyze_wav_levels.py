#!/usr/bin/env python3
"""Quick peak/RMS/clipping stats for meeting WAV tracks."""
import sys
import wave
from pathlib import Path

import numpy as np


def analyze(path: Path) -> None:
    with wave.open(str(path)) as w:
        d = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64)
    if d.size == 0:
        print(f"  {path.name}: empty")
        return
    peak = int(np.max(np.abs(d)))
    rms = int(np.sqrt(np.mean(d * d)))
    clip = 100 * float(np.mean(np.abs(d) >= 32000))
    p99 = int(np.percentile(np.abs(d), 99))
    print(f"  {path.name}: peak={peak} p99={p99} rms={rms} clip%={clip:.2f}")


def main() -> None:
    base = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("data/meetings")
    dirs = sorted(
        (p for p in base.iterdir() if p.is_dir()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )[: int(sys.argv[2]) if len(sys.argv) > 2 else 5]
    for d in dirs:
        audio = d / "audio"
        if not audio.is_dir():
            continue
        print(f"\n=== {d.name} ===")
        for name in ("mic.wav", "system.wav", "mixed.wav"):
            fp = audio / name
            if fp.is_file():
                analyze(fp)


if __name__ == "__main__":
    main()
