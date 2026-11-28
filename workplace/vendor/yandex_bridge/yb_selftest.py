# FILE: workplace/vendor/yandex_bridge/yb_selftest.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Офлайн-проверки парсеров и сборщиков моста — без сети и без реальных кредов.
#   SCOPE: MIME/IMAP-разбор, iCalendar, CalDAV multistatus, конфиг, получатели, redaction.
#   DEPENDS: yb_config.py, yb_mail.py, yb_ical.py, yb_caldav.py
#   LINKS: cli.py (selftest), tests/unit/yandex.test.ts
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   run - прогоняет все кейсы и возвращает список {name, ok, detail}
# END_MODULE_MAP
"""Самопроверка моста: то, что можно проверить без Яндекса и без пароля."""

from __future__ import annotations

import email
import smtplib
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from xml.etree import ElementTree as ET

import yb_mail
from yb_caldav import (
    CalDavClient,
    _parse_range_datetime,
    calendar_query_xml,
    calendars_from_responses,
    parse_multistatus,
    select_calendars,
)
from yb_config import BridgeError, Config, load_config, mask_email, redact_secret
from yb_ical import (
    build_event_ics,
    event_in_range,
    parse_calendar_data,
    resolve_datetime_input,
)
from yb_mail import (
    _POLICY,
    build_message,
    decode_mime_header,
    extract_body,
    find_sent_mailbox,
    imap_utf7_decode,
    normalize_recipients,
    parse_fetch_response,
    parse_internaldate,
    parse_list_rows,
    strip_html,
    send_mail,
)

_CASES: list[tuple[str, Callable[[], None]]] = []


def case(name: str) -> Callable[[Callable[[], None]], Callable[[], None]]:
    def decorator(function: Callable[[], None]) -> Callable[[], None]:
        _CASES.append((name, function))
        return function

    return decorator


def _cfg() -> Config:
    return Config(
        email="user@yandex.ru",
        password="supersecretapppassword",
        imap_host="imap.yandex.ru",
        imap_port=993,
        smtp_host="smtp.yandex.ru",
        smtp_port=465,
        caldav_url="https://caldav.yandex.ru/",
    )


# START_BLOCK_CONFIG_CASES
@case("config: значения по умолчанию и нормализация")
def _config_defaults() -> None:
    config = load_config({"YANDEX_EMAIL": "user@yandex.ru", "YANDEX_APP_PASSWORD": "abcd efgh"})
    assert config is not None
    assert config.password == "abcdefgh", config.password
    assert config.imap_host == "imap.yandex.ru" and config.imap_port == 993
    assert config.smtp_host == "smtp.yandex.ru" and config.smtp_port == 465
    assert config.caldav_url == "https://caldav.yandex.ru/", config.caldav_url


@case("config: без кредов — config_missing и без утечки пароля")
def _config_missing() -> None:
    try:
        load_config({"YANDEX_APP_PASSWORD": "topsecret"})
    except BridgeError as exc:
        assert exc.code == "config_missing", exc.code
        assert "YANDEX_EMAIL" in exc.message
        payload = exc.to_dict()
        assert "topsecret" not in str(payload)
    else:
        raise AssertionError("ожидалась BridgeError")


@case("config: кривой адрес — config_invalid")
def _config_bad_email() -> None:
    try:
        load_config({"YANDEX_EMAIL": "not-an-email", "YANDEX_APP_PASSWORD": "secret"})
    except BridgeError as exc:
        assert exc.code == "config_invalid", exc.code
    else:
        raise AssertionError("ожидалась BridgeError")


@case("config: порты и URL из env")
def _config_custom() -> None:
    config = load_config(
        {
            "YANDEX_EMAIL": "user@yandex.ru",
            "YANDEX_APP_PASSWORD": "secret",
            "YANDEX_IMAP_PORT": "1993",
            "YANDEX_SMTP_PORT": "587",
            "YANDEX_CALDAV_URL": "https://caldav.example.test",
        }
    )
    assert config is not None
    assert config.imap_port == 1993 and config.smtp_port == 587
    assert config.caldav_url == "https://caldav.example.test/", config.caldav_url


