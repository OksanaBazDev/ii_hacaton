#!/usr/bin/env python3
"""Ответ на приглашение в календаре: accept/decline/tentative, при необходимости с новым временем.

  python respond_calendar.py --mailbox mailbox_develonica --uid <uid> --action decline \
    --propose-start 2026-12-08T15:00:00+03:00 --propose-end 2026-12-08T15:30:00+03:00 --comment "предлагаю другое время"
"""
import argparse
import json
import sys
from datetime import datetime

import yaml
from exchangelib import Account, Configuration, Credentials, DELEGATE, EWSDateTime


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


def parse_dt(value: str | None):
    if not value:
        return None
    return EWSDateTime.from_datetime(datetime.fromisoformat(value))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mailbox", required=True)
    ap.add_argument("--config", default="/app/config.yaml")
    ap.add_argument("--uid", required=True)
    ap.add_argument("--action", choices=["accept", "decline", "tentative"], required=True)
    ap.add_argument("--propose-start")
    ap.add_argument("--propose-end")
    ap.add_argument("--comment", default="")
    args = ap.parse_args()

    account = connect(args.mailbox, args.config)
    item = account.calendar.filter(uid=args.uid).get()
    kwargs = {}
    proposed_start = parse_dt(args.propose_start)
    proposed_end = parse_dt(args.propose_end)
    if proposed_start and proposed_end:
        kwargs["proposed_start"] = proposed_start
        kwargs["proposed_end"] = proposed_end
    if args.comment:
        kwargs["body"] = args.comment

    if args.action == "accept":
        item.accept(**kwargs)
    elif args.action == "tentative":
        item.tentatively_accept(**kwargs)
    else:
        item.decline(**kwargs)

    print(json.dumps({"ok": True, "uid": args.uid, "action": args.action, "proposed": bool(proposed_start)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
