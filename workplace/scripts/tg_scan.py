"""Сканирование последних сообщений бота: id, наличие кнопок, данные кнопок."""
import asyncio
import pathlib
import sys

from telethon import TelegramClient

ENV_PATH = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\telegram-comments-monitoring\config\.env")
SESSION = r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\.secrets\tg_user"
BOT = "ass_boss3_bot"


def load_env(path: pathlib.Path) -> dict:
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" not in line or line.strip().startswith("#"):
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


async def main() -> int:
    env = load_env(ENV_PATH)
    client = TelegramClient(SESSION, int(env["TELEGRAM_API_ID"]), env["TELEGRAM_API_HASH"])
    await client.connect()
    entity = await client.get_entity(BOT)
    messages = await client.get_messages(entity, limit=int(sys.argv[1]) if len(sys.argv) > 1 else 8)
    for m in messages:
        rows = getattr(getattr(m, "reply_markup", None), "rows", None) or []
        buttons = [(b.text, getattr(b, "data", None)) for r in rows for b in r.buttons]
        head = (m.message or "").splitlines()[0][:50]
        print(f"id={m.id} buttons={len(buttons)} text={head!r}")
        for text, data in buttons[:4]:
            print(f"   {text!r} {data!r}")
    await client.disconnect()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
