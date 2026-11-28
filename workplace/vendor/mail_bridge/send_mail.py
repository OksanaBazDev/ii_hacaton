#!/usr/bin/env python3
"""Отправка письма через Exchange (EWS) из контейнера mail-merge-sync.

  python send_mail.py --mailbox mailbox_develonica --to user@example.com --subject "..." --body "..."
"""
import argparse
import json
import sys

import yaml
from exchangelib import Account, Configuration, Credentials, DELEGATE, HTMLBody, Mailbox, Message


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
    ap.add_argument("--to", required=True)
    ap.add_argument("--subject", required=True)
    ap.add_argument("--body", default="")
    args = ap.parse_args()

    account = connect(args.mailbox, args.config)
    recipients = [part.strip() for part in args.to.replace(";", ",").split(",") if part.strip()]
    if not recipients:
        raise SystemExit("no recipients")
    message = Message(
        account=account,
        folder=account.sent,
        subject=args.subject,
        body=HTMLBody("<pre style='font-family:Segoe UI,Arial'>" + args.body.replace("&", "&amp;").replace("<", "&lt;") + "</pre>"),
        to_recipients=[Mailbox(email_address=address) for address in recipients],
    )
    message.send_and_save()
    print(json.dumps({"ok": True, "to": ", ".join(recipients), "subject": args.subject}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
