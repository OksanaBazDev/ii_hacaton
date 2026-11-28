"""Отправка сообщения боту от имени пользователя (для проверки команд)."""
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
    text = " ".join(sys.argv[1:]) or "/help"
    env = load_env(ENV_PATH)
    client = TelegramClient(SESSION, int(env["TELEGRAM_API_ID"]), env["TELEGRAM_API_HASH"])
    await client.connect()
    entity = await client.get_entity(BOT)
    sent = await client.send_message(entity, text)
    print("отправлено:", sent.id, repr(text))
    await client.disconnect()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
