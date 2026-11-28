# -*- coding: utf-8 -*-
"""Отправить фразу и дождаться окончания, замерив тайминги."""
import asyncio
import sys
import time

import httpx

BASE = "http://127.0.0.1:8770"


async def main() -> int:
    text = sys.argv[1] if len(sys.argv) > 1 else "Привет"
    async with httpx.AsyncClient(timeout=60) as c:
        t0 = time.perf_counter()
        r = await c.post(f"{BASE}/api/speak", json={"text": text})
        j = r.json()
        print(f"sent: {j} за {time.perf_counter()-t0:.2f} c")

        last_status = None
        while time.perf_counter() - t0 < 120:
            st = (await c.get(f"{BASE}/api/state")).json()
            if st["status"] != last_status:
                print(f"  [{time.perf_counter()-t0:5.2f} c] {st['status']}"
                      + (f" | {st['current'][:50]}" if st.get("current") else ""))
                last_status = st["status"]
            if st["status"] == "idle" and last_status == "idle" and time.perf_counter() - t0 > 3:
                break
            await asyncio.sleep(0.3)
        print(f"итого: {time.perf_counter()-t0:.2f} c")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
