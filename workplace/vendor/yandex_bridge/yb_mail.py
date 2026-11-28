# FILE: workplace/vendor/yandex_bridge/yb_mail.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Чтение и отправка почты Яндекса по штатным протоколам IMAP и SMTP.
#   SCOPE: IMAP4_SSL 993 (папки, UID SEARCH/FETCH, MIME-разбор), SMTP 465/587 с UTF-8.
#   DEPENDS: stdlib (imaplib, smtplib, email, ssl), yb_config.py
#   LINKS: docs/yandex.md, src/connectors/yandex.ts, cli.py
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   list_mail - последние N писем из папки (uid, from, subject, date, preview/body)
#   send_mail - отправка письма через smtp.yandex.ru (465 SSL, fallback 587 STARTTLS)
#   check_imap - проверка входа и доступа к INBOX без чтения писем
#   check_smtp - проверка TLS и аутентификации SMTP без отправки
#   decode_mime_header - декодирование RFC 2047
#   strip_html - HTML в текст
#   extract_body - text/plain -> text/html -> ""
#   parse_fetch_response - разбор ответа UID FETCH
#   parse_list_rows - разбор ответа LIST
#   imap_utf7_decode - modified UTF-7 в Unicode
#   normalize_recipients - проверка и нормализация адресов
#   build_message - сборка EmailMessage в UTF-8 без Bcc-заголовка
# END_MODULE_MAP
"""IMAP/SMTP-часть моста Яндекс.Почты."""

from __future__ import annotations

import base64
import email
import imaplib
import os
import re
import smtplib
import socket
import ssl
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from email import policy
from email.header import decode_header
from email.message import EmailMessage
from email.utils import (
    formataddr,
    formatdate,
    getaddresses,
    make_msgid,
    parseaddr,
    parsedate_to_datetime,
)
from html.parser import HTMLParser
from typing import Any, Iterable

from yb_config import BridgeError, Config, timeout_from_env

_POLICY = policy.default.clone(raise_on_defect=False)
_MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
_INTERNALDATE_RE = re.compile(
    r'INTERNALDATE "\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})"'
)
_LIST_RE = re.compile(r'^\((?P<flags>[^)]*)\)\s+(?P<delim>NIL|"(?:[^"\\]|\\.)*")\s+(?P<name>.+)$')
_CHARSET_FALLBACKS = ("utf-8", "cp1251", "koi8-r", "latin-1")


# START_BLOCK_MIME_HELPERS
def _decode_bytes(data: bytes, charset: str | None) -> str:
    candidates: list[str] = []
    if charset:
        candidates.append(charset)
    candidates.extend(_CHARSET_FALLBACKS)
    for name in candidates:
        try:
            return data.decode(name, errors="replace")
        except LookupError:
            continue
    return data.decode("utf-8", errors="replace")


# START_METHOD_decode_mime_header
# START_CONTRACT: decode_mime_header
#   PURPOSE: Декодирует RFC 2047 (=?UTF-8?B?...?=) с устойчивостью к неизвестным кодировкам.
#   INPUTS: { value: str|None - значение заголовка }
#   OUTPUTS: { str - читаемый текст }
#   SIDE_EFFECTS: нет
# END_CONTRACT: decode_mime_header
def decode_mime_header(value: Any) -> str:
    if value is None:
        return ""
    raw = str(value)
    if "=?" not in raw:
        return raw
    try:
        chunks = decode_header(raw)
    except Exception:
        return raw
    out: list[str] = []
    for chunk, charset in chunks:
        if isinstance(chunk, bytes):
            out.append(_decode_bytes(chunk, charset))
        else:
            out.append(chunk)
    return "".join(out)


# END_METHOD_decode_mime_header


