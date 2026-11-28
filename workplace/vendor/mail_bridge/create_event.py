#!/usr/bin/env python3
"""Создание и удаление события в календаре Exchange (внутри контейнера mail-merge-sync).

  python create_event.py --mailbox mailbox_develonica --action create --subject "..." \
      --start 2026-12-01T10:00:00+03:00 --end 2026-12-01T10:15:00+03:00
  python create_event.py --mailbox mailbox_develonica --action delete --id <item_id>
"""
import argparse
import json
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import yaml
from exchangelib import Account, CalendarItem, Configuration, Credentials, DELEGATE


def connect(mailbox_id: str, config_path: str):
    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = yaml.safe_load(fh)
    boxes = [m for m in cfg.get("mailboxes", []) if m.get("id") == mailbox_id]
    if not boxes:
        raise SystemExit(f"mailbox {mailbox_id} not found")
    mb = boxes[0]
    if mb.get("backend") == "eas":
        raise SystemExit("eas mailbox: используйте EWS-учётку")
    creds = Credentials(mb["username"], mb["password"])
    config = Configuration(
        server=mb["server"],
        credentials=creds,
        auth_type="NTLM" if mb.get("access_type") == "DELEGATE" else "BASIC",
    )
    return Account(mb["email"], config=config, autodiscover=False, access_type=DELEGATE)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mailbox", required=True)
    ap.add_argument("--config", default="/app/config.yaml")
    ap.add_argument("--action", choices=["create", "delete", "delete-subject"], default="create")
    ap.add_argument("--subject", default="")
    ap.add_argument("--body", default="")
    ap.add_argument("--start")
    ap.add_argument("--end")
    ap.add_argument("--tz", default="Europe/Moscow")
    ap.add_argument("--id")
    args = ap.parse_args()

    account = connect(args.mailbox, args.config)

    if args.action == "delete-subject":
        if not args.subject or not args.start:
            print(json.dumps({"error": "нужны --subject и --start (дата)"}))
            return 2
        tz = ZoneInfo(args.tz)
        day = datetime.fromisoformat(args.start[:10]).replace(tzinfo=tz)
        items = account.calendar.filter(start__range=(day, day + timedelta(days=1)))
        deleted = []
        for item in items:
            if args.subject.lower() in (item.subject or "").lower():
                deleted.append(item.id)
                item.delete()
        print(json.dumps({"deleted": deleted}))
        return 0

    if args.action == "delete":
        if not args.id:
            print(json.dumps({"error": "нужен --id"}))
            return 2
        item = account.calendar.get(id=args.id)
        item.delete()
        print(json.dumps({"deleted": args.id}))
        return 0

    if not args.start or not args.end:
        print(json.dumps({"error": "нужны --start и --end"}))
        return 2

    tz = ZoneInfo(args.tz)
    start = datetime.fromisoformat(args.start).replace(tzinfo=None).replace(tzinfo=tz) if args.start else None
    end = datetime.fromisoformat(args.end).replace(tzinfo=None).replace(tzinfo=tz) if args.end else None
    item = CalendarItem(
        account=account,
        folder=account.calendar,
        subject=args.subject or "workplace test",
        body=args.body,
        start=start,
        end=end,
    )
    item.save()
    print(json.dumps({"id": item.id, "uid": item.uid, "start": item.start.isoformat(), "end": item.end.isoformat()}, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