@case("redaction: пароль вырезается, email маскируется")
def _redaction() -> None:
    assert redact_secret("тут supersecretapppassword внутри", "supersecretapppassword") == "тут *** внутри"
    assert mask_email("ivan.kotelnikov@yandex.ru") == "i***@yandex.ru"
    assert mask_email("") == "***"


@case("config: отдельный пароль Календаря, иначе общий")
def _config_calendar_password() -> None:
    shared = load_config({"YANDEX_EMAIL": "user@yandex.ru", "YANDEX_APP_PASSWORD": "mailpass"})
    assert shared is not None and shared.calendar_secret == "mailpass"
    split = load_config(
        {
            "YANDEX_EMAIL": "user@yandex.ru",
            "YANDEX_APP_PASSWORD": "mailpass",
            "YANDEX_CALDAV_PASSWORD": "calpass",
        }
    )
    assert split is not None
    assert split.password == "mailpass" and split.calendar_secret == "calpass"


# END_BLOCK_CONFIG_CASES


# START_BLOCK_MIME_CASES
_MULTIPART = (
    "From: =?UTF-8?B?0JjQstCw0L0g0J/RkdGC0YDQvtCy?= <sender@yandex.ru>\r\n"
    'To: "Иван" <ivan@example.com>\r\n'
    "Subject: =?UTF-8?B?0J/RgNC40LLQtdGCINC40Lcg0K/QvdC00LXQutGB0LA=?=\r\n"
    "Date: Wed, 26 Nov 2026 10:00:00 +0400\r\n"
    "Message-ID: <abc123@yandex.ru>\r\n"
    "MIME-Version: 1.0\r\n"
    'Content-Type: multipart/mixed; boundary="b1"\r\n'
    "\r\n"
    "--b1\r\n"
    'Content-Type: multipart/alternative; boundary="b2"\r\n'
    "\r\n"
    "--b2\r\n"
    "Content-Type: text/plain; charset=utf-8\r\n"
    "\r\n"
    "Привет, это текст письма.\r\n"
    "--b2\r\n"
    "Content-Type: text/html; charset=utf-8\r\n"
    "\r\n"
    "<p>Привет, <b>HTML</b></p><script>bad()</script>\r\n"
    "--b2--\r\n"
    "--b1\r\n"
    'Content-Type: application/pdf; name="file.pdf"\r\n'
    'Content-Disposition: attachment; filename="file.pdf"\r\n'
    "Content-Transfer-Encoding: base64\r\n"
    "\r\n"
    "JVBERi0=\r\n"
    "--b1--\r\n"
)


@case("mime: RFC 2047 и неизвестная кодировка")
def _mime_header() -> None:
    assert decode_mime_header("=?UTF-8?B?0J/RgNC40LLQtdGC?=") == "Привет"
    assert decode_mime_header("plain text") == "plain text"
    assert decode_mime_header("=?x-unknown?B?SGk=?=") == "Hi"


@case("mime: HTML -> текст без script/style")
def _html_to_text() -> None:
    text = strip_html("<p>Первая</p><div>Вторая</div><script>alert(1)</script><style>p{}</style>")
    assert "Первая" in text and "Вторая" in text, text
    assert "alert" not in text and "p{}" not in text, text


@case("mime: multipart — text/plain приоритетнее, вложения игнорируются")
def _multipart_body() -> None:
    message = email.message_from_bytes(_MULTIPART.encode("utf-8"), policy=_POLICY)
    body, truncated = extract_body(message, 4000)
    assert "Привет, это текст письма." in body, body
    assert "HTML" not in body and "JVBERi0" not in body, body
    assert truncated is False
    assert str(message["Subject"]) == "Привет из Яндекса", str(message["Subject"])
    sender = message["From"].addresses[0]
    assert sender.addr_spec == "sender@yandex.ru"
    assert sender.display_name == "Иван Пётров", sender.display_name


