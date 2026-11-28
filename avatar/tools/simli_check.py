# -*- coding: utf-8 -*-
"""Проверка ключа Simli: минтим session_token на стоковом лице."""
import asyncio
import json
import sys

import httpx

KEY = sys.argv[1] if len(sys.argv) > 1 else ""
FACE = sys.argv[2] if len(sys.argv) > 2 else "14c60d62-6ebf-424d-b626-1f4f91c33b04"


async def main() -> int:
    payload = {
        "faceId": FACE,
        "apiVersion": "v2",
        "audioInputFormat": "pcm16",
        "handleSilence": True,
        "maxSessionLength": 600,
        "streaming_width": 1024,
        "streaming_height": 576,
    }
    async with httpx.AsyncClient(timeout=30) as c:
        r = await c.post(
            "https://api.simli.ai/compose/token",
            json=payload,
            headers={"x-simli-api-key": KEY},
        )
    print("HTTP", r.status_code)
    try:
        data = r.json()
    except Exception:
        print(r.text[:400])
        return 1
    token = data.get("session_token")
    if token:
        print("session_token:", token[:24] + "…" + token[-6:], f"(len={len(token)})")
        print("warnings:", data.get("warnings"))
        return 0
    print(json.dumps(data, ensure_ascii=False)[:500])
    return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
