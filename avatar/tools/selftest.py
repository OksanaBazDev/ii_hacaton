# -*- coding: utf-8 -*-
"""Диагностика голосовых движков: edge-tts и SAPI."""
import asyncio
import subprocess
import sys
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / ".pylibs"))

OUT = Path(__file__).resolve().parent.parent / "data" / "selftest"
OUT.mkdir(parents=True, exist_ok=True)

TEXT = "Здравствуйте! Это проверка русского голоса. Раз, два, три."


def rms_of(path: Path) -> float:
    with wave.open(str(path), "rb") as w:
        raw = w.readframes(w.getnframes())
    import numpy as np

    if not raw:
        return 0.0
    data = np.frombuffer(raw, dtype=np.int16).astype("float32") / 32768.0
    return float((data ** 2).mean() ** 0.5)


async def test_edge():
    import edge_tts

    for voice in ("ru-RU-DmitryNeural", "ru-RU-SvetlanaNeural"):
        mp3 = OUT / f"edge_{voice}.mp3"
        try:
            await edge_tts.Communicate(TEXT, voice).save(str(mp3))
            print(f"[edge] {voice}: OK, {mp3.stat().st_size} bytes")
        except Exception as exc:  # noqa: BLE001
            print(f"[edge] {voice}: FAIL {type(exc).__name__}: {exc}")


def list_sapi():
    ps = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + ' | ' + $_.VoiceInfo.Culture }"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, encoding="utf-8", errors="replace")
    print("[sapi] voices:", (r.stdout or r.stderr).strip() or "(none)")


def test_sapi():
    wav = OUT / "sapi.wav"
    safe = TEXT.replace("'", "''")
    ps = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        f"$s.SetOutputToWaveFile('{wav}'); $s.Speak('{safe}'); $s.Dispose()"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if wav.exists():
        print(f"[sapi] synth OK: {wav.stat().st_size} bytes, rms={rms_of(wav):.4f}")
    else:
        print(f"[sapi] synth FAIL: {r.stderr[:300]}")


if __name__ == "__main__":
    list_sapi()
    test_sapi()
    asyncio.run(test_edge())
    for p in sorted(OUT.glob("*.wav")):
        print(f"  {p.name}: {p.stat().st_size} bytes, rms={rms_of(p):.4f}")
