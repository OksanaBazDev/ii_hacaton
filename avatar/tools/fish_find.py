# -*- coding: utf-8 -*-
"""Ищем голосовую модель пользователя: свежие модели и попытки self-фильтра."""
import asyncio
import sys
from datetime import datetime, timezone

import httpx

BASE = "https://api.fish.audio"
KEY = sys.argv[1]
AUTH = {"Authorization": f"Bearer {KEY}"}


def ts(v):
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).astimezone()
    except Exception:  # noqa: BLE001
        return None


async def main() -> int:
    async with httpx.AsyncClient(timeout=60) as c:
        for params in (
            {"page_size": 20, "sort_by": "created_at", "order": "desc"},
            {"page_size": 20, "self": "true"},
            {"page_size": 20, "mine": "true"},
        ):
            r = await c.get(f"{BASE}/model", headers=AUTH, params=params)
            print(f"\nGET /model {params}: {r.status_code}")
            if r.status_code >= 300:
                print(" ", r.text[:200])
                continue
            items = r.json().get("items", [])
            print(f"  моделей: {len(items)}")
            for it in items[:8]:
                created = ts(it.get("created_at"))
                print(f"  {it.get('_id')} | {it.get('title')!r} | {it.get('languages')} | "
                      f"{created:%d.%m %H:%M}" if created else f"  {it.get('_id')} | {it.get('title')!r}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
