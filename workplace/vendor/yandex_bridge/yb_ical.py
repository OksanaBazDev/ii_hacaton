# FILE: workplace/vendor/yandex_bridge/yb_ical.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Разбор и сборка iCalendar (RFC 5545) для CalDAV Яндекса без внешних библиотек.
#   SCOPE: VEVENT, DATE/DATE-TIME с TZID/Z/floating, DURATION, RRULE-флаг, escaping и folding.
#   DEPENDS: stdlib (datetime, zoneinfo, re), yb_config.py
#   LINKS: yb_caldav.py, docs/yandex.md, tests/unit/yandex.test.ts
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   parse_calendar_data - VCALENDAR -> список VEVENT с нормализованными временами
#   build_event_ics - сборка VCALENDAR/VEVENT для PUT
#   resolve_datetime_input - ISO-ввод -> UTC/DATE/floating для iCalendar
#   event_in_range - попадание события в диапазон (повторяющиеся не отбрасываются)
#   fold_line - folding строк по 75 октетов UTF-8
#   escape_text / unescape_text - TEXT-escaped значения iCalendar
# END_MODULE_MAP
"""iCalendar: минимум, нужный для чтения и записи событий Яндекс.Календаря."""

from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from yb_config import BridgeError

_ICAL_DT_RE = re.compile(r"^(\d{8})(?:T(\d{6})(Z)?)?$")
_DURATION_RE = re.compile(
    r"^(?P<sign>[+-])?P(?:(?P<weeks>\d+)W)?(?:(?P<days>\d+)D)?"
    r"(?:T(?:(?P<hours>\d+)H)?(?:(?P<minutes>\d+)M)?(?:(?P<seconds>\d+)S)?)?$"
)


# START_BLOCK_TEXT_CODEC
# START_METHOD_unescape_text
# START_CONTRACT: unescape_text
#   PURPOSE: Раскрывает \\n, \\, \\; и \\\\ в значениях iCalendar.
#   INPUTS: { value: str - escaped текст }
#   OUTPUTS: { str - обычный текст }
#   SIDE_EFFECTS: нет
# END_CONTRACT: unescape_text
def unescape_text(value: str) -> str:
    out: list[str] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char == "\\" and index + 1 < len(value):
            nxt = value[index + 1]
            if nxt in ("n", "N"):
                out.append("\n")
            elif nxt in (",", ";", "\\"):
                out.append(nxt)
            else:
                out.append(nxt)
            index += 2
            continue
        out.append(char)
        index += 1
    return "".join(out)


# END_METHOD_unescape_text


# START_METHOD_escape_text
# START_CONTRACT: escape_text
#   PURPOSE: Экранирует текст для iCalendar (обратный слэш, ;, , и переводы строк).
#   INPUTS: { value: str - обычный текст }
#   OUTPUTS: { str - escaped текст }
#   SIDE_EFFECTS: нет
# END_CONTRACT: escape_text
def escape_text(value: str) -> str:
    text = "" if value is None else str(value)
    text = text.replace("\\", "\\\\")
    text = text.replace(";", "\\;").replace(",", "\\,")
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")
    return text


# END_METHOD_escape_text


# START_METHOD_fold_line
# START_CONTRACT: fold_line
#   PURPOSE: Делит строку на физические строки ≤75 октетов UTF-8 (продолжение с пробела).
#   INPUTS: { line: str; limit: int - максимум октетов }
#   OUTPUTS: { list[str] - физические строки без CRLF }
#   SIDE_EFFECTS: нет
# END_CONTRACT: fold_line
def fold_line(line: str, limit: int = 75) -> list[str]:
    if len(line.encode("utf-8")) <= limit:
        return [line]
    chunks: list[str] = []
    current = ""
    current_bytes = 0
    first = True
    for char in line:
        encoded = char.encode("utf-8")
        allowed = limit if first else limit - 1
        if current and current_bytes + len(encoded) > allowed:
            chunks.append(current)
            current = ""
            current_bytes = 0
            first = False
        current += char
        current_bytes += len(encoded)
    if current:
        chunks.append(current)
    return [chunks[0]] + [" " + chunk for chunk in chunks[1:]]


