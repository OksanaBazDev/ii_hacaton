# -*- coding: utf-8 -*-
"""Замер сквозной задержки: от POST /api/speak до первого PCM-чанка в браузере."""
import asyncio
import json
import time

import httpx
import websockets

BASE = "http://127.0.0.1:8770"
TEXT = "Здравствуйте! Это проверка задержки сквозного тракта. Дальше идёт вторая фраза."


async def main() -> int:
    async with websockets.connect("ws://127.0.0.1:8770/ws") as ws:
        await ws.recv()  # hello
        t0 = time.perf_counter()
        async with httpx.AsyncClient(timeout=30) as c:
            await c.post(f"{BASE}/api/speak", json={"text": TEXT})

        first_pcm = None
        start_ev = None
        bytes_total = 0
        try:
            while True:
                msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=30))
                if msg["type"] == "utterance_start" and start_ev is None:
                    start_ev = time.perf_counter() - t0
                elif msg["type"] == "pcm":
                    bytes_total += len(msg["data"]) * 3 // 4
                    if first_pcm is None:
                        first_pcm = time.perf_counter() - t0
                elif msg["type"] == "utterance_end":
                    print(f"фраза готова: {msg['duration']} c звука")
                elif msg["type"] == "turn_end":
                    break
        except asyncio.TimeoutError:
            pass

        print(f"utterance_start: {start_ev:.2f} c" if start_ev else "нет старта")
        print(f"ПЕРВЫЙ ЗВУК:     {first_pcm:.2f} c" if first_pcm else "нет звука")
        print(f"всего PCM:       {bytes_total/1024:.0f} КБ")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