# START_CLASS_HtmlToText
class HtmlToText(HTMLParser):
    """Минимальный HTML -> текст: блоки дают перевод строки, script/style выкидываются."""

    _BLOCK = {
        "p", "div", "br", "li", "tr", "td", "th", "table", "ul", "ol",
        "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "hr",
    }
    _SKIP = {"script", "style", "head", "title"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._parts: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._SKIP:
            self._skip_depth += 1
        elif tag in self._BLOCK:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP:
            self._skip_depth = max(0, self._skip_depth - 1)
        elif tag in self._BLOCK:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skip_depth:
            self._parts.append(data)

    def text(self) -> str:
        return "".join(self._parts)


# END_CLASS_HtmlToText


# START_METHOD_normalize_text
# START_CONTRACT: normalize_text
#   PURPOSE: Приводит текст письма к предсказуемому виду (пробелы, переводы строк).
#   INPUTS: { text: str - исходный текст }
#   OUTPUTS: { str - нормализованный текст }
#   SIDE_EFFECTS: нет
# END_CONTRACT: normalize_text
def normalize_text(text: str) -> str:
    value = (text or "").replace("\xa0", " ").replace("\r\n", "\n").replace("\r", "\n")
    lines = [line.rstrip() for line in value.split("\n")]
    value = "\n".join(lines)
    value = re.sub(r"\n{3,}", "\n\n", value)
    return value.strip()


# END_METHOD_normalize_text


# START_METHOD_strip_html
# START_CONTRACT: strip_html
#   PURPOSE: Превращает HTML-письмо в текст, не таская теги и скрипты.
#   INPUTS: { text: str - html }
#   OUTPUTS: { str - текст }
#   SIDE_EFFECTS: нет
# END_CONTRACT: strip_html
def strip_html(text: str) -> str:
    parser = HtmlToText()
    try:
        parser.feed(text or "")
        parser.close()
    except Exception:
        return normalize_text(re.sub(r"<[^>]+>", " ", text or ""))
    return normalize_text(parser.text())


# END_METHOD_strip_html


def _part_text(part: email.message.Message) -> str:
    payload = part.get_payload(decode=True)
    if payload is None:
        raw = part.get_payload()
        return raw if isinstance(raw, str) else ""
    return _decode_bytes(payload, part.get_content_charset())


# START_METHOD_extract_body
# START_CONTRACT: extract_body
#   PURPOSE: Достаёт текст письма: text/plain, иначе text/html, вложения игнорируются.
#   INPUTS: { msg: Message - письмо; limit: int - максимум символов }
#   OUTPUTS: { tuple[str, bool] - текст и признак обрезки }
#   SIDE_EFFECTS: нет
# END_CONTRACT: extract_body
def extract_body(msg: email.message.Message, limit: int = 4000) -> tuple[str, bool]:
    plain: list[str] = []
    rich: list[str] = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        if (part.get_content_disposition() or "") == "attachment":
            continue
        content_type = part.get_content_type()
        if content_type == "text/plain":
            plain.append(_part_text(part))
        elif content_type == "text/html":
            rich.append(strip_html(_part_text(part)))
    chunks = [chunk for chunk in plain if chunk.strip()] or [chunk for chunk in rich if chunk.strip()]
    text = normalize_text("\n\n".join(chunks))
    return text[:limit], len(text) > limit


# END_METHOD_extract_body
# END_BLOCK_MIME_HELPERS


# START_BLOCK_IMAP_PARSING
# START_METHOD_parse_fetch_response
# START_CONTRACT: parse_fetch_response
#   PURPOSE: Разбирает ответ UID FETCH: литерал, флаги и RFC822.SIZE.
#   INPUTS: { data: list - ответ imaplib (байты и кортежи) }
#   OUTPUTS: { dict - raw/flags/size }
#   SIDE_EFFECTS: нет
# END_CONTRACT: parse_fetch_response
def parse_fetch_response(data: Iterable[Any] | None) -> dict[str, Any]:
    raw = b""
    flags: list[str] = []
    size: int | None = None
    meta_text = ""
    for item in data or []:
        part_meta: bytes | None = None
        literal: bytes | None = None
        if isinstance(item, tuple):
            if item:
                first = item[0]
                part_meta = first if isinstance(first, bytes) else str(first).encode("utf-8", "replace")
            if len(item) > 1 and isinstance(item[1], bytes):
                literal = item[1]
        elif isinstance(item, bytes):
            part_meta = item
        if part_meta:
            meta_text += part_meta.decode("utf-8", "replace") + "\n"
            found = re.search(rb"FLAGS \(([^)]*)\)", part_meta)
            if found:
                flags = [token.decode("ascii", "replace") for token in found.group(1).split() if token]
            found = re.search(rb"RFC822\.SIZE (\d+)", part_meta)
            if found:
                size = int(found.group(1))
            if size is None:
                literal_size = re.search(rb"\{(\d+)\}\s*$", part_meta.strip())
                if literal_size:
                    size = int(literal_size.group(1))
        if literal:
            raw = literal
    return {"raw": raw, "flags": flags, "size": size, "meta": meta_text}


# END_METHOD_parse_fetch_response


# START_METHOD_imap_utf7_decode
# START_CONTRACT: imap_utf7_decode
#   PURPOSE: Декодирует имена папок IMAP из modified UTF-7 (RFC 3501).
#   INPUTS: { name: str - имя как его отдал сервер }
#   OUTPUTS: { str - Unicode-имя }
#   SIDE_EFFECTS: нет
# END_CONTRACT: imap_utf7_decode
def imap_utf7_decode(name: str) -> str:
    out: list[str] = []
    index = 0
    while index < len(name):
        char = name[index]
        if char != "&":
            out.append(char)
            index += 1
            continue
        end = name.find("-", index + 1)
        if end == -1:
            out.append(name[index:])
            break
        token = name[index + 1:end]
        if token == "":
            out.append("&")
        else:
            try:
                encoded = token.replace(",", "/")
                encoded += "=" * (-len(encoded) % 4)
                out.append(base64.b64decode(encoded).decode("utf-16-be", errors="replace"))
            except Exception:
                out.append(name[index:end + 1])
        index = end + 1
    return "".join(out)


# END_METHOD_imap_utf7_decode


# START_METHOD_parse_list_rows
# START_CONTRACT: parse_list_rows
#   PURPOSE: Разбирает строки LIST в флаги/разделитель/имя папки.
#   INPUTS: { rows: list - ответ imaplib LIST }
#   OUTPUTS: { list[dict] - flags/name/display }
#   SIDE_EFFECTS: нет
# END_CONTRACT: parse_list_rows
def parse_list_rows(rows: Iterable[Any] | None) -> list[dict[str, Any]]:
    parsed: list[dict[str, Any]] = []
    for row in rows or []:
        if row is None:
            continue
        line = row.decode("utf-8", "replace") if isinstance(row, bytes) else str(row)
        match = _LIST_RE.match(line.strip())
        if not match:
            continue
        name = match.group("name").strip()
        if name.startswith('"') and name.endswith('"'):
            name = name[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        parsed.append(
            {
                "flags": [flag for flag in match.group("flags").split() if flag],
                "name": name,
                "display": imap_utf7_decode(name),
            }
        )
    return parsed


# END_METHOD_parse_list_rows


# START_METHOD_find_sent_mailbox
# START_CONTRACT: find_sent_mailbox
#   PURPOSE: Находит папку «Отправленные» по флагу \Sent или известным именам.
#   INPUTS: { rows: list[dict] - результат parse_list_rows }
#   OUTPUTS: { str|None - серверное имя папки }
#   SIDE_EFFECTS: нет
# END_CONTRACT: find_sent_mailbox
def find_sent_mailbox(rows: list[dict[str, Any]]) -> str | None:
    for row in rows:
        if "\\Sent" in row["flags"]:
            return row["name"]
    candidates = {"sent", "отправленные", "&bb4eqgq,beaemaqybdsenqq9bd0eswq1-"}
    for row in rows:
        if row["name"].lower() in candidates or row["display"].lower() in candidates:
            return row["name"]
    return None


# END_METHOD_find_sent_mailbox


# START_METHOD_parse_internaldate
# START_CONTRACT: parse_internaldate
#   PURPOSE: Разбирает IMAP INTERNALDATE в aware datetime (время прихода письма).
#   INPUTS: { meta: bytes|str - метаданные FETCH }
#   OUTPUTS: { datetime|None - дата с таймзоной }
#   SIDE_EFFECTS: нет
# END_CONTRACT: parse_internaldate
def parse_internaldate(meta: bytes | str) -> datetime | None:
    text = meta.decode("utf-8", "replace") if isinstance(meta, bytes) else str(meta)
    match = _INTERNALDATE_RE.search(text)
    if not match:
        return None
    day, month_name, year, hour, minute, second, sign, tz_hour, tz_minute = match.groups()
    month = _MONTHS.get(month_name.lower())
    if not month:
        return None
    offset = timedelta(hours=int(tz_hour), minutes=int(tz_minute))
    if sign == "-":
        offset = -offset
    try:
        return datetime(
            int(year), month, int(day), int(hour), int(minute), int(second),
            tzinfo=timezone(offset),
        )
    except ValueError:
        return None


# END_METHOD_parse_internaldate


def _fetch(conn: imaplib.IMAP4_SSL, uid: int, query: str) -> dict[str, Any]:
    try:
        status, data = conn.uid("fetch", str(uid), query)
    except (imaplib.IMAP4.error, OSError, ssl.SSLError, socket.timeout) as exc:
        raise BridgeError("imap_fetch_failed", f"UID FETCH {uid}: {exc}") from exc
    if status != "OK":
        raise BridgeError("imap_fetch_failed", f"UID FETCH {uid} вернул {status}")
    return parse_fetch_response(data)


def _header_datetime(msg: email.message.Message) -> str | None:
    header = msg.get("Date")
    parsed = getattr(header, "datetime", None)
    if parsed is None and header is not None:
        try:
            parsed = parsedate_to_datetime(str(header))
        except (TypeError, ValueError, IndexError):
            parsed = None
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.isoformat()


def _address_list(msg: email.message.Message, header_name: str) -> list[str]:
    header = msg.get(header_name)
    if header is None:
        return []
    addresses = getattr(header, "addresses", None)
    if addresses is not None:
        return [address.addr_spec for address in addresses if getattr(address, "addr_spec", "")]
    return [addr for _, addr in getaddresses([str(header)]) if addr]


def _sender(msg: email.message.Message) -> tuple[str, str, str]:
    header = msg.get("From")
    addresses = getattr(header, "addresses", None) or []
    if addresses:
        first = addresses[0]
        name = (getattr(first, "display_name", "") or "").strip()
        address = getattr(first, "addr_spec", "") or ""
    elif header is not None:
        name, address = parseaddr(str(header))
        name = name.strip()
    else:
        return "", "", ""
    if not address:
        return "", "", ""
    return (f"{name} <{address}>" if name else address), name, address


def _open_imap(cfg: Config, timeout: float) -> imaplib.IMAP4_SSL:
    """Yandex IMAP иногда рвёт соединение на CAPABILITY — три попытки с паузой лечат это."""
    last_error: BaseException | None = None
    for attempt in range(1, 4):
        try:
            return imaplib.IMAP4_SSL(
                cfg.imap_host,
                cfg.imap_port,
                timeout=timeout,
                ssl_context=ssl.create_default_context(),
            )
        except (imaplib.IMAP4.error, OSError, ssl.SSLError, socket.timeout) as exc:
            last_error = exc
            if attempt < 3:
                time.sleep(0.7 * attempt)
    raise BridgeError(
        "imap_unreachable",
        f"не удалось подключиться к {cfg.imap_host}:{cfg.imap_port}: {last_error}",
        "проверьте сеть/прокси и что порт 993 не заблокирован",
    )


def _quote_mailbox(name: str) -> str:
    """IMAP требует кавычки для имён папок с пробелами и спецсимволами."""
    if name.upper() == "INBOX":
        return name
    if name.startswith('"') and name.endswith('"'):
        return name
    if any(character in name for character in ' "(){%*\\'):
        escaped = name.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return name


def _resolve_mailbox(conn: imaplib.IMAP4_SSL, folder: str) -> str:
    if not folder or folder.strip().lower() in {"inbox", "входящие"}:
        return "INBOX"
    try:
        status, rows = conn.list()
    except (imaplib.IMAP4.error, OSError) as exc:
        raise BridgeError("imap_list_failed", f"LIST: {exc}") from exc
    parsed = parse_list_rows(rows if status == "OK" else [])
    if folder.strip().lower() in {"sent", "отправленные"}:
        found = find_sent_mailbox(parsed)
        if found:
            return found
        available = ", ".join(row["display"] or row["name"] for row in parsed) or "—"
        raise BridgeError(
            "imap_folder_not_found",
            "папка «Отправленные» не найдена",
            f"сервер вернул папки: {available}",
        )
    for row in parsed:
        if folder.lower() in {row["name"].lower(), row["display"].lower()}:
            return row["name"]
    return folder


def _message_row(
    msg: email.message.Message,
    uid: int,
    info: dict[str, Any],
    internaldate: datetime | None,
    folder_display: str,
    preview_chars: int,
    body_chars: int,
    body_omitted: bool,
) -> dict[str, Any]:
    body, truncated = extract_body(msg, body_chars)
    if body_omitted:
        body, truncated = "", False
    preview_source = body
    sender, sender_name, sender_email = _sender(msg)
    date = _header_datetime(msg)
    if date is None and internaldate is not None:
        date = internaldate.isoformat()
    message_id = msg.get("Message-ID")
    return {
        "uid": uid,
        "messageId": str(message_id).strip() if message_id else None,
        "from": sender,
        "fromName": sender_name,
        "fromEmail": sender_email,
        "to": _address_list(msg, "To"),
        "cc": _address_list(msg, "Cc"),
        "subject": normalize_text(str(msg.get("Subject") or "")),
        "date": date,
        "preview": re.sub(r"\s+", " ", preview_source).strip()[:preview_chars],
        "body": body,
        "bodyOmitted": body_omitted,
        "bodyTruncated": truncated,
        "size": int(info.get("size") or 0),
        "flags": list(info.get("flags") or []),
        "folder": folder_display,
    }


# END_BLOCK_IMAP_PARSING


# START_METHOD_list_mail
# START_CONTRACT: list_mail
#   PURPOSE: Читает последние N писем папки через IMAP без пометки «прочитано».
#   INPUTS: { cfg: Config; limit: int; folder: str; unread: bool; preview_chars: int;
#             body_chars: int; max_bytes: int; timeout: float }
#   OUTPUTS: { dict - email/folder/messages/warnings }
#   SIDE_EFFECTS: сетевой доступ к imap.yandex.ru; письма не изменяются (readonly + BODY.PEEK)
#   LINKS: check_imap, cli.py, src/connectors/yandex.ts (listMail)
# END_CONTRACT: list_mail
def list_mail(
    cfg: Config,
    limit: int = 10,
    folder: str = "inbox",
    unread: bool = False,
    preview_chars: int = 240,
    body_chars: int = 4000,
    max_bytes: int = 2_000_000,
    timeout: float | None = None,
) -> dict[str, Any]:
    timeout = timeout if timeout is not None else timeout_from_env()
    if limit < 0:
        raise BridgeError("invalid_input", "limit не может быть отрицательным")
    if preview_chars < 0 or body_chars < 0 or max_bytes < 0:
        raise BridgeError("invalid_input", "previewChars/bodyChars/maxBytes не могут быть отрицательными")

    try:
        conn = _open_imap(cfg, timeout)
    except BridgeError:
        raise

    warnings: list[str] = []
    try:
        try:
            conn.login(cfg.email, cfg.password)
        except imaplib.IMAP4.error as exc:
            raise BridgeError(
                "imap_auth_failed",
                "IMAP отклонил логин или пароль",
                "нужен пароль приложения и включённый IMAP в настройках Яндекс.Почты; см. docs/yandex.md",
            ) from exc

        mailbox = _resolve_mailbox(conn, folder)
        status, _ = conn.select(_quote_mailbox(mailbox), readonly=True)
        if status != "OK":
            raise BridgeError("imap_folder_not_found", f"папка {folder!r} недоступна")
        folder_display = mailbox if mailbox == "INBOX" else next(
            (row["display"] for row in parse_list_rows(_safe_list(conn)) if row["name"] == mailbox),
            imap_utf7_decode(mailbox),
        )

        try:
            status, data = conn.uid("search", None, "UNSEEN" if unread else "ALL")
        except (imaplib.IMAP4.error, OSError, ssl.SSLError, socket.timeout) as exc:
            raise BridgeError("imap_search_failed", f"UID SEARCH: {exc}") from exc
        if status != "OK":
            raise BridgeError("imap_search_failed", f"UID SEARCH вернул {status}")
        raw_uids = data[0].split() if data and data[0] else []
        uids = [int(token) for token in raw_uids if token.isdigit()]
        uids = uids[-limit:] if limit else []
        if not uids:
            return {"email": cfg.email, "folder": folder_display, "messages": [], "warnings": warnings}

        messages: list[dict[str, Any]] = []
        for uid in reversed(uids):
            try:
                header_info = _fetch(
                    conn, uid, "(FLAGS RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER])"
                )
                internaldate = parse_internaldate(header_info.get("meta") or "")
                size = header_info.get("size") or 0
                body_omitted = bool(max_bytes) and bool(size) and size > max_bytes
                raw = header_info.get("raw") or b""
                if not body_omitted:
                    full_info = _fetch(conn, uid, "(BODY.PEEK[])")
                    if full_info.get("raw"):
                        raw = full_info["raw"]
                        header_info["flags"] = full_info.get("flags") or header_info.get("flags")
                        header_info["size"] = full_info.get("size") or header_info.get("size")
                        body_omitted = False
                    elif not raw:
                        body_omitted = True
                if not raw:
                    raise BridgeError("imap_fetch_failed", f"пустой ответ для UID {uid}")
                msg = email.message_from_bytes(raw, policy=_POLICY)
                messages.append(
                    _message_row(
                        msg, uid, header_info, internaldate, folder_display,
                        preview_chars, body_chars, body_omitted,
                    )
                )
            except BridgeError as exc:
                warnings.append(f"UID {uid}: {exc.message}")
        return {"email": cfg.email, "folder": folder_display, "messages": messages, "warnings": warnings}
    finally:
        _safe_logout(conn)


# END_METHOD_list_mail


# START_METHOD_check_imap
# START_CONTRACT: check_imap
#   PURPOSE: Проверяет подключение и аутентификацию IMAP, не читая тела писем.
#   INPUTS: { cfg: Config; timeout: float|None }
#   OUTPUTS: { dict - host/port/folder/messages/detail }
#   SIDE_EFFECTS: сетевой доступ, readonly SELECT
# END_CONTRACT: check_imap
def check_imap(cfg: Config, timeout: float | None = None) -> dict[str, Any]:
    timeout = timeout if timeout is not None else timeout_from_env()
    conn = _open_imap(cfg, timeout)
    try:
        try:
            conn.login(cfg.email, cfg.password)
        except imaplib.IMAP4.error as exc:
            raise BridgeError(
                "imap_auth_failed",
                "IMAP отклонил логин или пароль",
                "нужен пароль приложения и включённый IMAP; см. docs/yandex.md",
            ) from exc
        status, data = conn.select("INBOX", readonly=True)
        if status != "OK":
            raise BridgeError("imap_folder_not_found", "INBOX недоступен после входа")
        count = int(data[0]) if data and data[0] else 0
        return {
            "host": cfg.imap_host,
            "port": cfg.imap_port,
            "folder": "INBOX",
            "messages": count,
            "detail": f"вход выполнен, писем в INBOX: {count}",
        }
    finally:
        _safe_logout(conn)


# END_METHOD_check_imap


# START_METHOD_normalize_recipients
# START_CONTRACT: normalize_recipients
#   PURPOSE: Проверяет адреса получателей, ловит перевод строки (header injection).
#   INPUTS: { value: str|list|None; field: str - имя поля для ошибки }
#   OUTPUTS: { list[str] - чистые адреса без дублей }
#   SIDE_EFFECTS: нет
# END_CONTRACT: normalize_recipients
def normalize_recipients(value: Any, field: str = "to") -> list[str]:
    if value is None:
        return []
    items = value if isinstance(value, (list, tuple, set)) else re.split(r"[,;]", str(value))
    out: list[str] = []
    seen: set[str] = set()
    for raw in items:
        text = str(raw).strip()
        if not text:
            continue
        if "\r" in text or "\n" in text:
            raise BridgeError("invalid_recipient", f"{field}: перевод строки в адресе недопустим")
        name, address = parseaddr(text)
        if not address or "@" not in address or any(character.isspace() for character in address):
            raise BridgeError("invalid_recipient", f"{field}: не разобрать адрес {text!r}")
        key = address.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(address)
    if not out and value not in (None, "", []):
        raise BridgeError("invalid_recipient", f"{field}: нет ни одного получателя")
    return out


# END_METHOD_normalize_recipients


# START_METHOD_build_message
# START_CONTRACT: build_message
#   PURPOSE: Собирает письмо в UTF-8: To/Cc/Bcc, Subject, тело text/plain или text/html.
#   INPUTS: { cfg; to; subject; body; cc; bcc; html; in_reply_to; reply_to }
#   OUTPUTS: { tuple[EmailMessage, list[str]] - письмо без Bcc-заголовка и полный список получателей }
#   SIDE_EFFECTS: нет
#   LINKS: send_mail, yb_selftest.py
# END_CONTRACT: build_message
def build_message(
    cfg: Config,
    to: Any,
    subject: str,
    body: str,
    cc: Any = None,
    bcc: Any = None,
    html: bool = False,
    in_reply_to: str | None = None,
    reply_to: str | None = None,
    attachments: list[dict[str, Any]] | None = None,
) -> tuple[EmailMessage, list[str]]:
    subject_text = "" if subject is None else str(subject)
    if "\r" in subject_text or "\n" in subject_text:
        raise BridgeError("invalid_input", "тема письма не должна содержать перевод строки")
    to_addresses = normalize_recipients(to, "to")
    cc_addresses = normalize_recipients(cc, "cc")
    bcc_addresses = normalize_recipients(bcc, "bcc")
    recipients = to_addresses + cc_addresses + bcc_addresses
    if not recipients:
        raise BridgeError("invalid_recipient", "нет получателей: укажите to")

    msg = EmailMessage(policy=policy.default)
    msg["From"] = cfg.email
    msg["To"] = ", ".join(to_addresses)
    if cc_addresses:
        msg["Cc"] = ", ".join(cc_addresses)
    if bcc_addresses:
        msg["Bcc"] = ", ".join(bcc_addresses)
    msg["Subject"] = subject_text
    msg["Date"] = formatdate(localtime=True)
    msg["Message-ID"] = make_msgid(domain=cfg.email.split("@")[-1] or None)
    if reply_to:
        reply_addresses = normalize_recipients(reply_to, "replyTo")
        if reply_addresses:
            msg["Reply-To"] = ", ".join(reply_addresses)
    if in_reply_to:
        reference = str(in_reply_to).strip()
        if "\r" in reference or "\n" in reference:
            raise BridgeError("invalid_input", "inReplyTo не должен содержать перевод строки")
        if not reference.startswith("<"):
            reference = f"<{reference}>"
        msg["In-Reply-To"] = reference
        msg["References"] = reference
    msg.set_content(body or "", subtype="html" if html else "plain", charset="utf-8")
    for att in attachments or []:
        raw = str(att.get("contentBase64") or "")
        if not raw:
            continue
        content = base64.b64decode(raw)
        content_type = str(att.get("contentType") or "application/pdf")
        maintype, _, subtype = content_type.partition("/")
        msg.add_attachment(content, maintype=maintype or "application", subtype=subtype or "octet-stream", filename=str(att.get("filename") or "attachment.pdf"))
    # Bcc уходит в конверт, но не в заголовки: получатели не должны видеть скрытых адресов.
    del msg["Bcc"]
    return msg, recipients


# END_METHOD_build_message


# START_METHOD_send_mail
# START_CONTRACT: send_mail
#   PURPOSE: Отправляет письмо: 465 SSL, при сетевой ошибке — fallback 587 STARTTLS.
#   INPUTS: { cfg; to; subject; body; cc; bcc; html; in_reply_to; reply_to; timeout }
#   OUTPUTS: { dict - ok/messageId/accepted/rejected/transport/attempts }
#   SIDE_EFFECTS: отправка письма через smtp.yandex.ru
#   LINKS: build_message, check_smtp, src/connectors/yandex.ts (sendMail)
# END_CONTRACT: send_mail
def send_mail(
    cfg: Config,
    to: Any,
    subject: str,
    body: str,
    cc: Any = None,
    bcc: Any = None,
    html: bool = False,
    in_reply_to: str | None = None,
    reply_to: str | None = None,
    timeout: float | None = None,
    attachments: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    timeout = timeout if timeout is not None else timeout_from_env()
    msg, recipients = build_message(
        cfg, to, subject, body, cc=cc, bcc=bcc, html=html,
        in_reply_to=in_reply_to, reply_to=reply_to, attachments=attachments,
    )
    transfers = [(cfg.smtp_host, cfg.smtp_port, "starttls" if cfg.smtp_port == 587 else "ssl")]
    if cfg.smtp_port == 465:
        transfers.append((cfg.smtp_host, 587, "starttls"))
    attempts: list[dict[str, str]] = []
    for host, port, mode in transfers:
        label = f"{mode}:{port}"
        try:
            server = _smtp_connect(host, port, mode, timeout)
        except (smtplib.SMTPException, OSError, ssl.SSLError, socket.timeout) as exc:
            attempts.append({"transport": label, "error": f"{type(exc).__name__}: {exc}"})
            continue
        try:
            send_started = False
            try:
                server.login(cfg.email, cfg.password)
            except smtplib.SMTPAuthenticationError as exc:
                raise BridgeError(
                    "smtp_auth_failed",
                    "SMTP отклонил логин или пароль",
                    "нужен пароль приложения; обычный пароль аккаунта не подойдёт (docs/yandex.md)",
                ) from exc
            try:
                send_started = True
                refused = server.send_message(msg, from_addr=cfg.email, to_addrs=recipients)
            except smtplib.SMTPRecipientsRefused as exc:
                rejected = sorted(exc.recipients)
                raise BridgeError(
                    "smtp_recipients_refused",
                    "SMTP отклонил всех получателей: " + ", ".join(rejected),
                ) from exc
            except (smtplib.SMTPSenderRefused, smtplib.SMTPDataError) as exc:
                raise BridgeError("smtp_send_failed", f"SMTP не принял письмо: {exc}") from exc
            try:
                server.quit()
            except (smtplib.SMTPException, OSError):
                pass
            rejected = sorted(refused) if refused else []
            rejected_keys = {address.lower() for address in rejected}
            message_id = str(msg["Message-ID"] or "")
            return {
                "ok": True,
                "messageId": message_id,
                "accepted": [address for address in recipients if address.lower() not in rejected_keys],
                "rejected": rejected,
                "transport": label,
                "attempts": attempts,
            }
        except (smtplib.SMTPException, OSError, ssl.SSLError, socket.timeout) as exc:
            attempts.append({"transport": label, "error": f"{type(exc).__name__}: {exc}"})
            _safe_smtp_close(server)
            if send_started:
                raise BridgeError(
                    "smtp_send_uncertain",
                    "соединение оборвалось после начала отправки; письмо могло уйти",
                    "не повторяйте автоматически: проверьте «Отправленные»/INBOX получателя",
                ) from exc
            continue
        finally:
            _safe_smtp_close(server)
    raise BridgeError(
        "smtp_unreachable",
        "не удалось отправить письмо ни через 465 SSL, ни через 587 STARTTLS",
        "; ".join(f"{item['transport']}: {item['error']}" for item in attempts) or None,
    )


# END_METHOD_send_mail


# START_METHOD_check_smtp
# START_CONTRACT: check_smtp
#   PURPOSE: Проверяет TLS и вход SMTP без отправки письма.
#   INPUTS: { cfg: Config; timeout: float|None }
#   OUTPUTS: { dict - host/port/transport/detail }
#   SIDE_EFFECTS: сетевой доступ и аутентификация SMTP
# END_CONTRACT: check_smtp
def check_smtp(cfg: Config, timeout: float | None = None) -> dict[str, Any]:
    timeout = timeout if timeout is not None else timeout_from_env()
    transfers = [(cfg.smtp_host, cfg.smtp_port, "starttls" if cfg.smtp_port == 587 else "ssl")]
    if cfg.smtp_port == 465:
        transfers.append((cfg.smtp_host, 587, "starttls"))
    attempts: list[str] = []
    for host, port, mode in transfers:
        label = f"{mode}:{port}"
        server = None
        try:
            server = _smtp_connect(host, port, mode, timeout)
            try:
                server.login(cfg.email, cfg.password)
            except smtplib.SMTPAuthenticationError as exc:
                raise BridgeError(
                    "smtp_auth_failed",
                    "SMTP отклонил логин или пароль",
                    "нужен пароль приложения; см. docs/yandex.md",
                ) from exc
            server.noop()
            return {
                "host": cfg.smtp_host,
                "port": port,
                "transport": label,
                "detail": "TLS и аутентификация SMTP прошли",
            }
        except BridgeError:
            raise
        except (smtplib.SMTPException, OSError, ssl.SSLError, socket.timeout) as exc:
            attempts.append(f"{label}: {type(exc).__name__}: {exc}")
        finally:
            if server is not None:
                _safe_smtp_close(server)
    raise BridgeError("smtp_unreachable", "SMTP недоступен", "; ".join(attempts) or None)


# END_METHOD_check_smtp


# START_BLOCK_SMTP_HELPERS
def _smtp_connect(host: str, port: int, mode: str, timeout: float) -> smtplib.SMTP:
    context = ssl.create_default_context()
    proxy = os.environ.get("YANDEX_SMTP_PROXY", "").strip()
    if mode == "ssl" and proxy:
        return _ProxySMTP_SSL(host, port, timeout=timeout, context=context, proxy=proxy)
    if mode == "ssl":
        return smtplib.SMTP_SSL(host, port, timeout=timeout, context=context)
    server = smtplib.SMTP(host, port, timeout=timeout)
    try:
        server.ehlo()
        server.starttls(context=context)
        server.ehlo()
    except Exception:
        _safe_smtp_close(server)
        raise
    return server


class _ProxySMTP_SSL(smtplib.SMTP_SSL):
    """SMTP over TLS через HTTP CONNECT-прокси (порты 465/587 часто закрыты у хостинга)."""

    def __init__(self, host: str, port: int, *, timeout: float, context: ssl.SSLContext, proxy: str):
        parsed = urllib.parse.urlparse(proxy if "://" in proxy else f"http://{proxy}")
        self._proxy_host = parsed.hostname or "127.0.0.1"
        self._proxy_port = parsed.port or 3128
        super().__init__(host, port, timeout=timeout, context=context)

    def _get_socket(self, host: str, port: int, timeout: float):
        sock = socket.create_connection((self._proxy_host, self._proxy_port), timeout)
        sock.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n".encode())
        response = b""
        while b"\r\n\r\n" not in response:
            chunk = sock.recv(4096)
            if not chunk:
                raise OSError("proxy: пустой ответ на CONNECT")
            response += chunk
        status_line = response.split(b"\r\n", 1)[0]
        if b" 200 " not in status_line:
            sock.close()
            raise OSError(f"proxy CONNECT отклонён: {status_line!r}")
        return self.context.wrap_socket(sock, server_hostname=host)


def _safe_smtp_close(server: smtplib.SMTP) -> None:
    try:
        server.close()
    except Exception:
        pass


def _safe_list(conn: imaplib.IMAP4_SSL) -> list[Any]:
    try:
        status, rows = conn.list()
        return rows if status == "OK" else []
    except (imaplib.IMAP4.error, OSError):
        return []


def _safe_logout(conn: imaplib.IMAP4_SSL) -> None:
    try:
        conn.logout()
    except Exception:
        pass


# END_BLOCK_SMTP_HELPERS
