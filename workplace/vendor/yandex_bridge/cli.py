# FILE: workplace/vendor/yandex_bridge/cli.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Единая точка входа моста Яндекс.Почты/Календаря: команды, JSON-конверт, коды выхода.
#   SCOPE: mail-list, mail-send, cal-list, cal-create, cal-update, cal-delete, check, selftest.
#   DEPENDS: yb_config.py, yb_mail.py, yb_caldav.py, yb_selftest.py
#   LINKS: src/connectors/yandex.ts, scripts/yandex-check.ts, docs/yandex.md
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   main - разбор команды, вызов, JSON-ответ, код выхода
#   cmd_mail_list / cmd_mail_send - команды почты
#   cmd_cal_list / cmd_cal_create / cmd_cal_update / cmd_cal_delete - команды календаря
#   cmd_check - сводная проверка IMAP/SMTP/CalDAV
#   cmd_selftest - офлайн-проверки парсеров без сети
# END_MODULE_MAP
"""CLI моста Яндекс.Почты и Яндекс.Календаря.

Все ответы — один JSON-объект в stdout:
  {"ok": true, "data": ...}
  {"ok": false, "error": {"code": "...", "message": "...", "hint": "..."}}
Пароль приложения берётся только из окружения и никогда не попадает в вывод.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import traceback
from typing import Any, Callable

from yb_config import BridgeError, load_config, mask_email, redact_secret, timeout_from_env
from yb_mail import check_imap, check_smtp, list_mail, send_mail
from yb_caldav import check_caldav, CalDavClient

EXIT_CODES = {
    "config_missing": 2,
    "config_invalid": 2,
    "invalid_input": 2,
    "invalid_recipient": 2,
    "imap_auth_failed": 3,
    "smtp_auth_failed": 3,
    "caldav_auth_failed": 3,
    "caldav_forbidden": 3,
    "imap_unreachable": 4,
    "smtp_unreachable": 4,
    "smtp_send_uncertain": 4,
    "caldav_unreachable": 4,
    "timeout": 4,
    "imap_folder_not_found": 5,
    "calendar_not_found": 5,
    "event_not_found": 5,
    "event_exists": 5,
    "event_conflict": 5,
}


# START_BLOCK_INPUT_HELPERS
def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
    sys.stdout.flush()


def _payload(args: argparse.Namespace) -> dict[str, Any]:
    if not getattr(args, "stdin_json", False):
        return {}
    raw = sys.stdin.read()
    if not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError("invalid_input", f"некорректный JSON во входе: {exc}") from exc
    if not isinstance(value, dict):
        raise BridgeError("invalid_input", "на входе ожидается JSON-объект")
    return value


def _camel(name: str) -> str:
    return re.sub(r"_([a-z])", lambda match: match.group(1).upper(), name)


def _opt(
    args: argparse.Namespace,
    payload: dict[str, Any],
    attribute: str,
    payload_key: str | None = None,
    default: Any = None,
) -> Any:
    value = getattr(args, attribute, None)
    if value is not None:
        return value
    key = payload_key or attribute
    if key in payload:
        return payload[key]
    camel = _camel(key)
    if camel in payload:
        return payload[camel]
    return default


def _required(value: Any, name: str) -> Any:
    if value is None or (isinstance(value, str) and not value.strip()):
        raise BridgeError("invalid_input", f"обязательное поле: {name}")
    return value


# END_BLOCK_INPUT_HELPERS


# START_METHOD_cmd_mail_list
def cmd_mail_list(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    result = list_mail(
        cfg,
        limit=int(_opt(args, payload, "limit", default=10)),
        folder=str(_opt(args, payload, "folder", default="inbox") or "inbox"),
        unread=bool(_opt(args, payload, "unread", default=False)),
        preview_chars=int(_opt(args, payload, "preview_chars", default=240)),
        body_chars=int(_opt(args, payload, "body_chars", default=4000)),
        max_bytes=int(_opt(args, payload, "max_bytes", default=2_000_000)),
        timeout=_opt(args, payload, "timeout"),
        attachments=_opt(args, payload, "attachments"),
    )
    result["email"] = mask_email(cfg.email)
    return result


# END_METHOD_cmd_mail_list


# START_METHOD_cmd_mail_send
def cmd_mail_send(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    result = send_mail(
        cfg,
        to=_required(_opt(args, payload, "to"), "to"),
        subject=str(_opt(args, payload, "subject", default="") or ""),
        body=str(_opt(args, payload, "body", default="") or ""),
        cc=_opt(args, payload, "cc"),
        bcc=_opt(args, payload, "bcc"),
        html=bool(_opt(args, payload, "html", default=False)),
        in_reply_to=_opt(args, payload, "in_reply_to"),
        reply_to=_opt(args, payload, "reply_to"),
        timeout=_opt(args, payload, "timeout"),
    )
    result["from"] = mask_email(cfg.email)
    return result


# END_METHOD_cmd_mail_send


# START_METHOD_cmd_cal_list
def cmd_cal_list(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    client = CalDavClient(cfg, _opt(args, payload, "timeout"))
    return client.list_events(
        start=str(_required(_opt(args, payload, "date_from", "from"), "from")),
        end=str(_required(_opt(args, payload, "date_to", "to"), "to")),
        calendar=_opt(args, payload, "calendar"),
        limit=int(_opt(args, payload, "limit", default=100)),
    )


# END_METHOD_cmd_cal_list


# START_METHOD_cmd_cal_create
def cmd_cal_create(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    client = CalDavClient(cfg, _opt(args, payload, "timeout"))
    return client.create_event(
        summary=str(_required(_opt(args, payload, "summary"), "summary")),
        start=str(_required(_opt(args, payload, "start"), "start")),
        end=str(_required(_opt(args, payload, "end"), "end")),
        description=str(_opt(args, payload, "description", default="") or ""),
        location=str(_opt(args, payload, "location", default="") or ""),
        all_day=bool(_opt(args, payload, "all_day", default=False)),
        timezone_name=_opt(args, payload, "timezone"),
        calendar=_opt(args, payload, "calendar"),
        uid=_opt(args, payload, "uid"),
        sequence=int(_opt(args, payload, "sequence", default=0)),
    )


# END_METHOD_cmd_cal_create


# START_METHOD_cmd_cal_update
def cmd_cal_update(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    uid = _opt(args, payload, "uid")
    href = _opt(args, payload, "href")
    if not uid and not href:
        raise BridgeError("invalid_input", "для cal-update нужен uid или href")
    client = CalDavClient(cfg, _opt(args, payload, "timeout"))
    return client.update_event(
        summary=str(_required(_opt(args, payload, "summary"), "summary")),
        start=str(_required(_opt(args, payload, "start"), "start")),
        end=str(_required(_opt(args, payload, "end"), "end")),
        description=str(_opt(args, payload, "description", default="") or ""),
        location=str(_opt(args, payload, "location", default="") or ""),
        all_day=bool(_opt(args, payload, "all_day", default=False)),
        timezone_name=_opt(args, payload, "timezone"),
        calendar=_opt(args, payload, "calendar"),
        uid=uid,
        href=href,
        sequence=_opt(args, payload, "sequence"),
    )


# END_METHOD_cmd_cal_update


# START_METHOD_cmd_cal_delete
def cmd_cal_delete(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    uid = _opt(args, payload, "uid")
    href = _opt(args, payload, "href")
    if not uid and not href:
        raise BridgeError("invalid_input", "для cal-delete нужен uid или href")
    client = CalDavClient(cfg, _opt(args, payload, "timeout"))
    return client.delete_event(uid=uid, href=href, calendar=_opt(args, payload, "calendar"))


# END_METHOD_cmd_cal_delete


# START_METHOD_cmd_check
def cmd_check(args: argparse.Namespace) -> dict[str, Any]:
    cfg = load_config()
    payload = _payload(args)
    timeout = _opt(args, payload, "timeout")
    report: dict[str, Any] = {"email": mask_email(cfg.email), "ok": True}
    checks: list[tuple[str, Callable[[], dict[str, Any]]]] = [
        ("imap", lambda: check_imap(cfg, timeout)),
        ("smtp", lambda: check_smtp(cfg, timeout)),
        ("caldav", lambda: check_caldav(cfg, timeout)),
    ]
    for name, runner in checks:
        try:
            detail = runner()
            report[name] = {"ok": True, **detail}
        except BridgeError as exc:
            report[name] = {"ok": False, **exc.to_dict()}
            report["ok"] = False
        except Exception as exc:  # проверка не должна падать целиком из-за одного контура
            report[name] = {
                "ok": False,
                "code": "internal_error",
                "message": redact_secret(f"{type(exc).__name__}: {exc}"),
            }
            report["ok"] = False
    report["timeoutSeconds"] = timeout or timeout_from_env()
    return report


# END_METHOD_cmd_check


# START_METHOD_cmd_selftest
def cmd_selftest(args: argparse.Namespace) -> dict[str, Any]:
    import yb_selftest

    cases = yb_selftest.run()
    failed = [case for case in cases if not case.get("ok")]
    return {"ok": not failed, "cases": cases, "failed": len(failed), "total": len(cases)}


# END_METHOD_cmd_selftest


COMMANDS: dict[str, Callable[[argparse.Namespace], dict[str, Any]]] = {
    "mail-list": cmd_mail_list,
    "mail-send": cmd_mail_send,
    "cal-list": cmd_cal_list,
    "cal-create": cmd_cal_create,
    "cal-update": cmd_cal_update,
    "cal-delete": cmd_cal_delete,
    "check": cmd_check,
    "selftest": cmd_selftest,
}


# START_METHOD_build_parser
# START_CONTRACT: build_parser
#   PURPOSE: Описывает CLI; любое значение можно передать флагом или через --stdin-json.
#   INPUTS: нет
#   OUTPUTS: { argparse.ArgumentParser }
#   SIDE_EFFECTS: нет
# END_CONTRACT: build_parser
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yandex_bridge",
        description="Мост Яндекс.Почты (IMAP/SMTP) и Яндекс.Календаря (CalDAV)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def command(name: str, help_text: str) -> argparse.ArgumentParser:
        item = sub.add_parser(name, help=help_text)
        item.add_argument("--stdin-json", action="store_true", help="читать параметры из JSON в stdin")
        return item

    mail_list = command("mail-list", "последние письма")
    mail_list.add_argument("--limit", type=int)
    mail_list.add_argument("--folder")
    mail_list.add_argument("--unread", action="store_true", default=None)
    mail_list.add_argument("--preview-chars", dest="preview_chars", type=int)
    mail_list.add_argument("--body-chars", dest="body_chars", type=int)
    mail_list.add_argument("--max-bytes", dest="max_bytes", type=int)
    mail_list.add_argument("--timeout", type=float)

    mail_send = command("mail-send", "отправить письмо")
    mail_send.add_argument("--to")
    mail_send.add_argument("--cc")
    mail_send.add_argument("--bcc")
    mail_send.add_argument("--subject")
    mail_send.add_argument("--body")
    mail_send.add_argument("--html", action="store_true", default=None)
    mail_send.add_argument("--reply-to", dest="reply_to")
    mail_send.add_argument("--in-reply-to", dest="in_reply_to")
    mail_send.add_argument("--timeout", type=float)

    cal_list = command("cal-list", "события за диапазон")
    cal_list.add_argument("--from", dest="date_from")
    cal_list.add_argument("--to", dest="date_to")
    cal_list.add_argument("--calendar")
    cal_list.add_argument("--limit", type=int)
    cal_list.add_argument("--timeout", type=float)

    for name, help_text in (
        ("cal-create", "создать событие"),
        ("cal-update", "обновить событие"),
    ):
        item = command(name, help_text)
        item.add_argument("--summary")
        item.add_argument("--start")
        item.add_argument("--end")
        item.add_argument("--description")
        item.add_argument("--location")
        item.add_argument("--all-day", dest="all_day", action="store_true", default=None)
        item.add_argument("--timezone")
        item.add_argument("--calendar")
        item.add_argument("--uid")
        if name == "cal-update":
            item.add_argument("--href")
            item.add_argument("--sequence", type=int)
        item.add_argument("--timeout", type=float)

    cal_delete = command("cal-delete", "удалить событие")
    cal_delete.add_argument("--uid")
    cal_delete.add_argument("--href")
    cal_delete.add_argument("--calendar")
    cal_delete.add_argument("--timeout", type=float)

    check = command("check", "проверить IMAP, SMTP и CalDAV")
    check.add_argument("--timeout", type=float)

    command("selftest", "офлайн-проверки парсеров")
    return parser


# END_METHOD_build_parser


# START_METHOD_main
# START_CONTRACT: main
#   PURPOSE: Запускает команду, печатает JSON-конверт и возвращает код выхода.
#   INPUTS: { argv: list|None - аргументы (по умолчанию sys.argv[1:]) }
#   OUTPUTS: { int - код выхода: 0 успех, 2 ввод, 3 авторизация, 4 сеть, 5 объект }
#   SIDE_EFFECTS: stdout JSON, сетевые операции команды
# END_CONTRACT: main
def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code or 0)
    try:
        data = COMMANDS[args.command](args)
        emit({"ok": True, "data": data})
        return 0
    except BridgeError as exc:
        emit({"ok": False, "error": exc.to_dict()})
        return EXIT_CODES.get(exc.code, 1)
    except Exception as exc:
        if os.environ.get("YANDEX_DEBUG") == "1":
            traceback.print_exc(file=sys.stderr)
        emit(
            {
                "ok": False,
                "error": {
                    "code": "internal_error",
                    "message": redact_secret(f"{type(exc).__name__}: {exc}"),
                },
            }
        )
        return 1


# END_METHOD_main


if __name__ == "__main__":
    sys.exit(main())
