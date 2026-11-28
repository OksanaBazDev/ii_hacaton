# -*- coding: utf-8 -*-
"""Что доступно на бесплатном аккаунте Fish: баланс, tts с моделью в теле/заголовке."""
import asyncio
import sys

import httpx

BASE = "https://api.fish.audio"
KEY = sys.argv[1]
AUTH = {"Authorization": f"Bearer {KEY}"}


async def main() -> int:
    async with httpx.AsyncClient(timeout=120) as c:
        for path in ("/wallet", "/wallet/balance", "/me", "/user/me", "/model"):
            try:
                r = await c.get(BASE + path, headers=AUTH)
                print(f"GET {path}: {r.status_code} {r.text[:220]}")
            except Exception as exc:  # noqa: BLE001
                print(f"GET {path}: {exc}")

        text = "Проверка бесплатной модели."
        variants = [
            ("header only", {**AUTH, "model": "s2.1-pro-free", "Content-Type": "application/json"},
             {"text": text, "format": "wav"}),
            ("body model", {**AUTH, "Content-Type": "application/json"},
             {"text": text, "format": "wav", "model": "s2.1-pro-free"}),
            ("no model", {**AUTH, "Content-Type": "application/json"},
             {"text": text, "format": "wav"}),
        ]
        for name, headers, body in variants:
            r = await c.post(f"{BASE}/v1/tts", headers=headers, json=body)
            print(f"POST /v1/tts [{name}]: {r.status_code} | ct={r.headers.get('content-type')} | {r.text[:160] if r.status_code >= 300 else str(len(r.content)) + ' байт'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
