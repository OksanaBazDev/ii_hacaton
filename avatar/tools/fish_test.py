# -*- coding: utf-8 -*-
"""Проверка Fish Audio: создание голосовой модели из образца + синтез."""
import asyncio
import sys
from pathlib import Path

import httpx

BASE = "https://api.fish.audio"
KEY = sys.argv[1]
ROOT = Path(__file__).resolve().parent.parent
SAMPLE = ROOT / "data" / "voice_sample.wav"
OUT = ROOT / "data" / "fish_test"


async def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    H = {"Authorization": f"Bearer {KEY}", "model": "s2.1-pro-free"}

    async with httpx.AsyncClient(timeout=300) as c:
        print("→ создаю голосовую модель из образца…")
        with open(SAMPLE, "rb") as f:
            r = await c.post(
                f"{BASE}/model",
                headers=H,
                data={
                    "type": "tts",
                    "title": "avatar-voice-test",
                    "train_mode": "fast",
                    "visibility": "private",
                    "enhance_audio_quality": "true",
                },
                files={"voices": ("sample.wav", f, "audio/wav")},
            )
        print("model:", r.status_code, r.text[:400])
        if r.status_code >= 300:
            return 1
        model_id = r.json().get("_id")
        state = r.json().get("state")
        print("model_id:", model_id, "| state:", state)
        (OUT / "model_id.txt").write_text(model_id or "", encoding="utf-8")

        text = "Привет! Это мой голос, склонированный из видео. Проверка синтеза на русском."
        print("→ синтез…")
        t = await c.post(
            f"{BASE}/v1/tts",
            headers={**H, "Content-Type": "application/json"},
            json={"text": text, "reference_id": model_id, "format": "wav"},
        )
        print("tts:", t.status_code, "| content-type:", t.headers.get("content-type"),
              "| bytes:", len(t.content))
        if t.status_code >= 300:
            print(t.text[:500])
            return 1
        body = t.content
        out = OUT / ("fish_out" + (".wav" if body[:4] == b"RIFF" else ".bin"))
        out.write_bytes(body)
        print("сохранено:", out.name, len(body), "байт; первые байты:", body[:4])

    if out.suffix == ".wav":
        import wave

        with wave.open(str(out), "rb") as w:
            print(f"wav: {w.getframerate()} Гц, {w.getnchannels()} канал(а), {w.getnframes()/w.getframerate():.2f} c")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