# END_METHOD_fold_line


# START_METHOD_unfold_lines
# START_CONTRACT: unfold_lines
#   PURPOSE: Склеивает folded-строки iCalendar в логические.
#   INPUTS: { text: str - файл/ответ CalDAV }
#   OUTPUTS: { list[str] - логические строки }
#   SIDE_EFFECTS: нет
# END_CONTRACT: unfold_lines
def unfold_lines(text: str) -> list[str]:
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    result: list[str] = []
    for line in normalized.split("\n"):
        if line[:1] in (" ", "\t") and result:
            result[-1] += line[1:]
        else:
            result.append(line)
    return result


# END_METHOD_unfold_lines


def _split_unquoted(value: str, separator: str) -> list[str]:
    parts: list[str] = []
    current: list[str] = []
    quoted = False
    index = 0
    while index < len(value):
        char = value[index]
        if char == '"':
            quoted = not quoted
        if char == separator and not quoted:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
        index += 1
    parts.append("".join(current))
    return parts


def _parse_property_line(line: str) -> tuple[str, dict[str, str], str] | None:
    name_part, separator, value = line.partition(":")
    if not separator:
        return None
    segments = _split_unquoted(name_part, ";")
    name = segments[0].strip().upper()
    if not name:
        return None
    params: dict[str, str] = {}
    for segment in segments[1:]:
        key, equals, param_value = segment.partition("=")
        if equals:
            params[key.strip().upper()] = param_value.strip().strip('"')
    return name, params, value


# END_BLOCK_TEXT_CODEC


# START_BLOCK_DATETIME
def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return None


# START_METHOD_parse_ical_datetime
# START_CONTRACT: parse_ical_datetime
#   PURPOSE: Разбирает DATE / DATE-TIME (UTC, TZID, floating) в ISO и признаки.
#   INPUTS: { value: str; params: dict - параметры свойства (TZID) }
#   OUTPUTS: { dict - iso/allDay/timezone/floating/resolved }
#   SIDE_EFFECTS: нет
#   LINKS: parse_calendar_data, event_in_range
# END_CONTRACT: parse_ical_datetime
def parse_ical_datetime(value: str, params: dict[str, str] | None = None) -> dict[str, Any]:
    params = params or {}
    raw = (value or "").strip()
    match = _ICAL_DT_RE.match(raw)
    if not match:
        raise ValueError(f"не разобрать дату iCalendar: {raw!r}")
    date_part, time_part, zulu = match.group(1), match.group(2), match.group(3)
    if time_part is None:
        day = datetime.strptime(date_part, "%Y%m%d").date()
        return {"iso": day.isoformat(), "allDay": True, "timezone": None, "floating": False, "resolved": True}
    naive = datetime.strptime(date_part + time_part, "%Y%m%d%H%M%S")
    if zulu:
        aware = naive.replace(tzinfo=timezone.utc)
        return {"iso": aware.isoformat(), "allDay": False, "timezone": "UTC", "floating": False, "resolved": True}
    tzid = params.get("TZID")
    if tzid:
        zone = _zone(tzid)
        if zone is not None:
            aware = naive.replace(tzinfo=zone)
            return {"iso": aware.isoformat(), "allDay": False, "timezone": tzid, "floating": False, "resolved": True}
        return {"iso": naive.isoformat(), "allDay": False, "timezone": tzid, "floating": True, "resolved": False}
    return {"iso": naive.isoformat(), "allDay": False, "timezone": None, "floating": True, "resolved": True}


# END_METHOD_parse_ical_datetime


