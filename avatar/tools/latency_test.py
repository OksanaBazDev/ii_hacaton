# -*- coding: utf-8 -*-
"""Замер: HTTP TTS против WebSocket-стриминга (время до первого звука)."""
import asyncio
import sys
import time
from pathlib import Path

import httpx
import msgpack
import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / ".pylibs"))

from avatar_app.config import load_settings  # noqa: E402

TEXT = "Здравствуйте! Это проверка задержки. Я говорю своим голосом, и это должно начинаться быстро."


async def main() -> int:
    s = load_settings(ROOT / ".env")
    key, model, ref = s.fish_key, s.fish_model, s.fish_reference_id
    print(f"модель: {model} | голос: {ref}")

    # ── HTTP ────────────────────────────────────────────────────────────────
    async with httpx.AsyncClient(timeout=120) as c:
        t0 = time.perf_counter()
        r = await c.post(
            "https://api.fish.audio/v1/tts",
            headers={"Authorization": f"Bearer {key}", "model": model, "Content-Type": "application/json"},
            json={"text": TEXT, "reference_id": ref, "format": "pcm", "sample_rate": 16000, "latency": "low"},
        )
        ttfb = time.perf_counter() - t0
        print(f"HTTP: {r.status_code}, {len(r.content)} байт PCM, всё за {ttfb:.2f} c")

    # ── WebSocket ───────────────────────────────────────────────────────────
    url = "wss://api.fish.audio/v1/tts/live"
    async with websockets.connect(
        url,
        additional_headers={"Authorization": f"Bearer {key}", "model": model},
        max_size=None,
    ) as ws:
        t0 = time.perf_counter()
        await ws.send(msgpack.packb({
            "event": "start",
            "request": {
                "text": "",
                "format": "pcm",
                "sample_rate": 16000,
                "reference_id": ref,
                "latency": "low",
                "chunk_length": 100,
                "normalize": True,
            },
        }, use_bin_type=True))
        await ws.send(msgpack.packb({"event": "text", "text": TEXT}, use_bin_type=True))
        await ws.send(msgpack.packb({"event": "flush"}, use_bin_type=True))
        await ws.send(msgpack.packb({"event": "stop"}, use_bin_type=True))

        first = None
        total = 0
        chunks = 0
        async for raw in ws:
            msg = msgpack.unpackb(raw, raw=False)
            if msg.get("event") == "audio":
                audio = msg.get("audio") or b""
                if not audio:
                    continue
                chunks += 1
                total += len(audio)
                if first is None:
                    first = time.perf_counter() - t0
                    print(f"WS: первый чанк через {first:.2f} c ({len(audio)} байт)")
            elif msg.get("event") == "finish":
                print(f"WS: финал {msg.get('reason')} за {time.perf_counter()-t0:.2f} c, чанков {chunks}, {total} байт")
                break
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
