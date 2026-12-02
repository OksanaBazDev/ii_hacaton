#!/usr/bin/env python3
"""Seed DemoMail with at most 5 test messages per run.

Hard rule: never more than 5 per invocation. This avoids Yandex IMAP/SMTP
rate limits. Re-run later for another batch of 5; do not raise the limit.
"""
from __future__ import annotations

import imaplib
import os
import smtplib
import ssl
import sys
import time
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import format_datetime

MAX_BATCH = 5
FOLDER = os.environ.get("YANDEX_MAIL_FOLDER", "DemoMail")
EMAIL = os.environ["YANDEX_EMAIL"]
PASSWORD = os.environ["YANDEX_APP_PASSWORD"]
IMAP_HOST = os.environ.get("YANDEX_IMAP_HOST", "imap.yandex.ru")
SMTP_HOST = os.environ.get("YANDEX_SMTP_HOST", "smtp.yandex.ru")

MESSAGES = [
    ("Повторный запрос КП для «Северный Ветер»",
     "Просим подготовить коммерческое предложение для клиента «Северный Ветер»."),
    ("Длинная переписка по клиенту «Ромашка-Ритейл»",
     "Клиент прислал несколько писем по текущему проекту. Нужно разобраться и ответить."),
    ("PDF-отчёт по бюджету Q1",
     "Отчёт по бюджету Q1 во вложении. Информация для сводки."),
    ("Письмо от генерального директора: стратегическая инициатива",
     "Прошу включить стратегическую инициативу в план и дать предложения."),
    ("Спам: выгодное предложение",
     "Получите скидку 90% по специальной ссылке. Это рассылка."),
]

assert len(MESSAGES) <= MAX_BATCH


def connect() -> imaplib.IMAP4_SSL:
    conn = imaplib.IMAP4_SSL(IMAP_HOST, 993, ssl_context=ssl.create_default_context(), timeout=25)
    conn.login(EMAIL, PASSWORD)
    return conn


def exists(message_id: str) -> bool:
    conn = connect()
    try:
        conn.select(FOLDER, readonly=True)
        status, data = conn.search(None, "HEADER", "Message-ID", message_id)
        return bool(status == "OK" and data and data[0])
    finally:
        try:
            conn.logout()
        except Exception:
            pass


def move_to_folder(message_id: str) -> bool:
    for attempt in range(1, 5):
        conn = None
        try:
            conn = connect()
            conn.select("INBOX")
            status, data = conn.search(None, "HEADER", "Message-ID", message_id)
            nums = data[0].split() if status == "OK" and data and data[0] else []
            if not nums:
                return False
            for n in nums:
                conn.copy(n, FOLDER)
                conn.store(n, "+FLAGS", "\\Deleted")
            conn.expunge()
            return True
        except Exception as exc:
            print(f"move retry {message_id} {attempt}: {type(exc).__name__}", flush=True)
        finally:
            try:
                if conn:
                    conn.logout()
            except Exception:
                pass
        time.sleep(20)
    return False


def main() -> None:
    if "--dry-run" in sys.argv:
        for subject, _ in MESSAGES[:MAX_BATCH]:
            print("would seed:", subject)
        return

    sent: list[tuple[str, str]] = []
    with smtplib.SMTP_SSL(SMTP_HOST, 465, context=ssl.create_default_context(), timeout=30) as smtp:
        smtp.login(EMAIL, PASSWORD)
        for i, (subject, body) in enumerate(MESSAGES[:MAX_BATCH], 1):
            message_id = f"<demo-batch-{int(time.time())}-{i}@example.test>"
            if exists(message_id):
                print("exists, skip:", subject, flush=True)
                continue
            msg = EmailMessage()
            msg["From"] = EMAIL
            msg["To"] = EMAIL
            msg["Subject"] = subject
            msg["Date"] = format_datetime(datetime.now(timezone.utc))
            msg["Message-ID"] = message_id
            msg.set_content(body)
            smtp.send_message(msg)
            sent.append((message_id, subject))
            print(f"sent {len(sent)}/{MAX_BATCH}: {subject}", flush=True)
            time.sleep(20)

    moved = 0
    for message_id, subject in sent:
        if move_to_folder(message_id):
            moved += 1
            print("moved:", subject, flush=True)
        else:
            print("NOT moved (stays in INBOX):", subject, flush=True)
        time.sleep(10)

    conn = connect()
    conn.select(FOLDER, readonly=True)
    status, data = conn.search(None, "ALL")
    total = len(data[0].split()) if status == "OK" and data and data[0] else 0
    conn.logout()
    print(f"batch={len(sent)} moved={moved} folder={FOLDER} total={total}")


if __name__ == "__main__":
    main()
