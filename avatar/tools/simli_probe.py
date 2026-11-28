# -*- coding: utf-8 -*-
"""Проверка ключа Simli: токен, список своих аватаров, история сессий."""
import asyncio
import json
import sys

import httpx

KEY = sys.argv[1]
BASE = "https://api.simli.ai"
H = {"x-simli-api-key": KEY}


async def probe(c: httpx.AsyncClient, method: str, path: str, **kw):
    try:
        r = await c.request(method, BASE + path, headers=H, **kw)
    except Exception as exc:  # noqa: BLE001
        print(f"{method} {path}: сеть — {exc}")
        return None
    body = r.text[:600].replace("\n", " ")
    print(f"{method} {path}: {r.status_code} {body}")
    return r


async def main() -> int:
    async with httpx.AsyncClient(timeout=30) as c:
        token = await probe(
            c, "POST", "/compose/token",
            json={
                "faceId": "14c60d62-6ebf-424d-b626-1f4f91c33b04",
                "apiVersion": "v2",
                "audioInputFormat": "pcm16",
                "handleSilence": True,
                "maxSessionLength": 600,
                "streaming_width": 1024,
                "streaming_height": 576,
            },
        )
        if token and token.status_code == 200:
            data = token.json()
            t = data.get("session_token", "")
            print(f"  → токен получен, длина {len(t)}, warnings={data.get('warnings')}")

        for path in ("/faces", "/session/history", "/active-sessions", "/account/usage"):
            await probe(c, "GET", path)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
