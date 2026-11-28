# -*- coding: utf-8 -*-
"""Сквозной тест: текст → голос → файлы → события + замер задержки."""
import asyncio
import json
import time

import httpx

BASE = "http://127.0.0.1:8770"
TEXT = (
    "Здравствуйте! Меня зовут ИИ-ассистент, я представляю владельца этого профиля. "
    "Я слушаю встречу, готовлю ответ и озвучиваю его своим голосом. "
    "Проверим синхронизацию: раз, два, три."
)


async def main() -> int:
    async with httpx.AsyncClient(timeout=60) as c:
        info = (await c.get(f"{BASE}/api/info")).json()
        print("info:", json.dumps(info, ensure_ascii=False))

        t0 = time.perf_counter()
        r = await c.post(f"{BASE}/api/speak", json={"text": TEXT})
        print("speak:", r.status_code, json.dumps(r.json(), ensure_ascii=False))
        if r.status_code != 200 or not r.json().get("ok"):
            return 1

        first_audio = None
        seen = []
        for _ in range(120):
            st = (await c.get(f"{BASE}/api/state")).json()
            if st.get("audio") and first_audio is None:
                first_audio = time.perf_counter() - t0
            cur = st.get("current")
            if cur and cur not in seen:
                seen.append(cur)
            if st["status"] in ("idle", "error") and len(seen) >= 2:
                break
            await asyncio.sleep(0.1)

        print(f"первый аудиофайл готов через: {first_audio:.2f} c" if first_audio else "аудио не появилось")
        print(f"фраз обработано: {len(seen)}")
        print("финальное состояние:", json.dumps((await c.get(f'{BASE}/api/state')).json(), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
