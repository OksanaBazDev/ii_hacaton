"""E2E Telegram: отправляем команды от пользователя и проверяем ответы бота."""
import asyncio
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

from telethon import TelegramClient

ENV_PATH = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\telegram-comments-monitoring\config\.env")
SESSION = r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\.secrets\tg_user"
BOT = "ass_boss3_bot"
LOG = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\docs\e2e\telegram-log.txt")


def load_env(path: pathlib.Path) -> dict:
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" not in line or line.strip().startswith("#"):
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


CHECKS = [
    ("/tasks", ["Задачи:"], 30),
    ("/today", ["Сегодня"], 30),
    ("/protocols", ["Протоколы"], 30),
    ("/decisions", ["Ждут решения"], 30),
    ("/stats", ["Сэкономлено"], 30),
    ("/pause 1", ["Пауза"], 30),
    ("/resume", ["Пауза снята"], 30),
    ("/help", ["Я присылаю"], 30),
    ("/send ivan.kotelnikov@develonica.ru | E2E проверка | Письмо отправлено автотестом", ["Письмо отправлено"], 90),
    ("Сколько задач в работе?", ["задач"], 120),
]


async def wait_reply_matching(client, entity, after_id: int, needles: list[str], timeout: int) -> str:
    def matches(text: str, needle: str) -> bool:
        lowered = text.lower().strip()
        target = needle.lower()
        return lowered.startswith(target) if target.endswith(":") else target in lowered

    deadline = time.time() + timeout
    while time.time() < deadline:
        messages = await client.get_messages(entity, limit=8)
        for msg in messages:
            text = msg.message or ""
            if msg.out or msg.id <= after_id or not text:
                continue
            if all(matches(text, n) for n in needles):
                return text
        await asyncio.sleep(2)
    return ""


async def wait_message(client, entity, after_id: int, timeout: int):
    deadline = time.time() + timeout
    while time.time() < deadline:
        messages = await client.get_messages(entity, limit=5)
        for msg in messages:
            if not msg.out and msg.id > after_id:
                return msg
        await asyncio.sleep(2)
    return None


BASE = "http://127.0.0.1:4173"


def api(path: str, method: str = "GET", body: dict | None = None) -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        BASE + path, data=data, method=method, headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(request) as response:
        return json.loads(response.read().decode("utf-8"))


async def main() -> int:
    env = load_env(ENV_PATH)
    client = TelegramClient(SESSION, int(env["TELEGRAM_API_ID"]), env["TELEGRAM_API_HASH"])
    await client.connect()
    entity = await client.get_entity(BOT)

    LOG.parent.mkdir(parents=True, exist_ok=True)
    lines = []
    passed = 0
    for text, needles, timeout in CHECKS:
        sent = await client.send_message(entity, text)
        reply = await wait_reply_matching(client, entity, sent.id, needles, timeout)
        ok = bool(reply) and all(n.lower() in reply.lower() for n in needles)
        passed += 1 if ok else 0
        status = "PASS" if ok else "FAIL"
        print(f"{status} {text} — {(reply or 'нет ответа').splitlines()[0][:80]}")
        lines.append(f"{status} | {text} | {reply}\n")
        await asyncio.sleep(1)

    # утверждение протокола кнопкой в Telegram
    protocols = api("/api/protocols?tenant=develonica")
    protocol_line = "FAIL | кнопка утверждения протокола | нет протоколов"
    if protocols:
        protocol_id = protocols[0]["id"]
        api("/api/protocol/reopen?tenant=develonica", "POST", {"id": protocol_id})
        sent = await client.send_message(entity, f"/protocol {protocol_id}")
        card = await wait_message(client, entity, sent.id, 40)
        clicked = False
        if card is not None and card.buttons:
            await card.click(0, 0)
            clicked = True
            await asyncio.sleep(4)
        status = api(f"/api/protocol/get?id={urllib.parse.quote(protocol_id)}&tenant=develonica").get("status")
        ok = clicked and status == "approved"
        passed += 1 if ok else 0
        protocol_line = f"{'PASS' if ok else 'FAIL'} | кнопка утверждения протокола | статус {status}"
        print(protocol_line)
        lines.append(protocol_line + "\n")

    # голосовое сообщение
    voice_path = pathlib.Path(
        r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\.tmp\voice-e2e.ogg"
    )
    voice_ok = False
    if voice_path.exists():
        voice_sent = await client.send_file(entity, str(voice_path), voice_note=True)
        voice_reply = ""
        deadline = time.time() + 180
        while time.time() < deadline:
            messages = await client.get_messages(entity, limit=8)
            for msg in messages:
                text = msg.message or ""
                if msg.out or msg.id <= voice_sent.id or not text:
                    continue
                if text.startswith("🎤"):
                    continue
                voice_reply = text
                break
            if voice_reply:
                break
            await asyncio.sleep(3)
        voice_ok = bool(voice_reply) and "не получилось" not in voice_reply.lower()
        passed += 1 if voice_ok else 0
        voice_line = f"{'PASS' if voice_ok else 'FAIL'} | голосовое сообщение | {(voice_reply or 'нет ответа').splitlines()[0][:70]}"
        print(voice_line)
        lines.append(voice_line + "\n")


    # хуки: список и переключение кнопкой
    hooks_before = api("/api/hooks?tenant=develonica")
    sent_hooks = await client.send_message(entity, "/hooks")
    hooks_card = await wait_message(client, entity, sent_hooks.id, 40)
    hooks_ok = False
    if hooks_card is not None and hooks_card.buttons and hooks_before:
        await hooks_card.click(0, 0)
        await asyncio.sleep(3)
        hooks_after = api("/api/hooks?tenant=develonica")
        first_before = hooks_before[0].get("enabled")
        first_after = next((h.get("enabled") for h in hooks_after if h.get("id") == hooks_before[0].get("id")), first_before)
        hooks_ok = first_before != first_after
        # возвращаем как было
        if hooks_ok:
            api("/api/hooks/toggle?tenant=develonica", "POST", {"id": hooks_before[0]["id"], "enabled": first_before})
    hooks_line = f"{'PASS' if hooks_ok else 'FAIL'} | хуки в боте | переключение кнопкой"
    print(hooks_line)
    lines.append(hooks_line + "\n")
    passed += 1 if hooks_ok else 0

    total = len(CHECKS) + 3
    lines.append(f"итого: {passed}/{total}\n")
    LOG.write_text("\n".join(lines), encoding="utf-8")
    await client.disconnect()
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
