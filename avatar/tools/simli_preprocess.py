# -*- coding: utf-8 -*-
"""Пробуем preprocess фото для Trinity-2: безопасно, аватар не создаёт.

Если вернёт 200 — у нас есть кадрированное фото и доступ к созданию аватара.
Если 402/403 — упёрлись в тариф.
"""
import asyncio
import sys
from pathlib import Path

import httpx

KEY = sys.argv[1]
IMG = Path(sys.argv[2])


async def main() -> int:
    async with httpx.AsyncClient(timeout=120) as c:
        with open(IMG, "rb") as f:
            r = await c.post(
                "https://api.simli.ai/faces/trinity/preprocess",
                headers={"x-simli-api-key": KEY},
                files={"image": (IMG.name, f, "image/png")},
            )
    print("HTTP", r.status_code, "| content-type:", r.headers.get("content-type"))
    if r.status_code == 200:
        out = IMG.parent / "trinity_reframed.png"
        out.write_bytes(r.content)
        print("сохранено:", out, len(r.content), "байт")
    else:
        print(r.text[:600])
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
