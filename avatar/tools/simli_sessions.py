# -*- coding: utf-8 -*-
"""Ищем эндпоинты управления сессиями Simli: сколько активно и можно ли закрыть."""
import asyncio
import sys

import httpx

BASE = "https://api.simli.ai"
KEY = sys.argv[1]
H = {"x-simli-api-key": KEY}

PATHS = [
    ("GET", "/session/active-count"),
    ("GET", "/sessions/active"),
    ("GET", "/session/history"),
    ("GET", "/sessions"),
    ("GET", "/active-session-count"),
    ("GET", "/usage"),
    ("GET", "/account"),
]


async def main() -> int:
    async with httpx.AsyncClient(timeout=20) as c:
        for method, p in PATHS:
            try:
                r = await c.request(method, BASE + p, headers=H)
                print(f"{method} {p}: {r.status_code} {r.text[:160]}")
            except Exception as exc:  # noqa: BLE001
                print(f"{method} {p}: {exc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
