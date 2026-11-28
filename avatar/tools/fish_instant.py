# -*- coding: utf-8 -*-
"""Fish Audio без создания модели: ASR образца + instant clone per-request."""
import asyncio
import base64
import json
import sys
from pathlib import Path

import httpx

BASE = "https://api.fish.audio"
KEY = sys.argv[1]
ROOT = Path(__file__).resolve().parent.parent
SAMPLE = ROOT / "data" / "voice_sample.wav"
OUT = ROOT / "data" / "fish_test"
H = {"Authorization": f"Bearer {KEY}", "model": "s2.1-pro-free"}


async def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    audio = SAMPLE.read_bytes()

    async with httpx.AsyncClient(timeout=300) as c:
        # 1) ASR: получить точный транскрипт образца
        print("→ ASR образца…")
        for path in ("/v1/asr", "/v1/stt", "/v1/speech-to-text"):
            r = await c.post(
                f"{BASE}{path}",
                headers={"Authorization": f"Bearer {KEY}"},
                files={"audio": ("sample.wav", audio, "audio/wav")},
            )
            print(f"  {path}: {r.status_code} {r.text[:300]}")
            if r.status_code < 300:
                data = r.json()
                text = data.get("text") or data.get("transcript") or ""
                print("  транскрипт:", text[:300])
                (OUT / "transcript.txt").write_text(text, encoding="utf-8")
                break

        # 2) instant clone: аудио + транскрипт прямо в запросе
        transcript = (OUT / "transcript.txt").read_text(encoding="utf-8") if (OUT / "transcript.txt").exists() else ""
        if not transcript:
            print("→ транскрипта нет, пробую instant clone с пустым текстом (проверка требования)")
        payload = {
            "text": "Проверка клонированного голоса. Раз, два, три.",
            "references": [{"audio": base64.b64encode(audio).decode(), "text": transcript}],
            "format": "wav",
        }
        print("→ instant clone TTS…")
        r = await c.post(f"{BASE}/v1/tts", headers={**H, "Content-Type": "application/json"}, json=payload)
        print("tts:", r.status_code, "| ct:", r.headers.get("content-type"), "| bytes:", len(r.content))
        if r.status_code >= 300:
            print(r.text[:500])
            return 1
        body = r.content
        out = OUT / ("instant" + (".wav" if body[:4] == b"RIFF" else ".bin"))
        out.write_bytes(body)
        print("сохранено:", out, len(body))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