# START_METHOD_parse_iso_duration
# START_CONTRACT: parse_iso_duration
#   PURPOSE: Разбирает DURATION iCalendar (P1DT2H3M) в timedelta.
#   INPUTS: { value: str }
#   OUTPUTS: { timedelta }
#   SIDE_EFFECTS: нет
# END_CONTRACT: parse_iso_duration
def parse_iso_duration(value: str) -> timedelta:
    match = _DURATION_RE.match((value or "").strip())
    if not match or not any(match.group(name) for name in ("weeks", "days", "hours", "minutes", "seconds")):
        raise ValueError(f"не разобрать DURATION: {value!r}")
    delta = timedelta(
        weeks=int(match.group("weeks") or 0),
        days=int(match.group("days") or 0),
        hours=int(match.group("hours") or 0),
        minutes=int(match.group("minutes") or 0),
        seconds=int(match.group("seconds") or 0),
    )
    return -delta if match.group("sign") == "-" else delta


# END_METHOD_parse_iso_duration


def _parse_dt_bound(value: str, all_day: bool) -> datetime:
    if all_day:
        return datetime.combine(date.fromisoformat(value[:10]), time.min, tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


# START_METHOD_event_in_range
# START_CONTRACT: event_in_range
#   PURPOSE: Проверяет пересечение события с диапазоном; повторяющиеся не отбрасываются.
#   INPUTS: { event: dict; start: datetime; end: datetime }
#   OUTPUTS: { bool }
#   SIDE_EFFECTS: нет
# END_CONTRACT: event_in_range
def event_in_range(event: dict[str, Any], start: datetime, end: datetime) -> bool:
    if event.get("recurring") or event.get("recurrenceId"):
        return True
    try:
        event_start = _parse_dt_bound(str(event.get("start") or ""), bool(event.get("allDay")))
        event_end = _parse_dt_bound(str(event.get("end") or ""), bool(event.get("allDay")))
    except ValueError:
        return True
    if event_end < event_start:
        event_end = event_start
    return event_start < end and event_end > start


# END_METHOD_event_in_range


# END_BLOCK_DATETIME


# START_BLOCK_PARSE_CALENDAR
# START_METHOD_parse_calendar_data
# START_CONTRACT: parse_calendar_data
#   PURPOSE: Достаёт VEVENT из ответа CalDAV: время, текст, организатор, RRULE.
#   INPUTS: { text: str - VCALENDAR }
#   OUTPUTS: { list[dict] - события; по одному на VEVENT (включая RECURRENCE-ID) }
#   SIDE_EFFECTS: нет
#   LINKS: yb_caldav.py (list_events)
# END_CONTRACT: parse_calendar_data
def parse_calendar_data(text: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    current: list[str] | None = None
    event_depth = 0
    depth = 0
    for line in unfold_lines(text):
        stripped = line.strip()
        upper = stripped.upper()
        if upper.startswith("BEGIN:"):
            depth += 1
            if upper == "BEGIN:VEVENT" and current is None:
                current = []
                event_depth = depth
            continue
        if upper.startswith("END:"):
            if upper == "END:VEVENT" and current is not None:
                event = _event_from_props(current)
                if event is not None:
                    events.append(event)
                current = None
            depth = max(0, depth - 1)
            continue
        if current is not None and depth == event_depth:
            current.append(line)
    return events


# END_METHOD_parse_calendar_data


def _event_from_props(lines: Iterable[str]) -> dict[str, Any] | None:
    props: list[tuple[str, dict[str, str], str]] = []
    for line in lines:
        parsed = _parse_property_line(line)
        if parsed is not None:
            props.append(parsed)

    def first(name: str) -> tuple[dict[str, str], str] | None:
        for prop_name, params, value in props:
            if prop_name == name:
                return params, value
        return None

    def text_value(name: str) -> str:
        found = first(name)
        return unescape_text(found[1]).strip() if found else ""

    start_prop = first("DTSTART")
    if start_prop is None:
        return None
    try:
        start = parse_ical_datetime(start_prop[1], start_prop[0])
    except ValueError:
        return None

    end_iso = start["iso"]
    end_prop = first("DTEND")
    duration_prop = first("DURATION")
    if end_prop is not None:
        try:
            end_iso = parse_ical_datetime(end_prop[1], end_prop[0])["iso"]
        except ValueError:
            end_iso = start["iso"]
    elif duration_prop is not None:
        try:
            delta = parse_iso_duration(duration_prop[1])
            if start["allDay"]:
                end_iso = (date.fromisoformat(start["iso"]) + delta).isoformat()
            else:
                end_iso = (_parse_dt_bound(start["iso"], False) + delta).isoformat()
        except ValueError:
            end_iso = start["iso"]

    recurrence_prop = first("RECURRENCE-ID")
    recurrence_id: str | None = None
    if recurrence_prop is not None:
        try:
            recurrence_id = parse_ical_datetime(recurrence_prop[1], recurrence_prop[0])["iso"]
        except ValueError:
            recurrence_id = recurrence_prop[1]

    organizer_prop = first("ORGANIZER")
    organizer = _strip_mailto(organizer_prop[1]) if organizer_prop else None
    attendees = [
        _strip_mailto(value)
        for name, _params, value in props
        if name == "ATTENDEE" and value
    ]
    rrule_prop = first("RRULE")
    status_prop = first("STATUS")
    sequence_prop = first("SEQUENCE")
    try:
        sequence = int(sequence_prop[1]) if sequence_prop else 0
    except (TypeError, ValueError):
        sequence = 0
    return {
        "uid": text_value("UID"),
        "summary": text_value("SUMMARY"),
        "description": text_value("DESCRIPTION"),
        "location": text_value("LOCATION"),
        "status": (status_prop[1].strip().upper() if status_prop else None),
        "organizer": organizer or None,
        "attendees": attendees,
        "start": start["iso"],
        "end": end_iso,
        "allDay": start["allDay"],
        "timezone": start.get("timezone"),
        "floating": start.get("floating", False),
        "timezoneResolved": start.get("resolved", True),
        "recurring": rrule_prop is not None,
        "rrule": rrule_prop[1] if rrule_prop else None,
        "recurrenceId": recurrence_id,
        "sequence": sequence,
    }


def _strip_mailto(value: str) -> str:
    text = (value or "").strip()
    if text.lower().startswith("mailto:"):
        return text[7:]
    return text


# END_BLOCK_PARSE_CALENDAR


# START_BLOCK_BUILD_EVENT
# START_METHOD_resolve_datetime_input
# START_CONTRACT: resolve_datetime_input
#   PURPOSE: Приводит ISO-ввод (Z, +04:00, дата, naive+timezone) к iCalendar-времени.
#   INPUTS: { value: str; timezone_name: str|None; all_day: bool }
#   OUTPUTS: { dict - iso/allDay/floating/resolved }
#   SIDE_EFFECTS: нет
# END_CONTRACT: resolve_datetime_input
def resolve_datetime_input(value: str, timezone_name: str | None = None, all_day: bool = False) -> dict[str, Any]:
    raw = (value or "").strip()
    if not raw:
        raise BridgeError("invalid_input", "пустая дата/время события")
    if all_day or re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        try:
            day = date.fromisoformat(raw[:10])
        except ValueError as exc:
            raise BridgeError("invalid_input", f"не разобрать дату {raw!r}: ожидается YYYY-MM-DD") from exc
        return {"iso": day.isoformat(), "allDay": True, "floating": False, "resolved": True}
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise BridgeError(
            "invalid_input",
            f"не разобрать дату/время {raw!r}",
            "поддерживается ISO 8601: 2026-12-01T10:00:00+04:00, ...Z, 2026-12-01T10:00:00 или 2026-12-01",
        ) from exc
    if parsed.tzinfo is None:
        zone = _zone(timezone_name)
        if timezone_name and zone is None:
            raise BridgeError("invalid_input", f"неизвестный часовой пояс: {timezone_name}")
        if zone is not None:
            parsed = parsed.replace(tzinfo=zone)
            return {"iso": parsed.isoformat(), "allDay": False, "floating": False, "resolved": True}
        return {"iso": parsed.isoformat(), "allDay": False, "floating": True, "resolved": True}
    return {"iso": parsed.isoformat(), "allDay": False, "floating": False, "resolved": True}


# END_METHOD_resolve_datetime_input


def _ical_time_line(name: str, info: dict[str, Any]) -> str:
    if info["allDay"]:
        day = date.fromisoformat(info["iso"])
        return f"{name};VALUE=DATE:{day.strftime('%Y%m%d')}"
    parsed = datetime.fromisoformat(info["iso"])
    if parsed.tzinfo is None:
        return f"{name}:{parsed.strftime('%Y%m%dT%H%M%S')}"
    return f"{name}:{parsed.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}"


def format_utc(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


# START_METHOD_build_event_ics
# START_CONTRACT: build_event_ics
#   PURPOSE: Собирает VCALENDAR с одним VEVENT для PUT в CalDAV.
#   INPUTS: { uid, summary, start, end, description, location, all_day, timezone_name,
#             sequence, now, last_modified }
#   OUTPUTS: { str - ICS в CRLF с folding }
#   SIDE_EFFECTS: нет
#   LINKS: yb_caldav.py (create_event/update_event)
# END_CONTRACT: build_event_ics
def build_event_ics(
    uid: str,
    summary: str,
    start: str,
    end: str,
    description: str = "",
    location: str = "",
    all_day: bool = False,
    timezone_name: str | None = None,
    sequence: int = 0,
    now: datetime | None = None,
    last_modified: datetime | None = None,
) -> str:
    if not uid:
        raise BridgeError("invalid_input", "UID события обязателен")
    start_info = resolve_datetime_input(start, timezone_name, all_day)
    end_info = resolve_datetime_input(end, timezone_name, all_day or start_info["allDay"])
    if start_info["allDay"] != end_info["allDay"]:
        raise BridgeError(
            "invalid_input",
            "DTSTART и DTEND должны быть одного вида: либо обе даты, либо оба момента времени",
        )
    if start_info["allDay"]:
        start_day = date.fromisoformat(start_info["iso"])
        end_day = date.fromisoformat(end_info["iso"])
        if end_day < start_day:
            raise BridgeError("invalid_input", "DTEND раньше DTSTART")
        if end_day == start_day:
            end_day = start_day + timedelta(days=1)
        end_info = {"iso": end_day.isoformat(), "allDay": True, "floating": False, "resolved": True}
    else:
        start_dt = _parse_dt_bound(start_info["iso"], False)
        end_dt = _parse_dt_bound(end_info["iso"], False)
        if end_dt <= start_dt:
            raise BridgeError("invalid_input", "DTEND должен быть позже DTSTART")

    stamp = now or datetime.now(timezone.utc)
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//workplace//yandex connector 1.0//RU",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "BEGIN:VEVENT",
        f"UID:{escape_text(uid)}",
        f"DTSTAMP:{format_utc(stamp)}",
        _ical_time_line("DTSTART", start_info),
        _ical_time_line("DTEND", end_info),
        f"SUMMARY:{escape_text(summary)}",
    ]
    if description:
        lines.append(f"DESCRIPTION:{escape_text(description)}")
    if location:
        lines.append(f"LOCATION:{escape_text(location)}")
    if sequence:
        lines.append(f"SEQUENCE:{int(sequence)}")
    if last_modified is not None:
        lines.append(f"LAST-MODIFIED:{format_utc(last_modified)}")
    lines.extend(["TRANSP:OPAQUE", "END:VEVENT", "END:VCALENDAR"])
    physical: list[str] = []
    for line in lines:
        physical.extend(fold_line(line))
    return "\r\n".join(physical) + "\r\n"


# END_METHOD_build_event_ics
# END_BLOCK_BUILD_EVENT
