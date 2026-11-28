# -*- coding: utf-8 -*-
"""Проверяем, работает ли reference_id на бесплатной модели s2.1-pro-free."""
import asyncio
import sys
from pathlib import Path

import httpx

BASE = "https://api.fish.audio"
KEY = sys.argv[1]
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "fish_test"
H = {"Authorization": f"Bearer {KEY}", "model": "s2.1-pro-free", "Content-Type": "application/json"}


async def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    async with httpx.AsyncClient(timeout=300) as c:
        r = await c.get(f"{BASE}/model", headers={"Authorization": f"Bearer {KEY}"}, params={"page_size": 20, "title": "russian"})
        items = r.json().get("items", []) if r.status_code < 300 else []
        print(f"публичных моделей по запросу 'russian': {len(items)}")
        for it in items[:8]:
            print("  ", it.get("_id"), "|", it.get("title"), "|", it.get("languages"))

        if not items:
            r = await c.get(f"{BASE}/model", headers={"Authorization": f"Bearer {KEY}"}, params={"page_size": 5})
            items = r.json().get("items", [])
            print("взял первые модели:", [i.get("title") for i in items[:5]])

        if not items:
            print("нет моделей для теста")
            return 1

        model = items[0]
        payload = {
            "text": "Проверка клонированного голоса через reference id. Раз, два, три.",
            "reference_id": model["_id"],
            "format": "wav",
        }
        t = await c.post(f"{BASE}/v1/tts", headers=H, json=payload)
        print(f"tts с reference_id ({model.get('title')}): {t.status_code} | ct={t.headers.get('content-type')} | {len(t.content)} байт")
        if t.status_code >= 300:
            print(t.text[:300])
            return 1
        out = OUT / "ref_test.wav"
        out.write_bytes(t.content)
        print("сохранено:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
