"""Авторизация пользовательского аккаунта Telegram для теста кнопок.

Сессия и состояние — в workplace/.secrets (не трогаем чужие проекты).
"""
import argparse
import json
import pathlib
import sys

from telethon import TelegramClient
from telethon.errors import SessionPasswordNeededError

ENV_PATH = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\telegram-comments-monitoring\config\.env")
SECRETS = pathlib.Path(r"C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace\.secrets")
SESSION = SECRETS / "tg_user"
STATE = SECRETS / "tg_login.json"


def load_env(path: pathlib.Path) -> dict:
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--request", action="store_true")
    ap.add_argument("--code")
    ap.add_argument("--password")
    args = ap.parse_args()

    SECRETS.mkdir(parents=True, exist_ok=True)
    env = load_env(ENV_PATH)
    client = TelegramClient(str(SESSION), int(env["TELEGRAM_API_ID"]), env["TELEGRAM_API_HASH"])
    await client.connect()

    if await client.is_user_authorized():
        me = await client.get_me()
        print(f"уже авторизован: id={me.id} username={me.username}")
        await client.disconnect()
        return 0

    if args.request:
        sent = await client.send_code_request(env["TELEGRAM_PHONE"])
        STATE.write_text(json.dumps({"phone_code_hash": sent.phone_code_hash}), encoding="utf-8")
        print("код отправлен в Telegram, phone_code_hash сохранён")
        await client.disconnect()
        return 0

    if not args.code:
        print("нужен --code")
        await client.disconnect()
        return 2

    state = json.loads(STATE.read_text(encoding="utf-8"))
    try:
        await client.sign_in(env["TELEGRAM_PHONE"], args.code, phone_code_hash=state["phone_code_hash"])
    except SessionPasswordNeededError:
        if not args.password:
            print("нужен пароль 2FA: --password")
            await client.disconnect()
            return 3
        await client.sign_in(password=args.password)

    me = await client.get_me()
    print(f"вход выполнен: id={me.id} username={me.username}")
    await client.disconnect()
    return 0


if __name__ == "__main__":
    sys.exit(__import__("asyncio").run(main()))
