#!/usr/bin/env python3
"""Чтение календаря из контейнера mail-merge-sync (EWS через exchangelib).

Запуск внутри контейнера:
  python /app/mail_bridge/fetch_calendar.py --mailbox mailbox_develonica --days 7
Печатает по одной JSON-строке на событие.
"""
import argparse
import json
import re
import sys
from datetime import datetime, timedelta, timezone

import yaml
from exchangelib import Account, Configuration, Credentials, DELEGATE


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mailbox", required=True)
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--back", type=int, default=0)
    ap.add_argument("--config", default="/app/config.yaml")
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
    account = Account(mb["email"], config=config, autodiscover=False, access_type=DELEGATE)

    start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=args.back)
    end = start + timedelta(days=args.days + args.back)
    items = account.calendar.view(start=start, end=end)

    for item in items:
        text_body = getattr(item, "text_body", None) or ""
        link_match = re.search(r"https?://[^\s<>\"']+", text_body)
        link = link_match.group(0) if link_match else getattr(item, "online_meeting_url", None)
        payload = {
            "uid": getattr(item, "uid", None) or str(item.id),
            "summary": item.subject or "",
            "start": item.start.isoformat() if item.start else None,
            "end": item.end.isoformat() if item.end else None,
            "categories": list(item.categories or []),
            "organizer": getattr(getattr(item, "organizer", None), "email_address", None),
            "attendees": [
                getattr(a, "email_address", "")
                for a in (getattr(item, "required_attendants", None) or [])
            ],
            "recurring": bool(getattr(item, "is_recurring", False)),
            "location": getattr(getattr(item, "location", None), "display_name", None),
            "link": link,
        }
        print(json.dumps(payload, ensure_ascii=False, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
