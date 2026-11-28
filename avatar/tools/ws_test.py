# -*- coding: utf-8 -*-
"""Проверка WebSocket-канала, который слушает страница /stream."""
import asyncio
import json

import httpx
import websockets


async def main() -> int:
    async with websockets.connect("ws://127.0.0.1:8770/ws") as ws:
        hello = json.loads(await ws.recv())
        print("hello:", json.dumps(hello, ensure_ascii=False)[:200])

        async with httpx.AsyncClient(timeout=30) as c:
            await c.post("http://127.0.0.1:8770/api/speak", json={"text": "Проверка канала. Один, два."})

        events = []
        try:
            while len(events) < 6:
                msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=25))
                events.append(msg["type"])
                if msg["type"] == "utterance":
                    print("utterance:", msg["text"][:50], "| audio:", msg["audio"], "|", msg["duration"], "c")
                elif msg["type"] == "state":
                    print("state:", msg["state"]["status"], "| voice:", msg["state"]["voice"])
                elif msg["type"] == "error":
                    print("ERROR:", msg["message"])
        except asyncio.TimeoutError:
            pass
        print("события:", events)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