@case("imap: FETCH — литерал, флаги, размер, INTERNALDATE")
def _fetch_response() -> None:
    meta = (
        b'1 (FLAGS (\\Seen \\Answered) RFC822.SIZE 1234 '
        b'INTERNALDATE "26-Nov-2026 10:00:00 +0400" BODY[HEADER] {42}'
    )
    parsed = parse_fetch_response([(meta, b"Subject: Test\r\nFrom: a@b\r\n\r\n"), b")"])
    assert parsed["raw"].startswith(b"Subject: Test")
    assert parsed["flags"] == ["\\Seen", "\\Answered"], parsed["flags"]
    assert parsed["size"] == 1234, parsed["size"]
    moment = parse_internaldate(parsed["meta"])
    assert moment is not None
    assert moment.isoformat() == "2026-11-26T10:00:00+04:00", moment.isoformat()


@case("imap: LIST, modified UTF-7 и папка «Отправленные»")
def _list_rows() -> None:
    rows = [
        b'(\\HasNoChildren) "/" INBOX',
        b'(\\HasNoChildren \\Sent) "/" "Sent"',
        b'(\\HasNoChildren) "/" "&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-"',
    ]
    parsed = parse_list_rows(rows)
    assert len(parsed) == 3, parsed
    assert find_sent_mailbox(parsed) == "Sent"
    assert parsed[2]["name"] == "&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-"
    assert parsed[2]["display"] == "Отправленные", parsed[2]["display"]


# END_BLOCK_MIME_CASES


# START_BLOCK_ICAL_CASES
_ICS = (
    "BEGIN:VCALENDAR\r\n"
    "VERSION:2.0\r\n"
    "PRODID:-//Yandex//CalDAV//RU\r\n"
    "BEGIN:VEVENT\r\n"
    "UID:event-1@yandex.ru\r\n"
    "DTSTAMP:20261120T080000Z\r\n"
    "DTSTART;TZID=Europe/Moscow:20261127T150000\r\n"
    "DTEND;TZID=Europe/Moscow:20261127T160000\r\n"
    "SUMMARY:Планёрка\\, команда\r\n"
    "DESCRIPTION:Строка 1\\nСтрока 2\\; с точкой с запятой\r\n"
    "LOCATION:Москва\r\n"
    "ORGANIZER;CN=Ivan:mailto:ivan@yandex.ru\r\n"
    "ATTENDEE;CN=Petr:mailto:petr@yandex.ru\r\n"
    "STATUS:CONFIRMED\r\n"
    "SEQUENCE:3\r\n"
    "RRULE:FREQ=WEEKLY;BYDAY=FR\r\n"
    "BEGIN:VALARM\r\n"
    "ACTION:DISPLAY\r\n"
    "DESCRIPTION:Напоминание\r\n"
    "TRIGGER:-PT15M\r\n"
    "END:VALARM\r\n"
    "END:VEVENT\r\n"
    "BEGIN:VEVENT\r\n"
    "UID:event-1@yandex.ru\r\n"
    "RECURRENCE-ID;TZID=Europe/Moscow:20261204T150000\r\n"
    "DTSTART;TZID=Europe/Moscow:20261204T160000\r\n"
    "DTEND;TZID=Europe/Moscow:20261204T170000\r\n"
    "SUMMARY:Перенесённая встреча\r\n"
    "END:VEVENT\r\n"
    "BEGIN:VEVENT\r\n"
    "UID:allday@yandex.ru\r\n"
    "DTSTART;VALUE=DATE:20261201\r\n"
    "DTEND;VALUE=DATE:20261202\r\n"
    "SUMMARY:Отпуск\r\n"
    "END:VEVENT\r\n"
    "END:VCALENDAR\r\n"
)


