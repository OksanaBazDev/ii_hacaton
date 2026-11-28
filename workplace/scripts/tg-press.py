"""Нажатие inline-кнопки под сообщением бота от имени пользовательского аккаунта.

Использует telethon-сессию из проекта telegram-comments-monitoring (не изменяет его).
Запуск: python scripts/tg-press.py <message_id> [--list|--press <prefix>]
"""
import argparse
import asyncio
import os
import sys

from telethon import TelegramClient
from telethon.tl.functions.messages import GetBotCallbackAnswerRequest

ENV_PATH = r"C:\Users\IKotelnikov\Desktop\Projects\telegram-comments-monitoring\config\.env"
SESSION = r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\.secrets\tg_user"
BOT = "ass_boss3_bot"


def load_env(path: str) -> dict:
    values = {}
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            values[key.strip()] = val.strip().strip('"').strip("'")
    return values


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("message_id", type=int)
    ap.add_argument("--press", default=None, help="префикс callback_data")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    env = load_env(ENV_PATH)
    api_id = int(env["TELEGRAM_API_ID"])
    api_hash = env["TELEGRAM_API_HASH"]

    client = TelegramClient(SESSION, api_id, api_hash)
    await client.connect()
    if not await client.is_user_authorized():
        print("сессия не авторизована")
        return 2

    entity = await client.get_entity(BOT)
    message = await client.get_messages(entity, ids=args.message_id)
    if not message:
        print("сообщение не найдено")
        return 3

    buttons = []
    if message.reply_markup and getattr(message.reply_markup, "rows", None):
        for row in message.reply_markup.rows:
            for btn in row.buttons:
                data = getattr(btn, "data", None)
                text_ = getattr(btn, "text", "")
                buttons.append((text_, data))
                print(f"кнопка: {text_!r} data={data!r}")

    if args.list or not args.press:
        await client.disconnect()
        return 0

    target = next((d for _, d in buttons if d and d.decode().startswith(args.press)), None)
    if not target:
        print("кнопка с таким префиксом не найдена")
        await client.disconnect()
        return 4

    result = await client(GetBotCallbackAnswerRequest(peer=entity, msg_id=args.message_id, data=target))
    print("ответ бота:", getattr(result, "message", None))
    await client.disconnect()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

