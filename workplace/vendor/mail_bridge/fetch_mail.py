#!/usr/bin/env python3
"""Чтение почты из контейнера mail-merge-sync (EWS через exchangelib).

Запускается внутри контейнера:
  python /app/mail_bridge/fetch_mail.py --mailbox mailbox_develonica --limit 20
Печатает по одной JSON-строке на письмо в stdout.
"""
import argparse
import json
import re
import sys

import yaml
from exchangelib import Account, Configuration, Credentials, DELEGATE


def strip_html(text: str) -> str:
    text = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", text or "")
    text = re.sub(r"(?is)<br\s*/?>", "\n", text)
    text = re.sub(r"(?is)</p>", "\n", text)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    text = re.sub(r"&nbsp;", " ", text)
    text = re.sub(r"&amp;", "&", text)
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mailbox", required=True, help="id из config.yaml")
    ap.add_argument("--limit", type=int, default=20)
    ap.add_argument("--config", default="/app/config.yaml")
    ap.add_argument("--folder", default="inbox")
    args = ap.parse_args()

    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = yaml.safe_load(fh)

    boxes = [m for m in cfg.get("mailboxes", []) if m.get("id") == args.mailbox]
    if not boxes:
        print(json.dumps({"error": f"mailbox {args.mailbox} not found"}))
        return 2
    mb = boxes[0]

    if mb.get("backend") == "eas":
        print(json.dumps({"error": "eas mailbox: используйте EWS-учётку"}))
        return 3

    creds = Credentials(mb["username"], mb["password"])
    config = Configuration(
        server=mb["server"],
        credentials=creds,
        auth_type="NTLM" if mb.get("access_type") == "DELEGATE" else "BASIC",
    )
    account = Account(
        mb["email"],
        config=config,
        autodiscover=False,
        access_type=DELEGATE,
    )

    folder = account.inbox if args.folder == "inbox" else account.sent
    qs = folder.all().order_by("-datetime_received")[: args.limit]

    for item in qs:
        body = item.text_body or strip_html(item.body or "")
        sender = item.sender
        payload = {
            "id": item.message_id or item.id,
            "subject": item.subject or "",
            "from_name": (sender.name if sender else "") or "",
            "from_email": (sender.email_address if sender else "") or "",
            "to": [r.email_address for r in (item.to_recipients or [])],
            "received": item.datetime_received.isoformat() if item.datetime_received else None,
            "is_read": bool(item.is_read),
            "body": (body or "")[:8000],
            "folder": args.folder,
        }
        print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