@case("ical: TZID, escaped-текст, VALARM не перебивает описание")
def _parse_ics() -> None:
    events = parse_calendar_data(_ICS)
    assert len(events) == 3, len(events)
    first = events[0]
    assert first["start"] == "2026-11-27T15:00:00+03:00", first["start"]
    assert first["end"] == "2026-11-27T16:00:00+03:00", first["end"]
    assert first["summary"] == "Планёрка, команда", first["summary"]
    assert first["description"] == "Строка 1\nСтрока 2; с точкой с запятой", first["description"]
    assert first["recurring"] is True and "FREQ=WEEKLY" in (first["rrule"] or "")
    assert first["sequence"] == 3, first["sequence"]
    assert first["organizer"] == "ivan@yandex.ru"
    assert first["attendees"] == ["petr@yandex.ru"]


@case("ical: RECURRENCE-ID и событие на весь день")
def _parse_ics_special() -> None:
    events = parse_calendar_data(_ICS)
    override = events[1]
    assert override["recurrenceId"] == "2026-12-04T15:00:00+03:00", override["recurrenceId"]
    assert override["start"] == "2026-12-04T16:00:00+03:00"
    allday = events[2]
    assert allday["allDay"] is True
    assert allday["start"] == "2026-12-01" and allday["end"] == "2026-12-02"


@case("ical: неизвестный TZID -> floating, без падения")
def _parse_ics_unknown_zone() -> None:
    text = (
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\n"
        "DTSTART;TZID=Mars/Olympus:20261201T100000\r\n"
        "SUMMARY:Марс\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
    event = parse_calendar_data(text)[0]
    assert event["floating"] is True
    assert event["timezoneResolved"] is False
    assert event["start"] == "2026-12-01T10:00:00"


@case("ical: сборка события, escaping, folding <=75 октетов")
def _build_ics() -> None:
    summary = "Совещание, важное; срочно — " + ("очень длинное название " * 8).strip()
    ics = build_event_ics(
        "uid-1@workplace",
        summary,
        "2026-12-01T10:00:00+04:00",
        "2026-12-01T11:00:00+04:00",
        description="Строка 1\nСтрока 2",
        location="Самара",
        now=datetime(2026, 11, 27, 12, 0, tzinfo=timezone.utc),
    )
    for line in ics.split("\r\n"):
        assert len(line.encode("utf-8")) <= 75, (len(line.encode("utf-8")), line)
    parsed = parse_calendar_data(ics)
    assert len(parsed) == 1, parsed
    event = parsed[0]
    assert event["summary"] == summary, event["summary"]
    assert event["description"] == "Строка 1\nСтрока 2"
    assert event["start"] == "2026-12-01T06:00:00+00:00", event["start"]
    assert event["location"] == "Самара"


@case("ical: событие на день, naive+timezone, валидация границ")
def _build_ics_edges() -> None:
    allday = build_event_ics("a@b", "Отпуск", "2026-12-01", "2026-12-01", all_day=True)
    event = parse_calendar_data(allday)[0]
    assert event["allDay"] is True
    assert event["start"] == "2026-12-01" and event["end"] == "2026-12-02", (event["start"], event["end"])

    info = resolve_datetime_input("2026-12-01T10:00:00", "Europe/Samara")
    assert info["iso"] == "2026-12-01T10:00:00+04:00", info

    for start, end in (("2026-12-01T10:00:00Z", "2026-12-01T10:00:00Z"), ("2026-12-01T11:00:00Z", "2026-12-01T10:00:00Z")):
        try:
            build_event_ics("a@b", "Плохо", start, end)
        except BridgeError as exc:
            assert exc.code == "invalid_input", exc.code
        else:
            raise AssertionError("ожидалась ошибка валидации границ")


@case("ical: пересечение диапазона, повторяющиеся не отбрасываются")
def _range_filter() -> None:
    base = {"start": "2026-12-01T10:00:00+00:00", "end": "2026-12-01T11:00:00+00:00", "allDay": False}
    assert event_in_range(base, datetime(2026, 12, 1, 9, tzinfo=timezone.utc), datetime(2026, 12, 1, 10, 30, tzinfo=timezone.utc))
    assert not event_in_range(base, datetime(2026, 12, 1, 11, tzinfo=timezone.utc), datetime(2026, 12, 1, 12, tzinfo=timezone.utc))
    recurring = {**base, "start": "2020-01-01T10:00:00+00:00", "recurring": True}
    assert event_in_range(recurring, datetime(2026, 12, 1, tzinfo=timezone.utc), datetime(2026, 12, 2, tzinfo=timezone.utc))


# END_BLOCK_ICAL_CASES


# START_BLOCK_CALDAV_CASES
_MULTISTATUS = """<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:IC="http://apple.com/ns/ical/">
  <D:response>
    <D:href>/calendars/user%40yandex.ru/</D:href>
    <D:propstat>
      <D:prop><D:resourcetype><D:collection/></D:resourcetype><D:displayname>Календарь</D:displayname></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/calendars/user%40yandex.ru/personal/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
        <D:displayname>Личный</D:displayname>
        <C:supported-calendar-component-set><C:comp name="VEVENT"/><C:comp name="VTODO"/></C:supported-calendar-component-set>
        <IC:calendar-color>#FF0000</IC:calendar-color>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/calendars/user%40yandex.ru/inbox/</D:href>
    <D:propstat>
      <D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Inbox</D:displayname></D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>
"""


@case("caldav: multistatus — только календари, inbox отброшен")
def _multistatus() -> None:
    responses = parse_multistatus(_MULTISTATUS)
    assert len(responses) == 3, len(responses)
    calendars = calendars_from_responses(responses, "https://caldav.yandex.ru/")
    assert len(calendars) == 1, calendars
    calendar = calendars[0]
    assert calendar["name"] == "Личный", calendar
    assert calendar["href"] == "https://caldav.yandex.ru/calendars/user%40yandex.ru/personal/", calendar["href"]
    assert calendar["components"] == ["VEVENT", "VTODO"], calendar["components"]
    assert calendar["color"] == "#FF0000"


@case("caldav: выбор календаря по имени и понятная ошибка")
def _calendar_select() -> None:
    calendars = calendars_from_responses(parse_multistatus(_MULTISTATUS), "https://caldav.yandex.ru/")
    assert len(select_calendars(calendars, None)) == 1
    assert select_calendars(calendars, "лич")[0]["name"] == "Личный"
    try:
        select_calendars(calendars, "работа")
    except BridgeError as exc:
        assert exc.code == "calendar_not_found", exc.code
        assert "Личный" in (exc.hint or "")
    else:
        raise AssertionError("ожидалась calendar_not_found")


@case("caldav: calendar-query и экранирование UID")
def _calendar_query() -> None:
    query = calendar_query_xml(uid="uid&<опасный>")
    root = ET.fromstring(query)
    assert root.tag.endswith("calendar-query")
    text_matches = [element for element in root.iter() if element.tag.endswith("text-match")]
    assert text_matches and text_matches[0].text == "uid&<опасный>", text_matches[0].text
    range_query = calendar_query_xml(
        datetime(2026, 12, 1, tzinfo=timezone.utc), datetime(2026, 12, 2, tzinfo=timezone.utc)
    )
    assert "20261201T000000Z" in range_query and "20261202T000000Z" in range_query


@case("caldav: href события и границы диапазона")
def _caldav_helpers() -> None:
    href = CalDavClient._event_href("https://caldav.yandex.ru/calendars/u/personal", "a@b")
    assert href == "https://caldav.yandex.ru/calendars/u/personal/a%40b.ics", href
    start = _parse_range_datetime("2026-12-01", "from")
    end = _parse_range_datetime("2026-12-31", "to", exclusive_end=True)
    assert start.isoformat() == "2026-12-01T00:00:00+00:00"
    assert end.isoformat() == "2027-01-01T00:00:00+00:00", end.isoformat()


# END_BLOCK_CALDAV_CASES


# START_BLOCK_SMTP_CASES
@case("smtp: получатели, дубли, перевод строки, мусор")
def _recipients() -> None:
    assert normalize_recipients("a@b.ru, c@d.ru; e@f.ru") == ["a@b.ru", "c@d.ru", "e@f.ru"]
    assert normalize_recipients(["a@b.ru", "A@B.RU"]) == ["a@b.ru"]
    for bad in ("мусор", "a@b.ru\nBcc: evil@example.com", "a b@c.ru"):
        try:
            normalize_recipients(bad)
        except BridgeError as exc:
            assert exc.code == "invalid_recipient", exc.code
        else:
            raise AssertionError(f"ожидалась ошибка для {bad!r}")


@case("smtp: сборка письма — UTF-8, Bcc не в заголовках, Message-ID")
def _build_message() -> None:
    message, recipients = build_message(
        _cfg(),
        to="ivan@example.com",
        subject="Привет, это тема",
        body="Тело письма — кириллица.",
        cc="cc@example.com",
        bcc="bcc@example.com",
    )
    assert recipients == ["ivan@example.com", "cc@example.com", "bcc@example.com"], recipients
    assert message["Bcc"] is None
    assert str(message["To"]) == "ivan@example.com"
    assert str(message["Subject"]) == "Привет, это тема"
    assert message["Message-ID"]
    body = message.get_content()
    assert "кириллица" in body, body
    encoded = message.as_string()
    assert "ivan@example.com" in encoded
    assert "bcc@example.com" not in encoded


@case("smtp: перевод строки в теме запрещён")
def _subject_injection() -> None:
    try:
        build_message(_cfg(), "a@b.ru", "Тема\r\nBcc: evil@example.com", "тело")
    except BridgeError as exc:
        assert exc.code == "invalid_input", exc.code
    else:
        raise AssertionError("ожидалась ошибка")


class _FakeSMTP:
    def __init__(self, fail_send: bool = False, refused: dict[str, tuple[int, bytes]] | None = None) -> None:
        self.fail_send = fail_send
        self.refused = refused or {}

    def login(self, username: str, password: str) -> None:
        pass

    def send_message(self, msg: Any, from_addr: str | None = None, to_addrs: list[str] | None = None) -> dict[str, Any]:
        if self.fail_send:
            raise smtplib.SMTPServerDisconnected("boom")
        return dict(self.refused)

    def quit(self) -> None:
        pass

    def close(self) -> None:
        pass


@case("smtp: успешная отправка через 465 без сети (фейковый SMTP)")
def _send_mail_success() -> None:
    original = yb_mail._smtp_connect
    yb_mail._smtp_connect = lambda host, port, mode, timeout: _FakeSMTP()  # type: ignore[assignment]
    try:
        result = send_mail(_cfg(), "a@b.ru", "Тема", "Тело")
    finally:
        yb_mail._smtp_connect = original  # type: ignore[assignment]
    assert result["ok"] is True
    assert result["transport"] == "ssl:465", result["transport"]
    assert result["accepted"] == ["a@b.ru"], result["accepted"]
    assert result["messageId"]


@case("smtp: обрыв после начала отправки не ретраится (нет дублей)")
def _send_mail_uncertain() -> None:
    original = yb_mail._smtp_connect
    calls: list[str] = []

    def connect(host: str, port: int, mode: str, timeout: float) -> _FakeSMTP:
        calls.append(mode)
        return _FakeSMTP(fail_send=True)

    yb_mail._smtp_connect = connect  # type: ignore[assignment]
    try:
        try:
            send_mail(_cfg(), "a@b.ru", "Тема", "Тело")
        except BridgeError as exc:
            assert exc.code == "smtp_send_uncertain", exc.code
        else:
            raise AssertionError("ожидалась smtp_send_uncertain")
    finally:
        yb_mail._smtp_connect = original  # type: ignore[assignment]
    assert calls == ["ssl"], calls


# END_BLOCK_SMTP_CASES


def run() -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for name, function in _CASES:
        try:
            function()
            results.append({"name": name, "ok": True})
        except Exception as exc:  # кейс не должен ронять весь selftest
            results.append(
                {
                    "name": name,
                    "ok": False,
                    "detail": f"{type(exc).__name__}: {exc}",
                }
            )
    return results
