# FILE: workplace/vendor/yandex_bridge/yb_caldav.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Клиент CalDAV Яндекс.Календаря на stdlib: discovery, чтение, создание, правка, удаление.
#   SCOPE: PROPFIND/REPORT/PUT/DELETE, Basic auth, разбор multistatus, выбор календаря.
#   DEPENDS: stdlib (urllib, xml.etree, ssl), yb_config.py, yb_ical.py
#   LINKS: docs/yandex.md, src/connectors/yandex.ts, cli.py
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   CalDavClient - HTTP+XML клиент CalDAV с discovery и операциями над событиями
#   parse_multistatus - разбор DAV:multistatus в список href/props
#   calendars_from_responses - выделение календарей с поддержкой VEVENT
#   select_calendars / pick_calendar - выбор календаря по имени/URL
#   calendar_query_xml - REPORT calendar-query по диапазону или UID
#   check_caldav - проверка входа и списка календарей
# END_MODULE_MAP
"""CalDAV-часть моста Яндекс.Календаря (без внешних зависимостей)."""

from __future__ import annotations

import base64
import re
import socket
import ssl
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Iterable
from xml.etree import ElementTree as ET

from yb_config import BridgeError, Config, timeout_from_env
from yb_ical import (
    _parse_dt_bound,
    build_event_ics,
    event_in_range,
    format_utc,
    parse_calendar_data,
)

DAV = "DAV:"
CALDAV = "urn:ietf:params:xml:ns:caldav"
APPLE = "http://apple.com/ns/ical/"
USER_AGENT = "workplace-yandex-connector/1.0"

_PROPFIND_PRINCIPAL = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:"><d:prop>'
    "<d:current-user-principal/><d:principal-URL/>"
    "</d:prop></d:propfind>"
)
_PROPFIND_HOME = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>'
    "<c:calendar-home-set/><d:displayname/>"
    "</d:prop></d:propfind>"
)
_PROPFIND_CALENDARS = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" '
    'xmlns:ic="http://apple.com/ns/ical/"><d:prop>'
    "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>"
    "<ic:calendar-color/>"
    "</d:prop></d:propfind>"
)
_PROPFIND_ETAG = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>'
)
_PROPFIND_EVENTS = (
    '<?xml version="1.0" encoding="utf-8"?>'
    '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>'
    "<d:getetag/><c:calendar-data/>"
    "</d:prop></d:propfind>"
)


def _q(namespace: str, tag: str) -> str:
    return f"{{{namespace}}}{tag}"


def _text(element: ET.Element | None) -> str:
    if element is None or element.text is None:
        return ""
    return element.text.strip()


def _snippet(raw: bytes | str, limit: int = 300) -> str:
    text = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]


def _header(headers: Any, name: str) -> str | None:
    try:
        for key, value in headers.items():
            if str(key).lower() == name.lower():
                return str(value)
    except AttributeError:
        return None
    return None


# START_METHOD_parse_multistatus
# START_CONTRACT: parse_multistatus
#   PURPOSE: Разбирает DAV:multistatus: href, свойства (только propstat 200), ETag, calendar-data.
#   INPUTS: { raw: bytes|str - XML ответа }
#   OUTPUTS: { list[dict] - href/props/statuses; props повторяются по href }
#   SIDE_EFFECTS: нет
#   LINKS: CalDavClient.discover, CalDavClient._report
# END_CONTRACT: parse_multistatus
def parse_multistatus(raw: bytes | str) -> list[dict[str, Any]]:
    if isinstance(raw, bytes):
        try:
            root = ET.fromstring(raw)
        except ET.ParseError as exc:
            raise BridgeError("caldav_bad_xml", f"CalDAV вернул некорректный XML: {exc}") from exc
    else:
        try:
            root = ET.fromstring(raw)
        except ET.ParseError as exc:
            raise BridgeError("caldav_bad_xml", f"CalDAV вернул некорректный XML: {exc}") from exc

    merged: dict[str, dict[str, Any]] = {}
    for response in root.findall(_q(DAV, "response")):
        href = _text(response.find(_q(DAV, "href")))
        if not href:
            continue
        entry = merged.setdefault(href, {"href": href, "props": {}, "statuses": []})
        for propstat in response.findall(_q(DAV, "propstat")):
            status = _text(propstat.find(_q(DAV, "status")))
            if status:
                entry["statuses"].append(status)
            if status and " 200 " not in status:
                continue
            prop = propstat.find(_q(DAV, "prop"))
            if prop is None:
                continue
            for child in list(prop):
                entry["props"][child.tag] = child
    return list(merged.values())


# END_METHOD_parse_multistatus


# START_METHOD_calendars_from_responses
# START_CONTRACT: calendars_from_responses
#   PURPOSE: Отбирает коллекции с resourcetype=calendar и поддержкой VEVENT.
#   INPUTS: { responses: list[dict]; base_url: str - база для относительных href }
#   OUTPUTS: { list[dict] - href/name/components/color }
#   SIDE_EFFECTS: нет
# END_CONTRACT: calendars_from_responses
def calendars_from_responses(responses: Iterable[dict[str, Any]], base_url: str) -> list[dict[str, Any]]:
    calendars: list[dict[str, Any]] = []
    for entry in responses:
        props = entry.get("props") or {}
        resource_type = props.get(_q(DAV, "resourcetype"))
        if resource_type is None or resource_type.find(_q(CALDAV, "calendar")) is None:
            continue
        href = urllib.parse.urljoin(base_url, entry["href"])
        if _is_special_collection(href):
            continue
        name = _text(props.get(_q(DAV, "displayname"))) or urllib.parse.unquote(
            href.rstrip("/").rsplit("/", 1)[-1]
        )
        components: list[str] = []
        component_set = props.get(_q(CALDAV, "supported-calendar-component-set"))
        if component_set is not None:
            for component in component_set.findall(_q(CALDAV, "comp")):
                value = component.get("name")
                if value:
                    components.append(value.upper())
        calendars.append(
            {
                "href": href,
                "name": name,
                "components": components or ["VEVENT"],
                "color": _text(props.get(_q(APPLE, "calendar-color"))) or None,
            }
        )
    return calendars


# END_METHOD_calendars_from_responses


def _is_special_collection(href: str) -> bool:
    path = href.rstrip("/").lower()
    return path.endswith(("/inbox", "/outbox", "/notification"))


# START_METHOD_select_calendars
# START_CONTRACT: select_calendars
#   PURPOSE: Фильтрует календари по имени или href; без needle — все с VEVENT.
#   INPUTS: { calendars: list[dict]; needle: str|None }
#   OUTPUTS: { list[dict] }
#   SIDE_EFFECTS: нет
# END_CONTRACT: select_calendars
def select_calendars(calendars: list[dict[str, Any]], needle: str | None) -> list[dict[str, Any]]:
    available = [calendar for calendar in calendars if "VEVENT" in calendar.get("components", [])]
    if not needle:
        return available
    target = str(needle).strip().lower()
    matched = [
        calendar
        for calendar in available
        if target in calendar["name"].lower() or target in calendar["href"].lower()
    ]
    if not matched:
        names = ", ".join(calendar["name"] for calendar in available) or "—"
        raise BridgeError(
            "calendar_not_found",
            f"календарь не найден: {needle!r}",
            f"доступные календари: {names}",
        )
    return matched


# END_METHOD_select_calendars


def pick_calendar(calendars: list[dict[str, Any]], needle: str | None) -> dict[str, Any]:
    matched = select_calendars(calendars, needle)
    if not matched:
        raise BridgeError("caldav_no_calendars", "в аккаунте нет календарей с поддержкой VEVENT")
    return matched[0]


def _parse_range_datetime(value: str, field: str, exclusive_end: bool = False) -> datetime:
    raw = (value or "").strip()
    if not raw:
        raise BridgeError("invalid_input", f"{field}: укажите дату или дату-время ISO 8601")
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        try:
            day = date.fromisoformat(raw)
        except ValueError as exc:
            raise BridgeError("invalid_input", f"{field}: не разобрать дату {raw!r}") from exc
        moment = datetime.combine(day, time.min, tzinfo=timezone.utc)
        return moment + timedelta(days=1) if exclusive_end else moment
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise BridgeError("invalid_input", f"{field}: не разобрать дату/время {raw!r}") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


# START_METHOD_calendar_query_xml
# START_CONTRACT: calendar_query_xml
#   PURPOSE: Собирает REPORT calendar-query: по диапазону или по UID.
#   INPUTS: { start: datetime|None; end: datetime|None; uid: str|None }
#   OUTPUTS: { str - XML }
#   SIDE_EFFECTS: нет
# END_CONTRACT: calendar_query_xml
def calendar_query_xml(
    start: datetime | None = None,
    end: datetime | None = None,
    uid: str | None = None,
) -> str:
    query = ET.Element(_q(CALDAV, "calendar-query"))
    prop = ET.SubElement(query, _q(DAV, "prop"))
    ET.SubElement(prop, _q(DAV, "getetag"))
    ET.SubElement(prop, _q(CALDAV, "calendar-data"))
    filt = ET.SubElement(query, _q(CALDAV, "filter"))
    calendar_filter = ET.SubElement(filt, _q(CALDAV, "comp-filter"), {"name": "VCALENDAR"})
    event_filter = ET.SubElement(calendar_filter, _q(CALDAV, "comp-filter"), {"name": "VEVENT"})
    if uid:
        prop_filter = ET.SubElement(event_filter, _q(CALDAV, "prop-filter"), {"name": "UID"})
        ET.SubElement(prop_filter, _q(CALDAV, "text-match"), {"collation": "i;octet"}).text = uid
    else:
        if start is None or end is None:
            raise BridgeError("invalid_input", "для calendar-query нужен диапазон или UID")
        ET.SubElement(
            event_filter,
            _q(CALDAV, "time-range"),
            {"start": format_utc(start), "end": format_utc(end)},
        )
    return '<?xml version="1.0" encoding="utf-8"?>' + ET.tostring(query, encoding="unicode")


# END_METHOD_calendar_query_xml


# START_CLASS_CalDavClient
# START_CONTRACT: CalDavClient
#   PURPOSE: CalDAV-клиент Яндекса: discovery календарей и CRUD событий через HTTP+XML.
#   INPUTS: { cfg: Config; timeout: float }
#   OUTPUTS: { CalDavClient }
#   SIDE_EFFECTS: сетевые запросы к caldav.yandex.ru
#   LINKS: cli.py, check_caldav, src/connectors/yandex.ts
# END_CONTRACT: CalDavClient
class CalDavClient:
    def __init__(self, cfg: Config, timeout: float | None = None) -> None:
        self.cfg = cfg
        self.base = cfg.caldav_url
        self.timeout = timeout if timeout is not None else timeout_from_env()
        token = base64.b64encode(f"{cfg.email}:{cfg.calendar_secret}".encode("utf-8")).decode("ascii")
        self.authorization = f"Basic {token}"
        self.context = ssl.create_default_context()
        self._calendars: list[dict[str, Any]] | None = None

    # START_METHOD_request
    # START_CONTRACT: request
    #   PURPOSE: Выполняет HTTP-запрос с Basic auth, Depth, редиректами и таймаутом.
    #   INPUTS: { method: str; url: str; body: str|None; headers: dict|None; depth: int|str|None }
    #   OUTPUTS: { tuple[int, dict, bytes] - статус, заголовки, тело }
    #   SIDE_EFFECTS: сетевой запрос
    # END_CONTRACT: request
    def request(
        self,
        method: str,
        url: str,
        body: str | bytes | None = None,
        headers: dict[str, str] | None = None,
        depth: int | str | None = None,
    ) -> tuple[int, dict[str, Any], bytes]:
        payload = body.encode("utf-8") if isinstance(body, str) else body
        current_url = url
        for _ in range(4):
            request = urllib.request.Request(current_url, data=payload, method=method)
            request.add_header("Authorization", self.authorization)
            request.add_header("User-Agent", USER_AGENT)
            request.add_header("Accept", "*/*")
            if depth is not None:
                request.add_header("Depth", str(depth))
            for key, value in (headers or {}).items():
                request.add_header(key, value)
            try:
                with urllib.request.urlopen(request, timeout=self.timeout, context=self.context) as response:
                    return response.status, dict(response.headers), response.read()
            except urllib.error.HTTPError as exc:
                location = exc.headers.get("Location") if exc.headers else None
                if exc.code in (301, 302, 303, 307, 308) and location:
                    current_url = urllib.parse.urljoin(current_url, location)
                    continue
                raw = exc.read() if exc.fp is not None else b""
                return exc.code, dict(exc.headers or {}), raw
            except (urllib.error.URLError, socket.timeout, TimeoutError, ssl.SSLError, OSError) as exc:
                reason = getattr(exc, "reason", exc)
                raise BridgeError(
                    "caldav_unreachable",
                    f"CalDAV недоступен ({self.base}): {reason}",
                    "проверьте сеть/прокси и доступность https://caldav.yandex.ru/",
                ) from exc
        raise BridgeError("caldav_redirect_loop", "CalDAV зациклил редиректы", current_url)

    # END_METHOD_request

    def _status_error(self, status: int, raw: bytes | str, operation: str) -> BridgeError:
        snippet = _snippet(raw)
        if status == 401:
            return BridgeError(
                "caldav_auth_failed",
                "CalDAV отклонил логин или пароль",
                "нужен пароль приложения и включённый доступ к Календарю; см. docs/yandex.md",
            )
        if status == 403:
            return BridgeError(
                "caldav_forbidden",
                "CalDAV запретил доступ (403)",
                "проверьте, что в Яндексе включён CalDAV и пароль приложения выдан для почты",
            )
        if status == 404:
            return BridgeError("caldav_not_found", f"{operation}: ресурс не найден (404)", snippet or None)
        if status == 409:
            return BridgeError("caldav_conflict", f"{operation}: конфликт состояния (409)", snippet or None)
        if status == 412:
            return BridgeError(
                "event_conflict",
                f"{operation}: событие уже изменено другим клиентом (412)",
                "перечитайте событие и повторите правку",
            )
        if status >= 500:
            return BridgeError("caldav_server_error", f"{operation}: ошибка сервера {status}", snippet or None)
        return BridgeError("caldav_error", f"{operation}: CalDAV ответил {status}", snippet or None)

    def _propfind(self, url: str, body: str, depth: int) -> list[dict[str, Any]]:
        status, _, raw = self.request(
            "PROPFIND", url, body, {"Content-Type": 'application/xml; charset="utf-8"'}, depth
        )
        if status != 207:
            raise self._status_error(status, raw, "PROPFIND")
        return parse_multistatus(raw)

    def _report(self, url: str, start: datetime, end: datetime) -> list[dict[str, Any]]:
        body = calendar_query_xml(start, end)
        status, _, raw = self.request(
            "REPORT", url, body, {"Content-Type": 'application/xml; charset="utf-8"'}, 1
        )
        if status == 207:
            return parse_multistatus(raw)
        if status in (400, 415, 501):
            # Часть серверов не любит REPORT: читаем все объекты календаря и фильтруем локально.
            return self._propfind(url, _PROPFIND_EVENTS, 1)
        raise self._status_error(status, raw, "REPORT")

    def _report_uid(self, url: str, uid: str) -> list[dict[str, Any]]:
        body = calendar_query_xml(uid=uid)
        status, _, raw = self.request(
            "REPORT", url, body, {"Content-Type": 'application/xml; charset="utf-8"'}, 1
        )
        if status == 207:
            return parse_multistatus(raw)
        if status in (400, 415, 501):
            return self._propfind(url, _PROPFIND_EVENTS, 1)
        raise self._status_error(status, raw, "REPORT")

    # START_METHOD_discover
    # START_CONTRACT: discover
    #   PURPOSE: Находит principal -> calendar-home -> календари; кеширует результат.
    #   INPUTS: { refresh: bool - сбросить кеш }
    #   OUTPUTS: { list[dict] - календари }
    #   SIDE_EFFECTS: 2-3 PROPFIND запроса
    # END_CONTRACT: discover
    def discover(self, refresh: bool = False) -> list[dict[str, Any]]:
        if self._calendars is not None and not refresh:
            return self._calendars
        principal = self._principal()
        home = self._calendar_home(principal)
        calendars: list[dict[str, Any]] = []
        try:
            calendars = calendars_from_responses(self._propfind(home, _PROPFIND_CALENDARS, 1), home)
        except BridgeError as exc:
            if exc.code not in ("caldav_not_found", "caldav_error", "caldav_forbidden"):
                raise
        if not calendars:
            calendars = calendars_from_responses(self._propfind(self.base, _PROPFIND_CALENDARS, 1), self.base)
        if not calendars:
            raise BridgeError(
                "caldav_no_calendars",
                "CalDAV не отдал ни одного календаря",
                "включите «Календарь» в настройках Яндекс ID и доступ по CalDAV; см. docs/yandex.md",
            )
        self._calendars = calendars
        return calendars

    # END_METHOD_discover

    def _principal(self) -> str:
        try:
            responses = self._propfind(self.base, _PROPFIND_PRINCIPAL, 0)
        except BridgeError as exc:
            if exc.code in ("caldav_not_found", "caldav_error"):
                return self.base
            raise
        for entry in responses:
            props = entry["props"]
            for tag in (_q(DAV, "current-user-principal"), _q(DAV, "principal-URL")):
                element = props.get(tag)
                if element is None:
                    continue
                href = _text(element.find(_q(DAV, "href")))
                if href:
                    return urllib.parse.urljoin(self.base, href)
        return self.base

    def _calendar_home(self, principal: str) -> str:
        try:
            responses = self._propfind(principal, _PROPFIND_HOME, 0)
        except BridgeError as exc:
            if exc.code in ("caldav_not_found", "caldav_error", "caldav_forbidden"):
                return principal
            raise
        for entry in responses:
            element = entry["props"].get(_q(CALDAV, "calendar-home-set"))
            if element is None:
                continue
            href = _text(element.find(_q(DAV, "href")))
            if href:
                return urllib.parse.urljoin(principal, href)
        return principal

    # START_METHOD_list_events
    # START_CONTRACT: list_events
    #   PURPOSE: Список событий за диапазон с фильтрацией и ограничением.
    #   INPUTS: { start: str; end: str; calendar: str|None; limit: int }
    #   OUTPUTS: { dict - from/to/calendars/events/truncated/warnings }
    #   SIDE_EFFECTS: REPORT/PROPFIND запросы
    # END_CONTRACT: list_events
    def list_events(
        self,
        start: str,
        end: str,
        calendar: str | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        range_start = _parse_range_datetime(start, "from")
        range_end = _parse_range_datetime(end, "to", exclusive_end=True)
        if range_end <= range_start:
            raise BridgeError("invalid_input", "to должен быть позже from")
        if limit < 0:
            raise BridgeError("invalid_input", "limit не может быть отрицательным")
        calendars = select_calendars(self.discover(), calendar)
        events: list[dict[str, Any]] = []
        warnings: list[str] = []
        for item in calendars:
            responses = self._report(item["href"], range_start, range_end)
            for entry in responses:
                data_element = entry["props"].get(_q(CALDAV, "calendar-data"))
                data = (data_element.text or "") if data_element is not None else ""
                if not data.strip():
                    continue
                etag = _text(entry["props"].get(_q(DAV, "getetag"))) or None
                try:
                    parsed = parse_calendar_data(data)
                except Exception as exc:  # один битый объект не должен ломать выдачу
                    warnings.append(f"{item['name']}: {type(exc).__name__}: {exc}")
                    continue
                for event in parsed:
                    if not event_in_range(event, range_start, range_end):
                        continue
                    event["calendar"] = item["name"]
                    event["href"] = urllib.parse.urljoin(item["href"], entry["href"])
                    event["etag"] = etag
                    events.append(event)
        def sort_key(event: dict[str, Any]) -> datetime:
            try:
                return _parse_dt_bound(str(event.get("start") or ""), bool(event.get("allDay")))
            except ValueError:
                return datetime.max.replace(tzinfo=timezone.utc)

        events.sort(key=sort_key)
        return {
            "from": range_start.isoformat(),
            "to": range_end.isoformat(),
            "calendars": [item["name"] for item in calendars],
            "events": events[:limit],
            "truncated": len(events) > limit,
            "warnings": warnings,
        }

    # END_METHOD_list_events

    # START_METHOD_create_event
    # START_CONTRACT: create_event
    #   PURPOSE: Создаёт VEVENT через PUT с If-None-Match: *.
    #   INPUTS: { summary, start, end, description, location, all_day, timezone, calendar, uid, sequence }
    #   OUTPUTS: { dict - uid/href/etag/calendar/sequence }
    #   SIDE_EFFECTS: создаёт событие в Яндекс.Календаре
    # END_CONTRACT: create_event
    def create_event(
        self,
        summary: str,
        start: str,
        end: str,
        description: str = "",
        location: str = "",
        all_day: bool = False,
        timezone_name: str | None = None,
        calendar: str | None = None,
        uid: str | None = None,
        sequence: int = 0,
    ) -> dict[str, Any]:
        target = pick_calendar(self.discover(), calendar)
        event_uid = (uid or "").strip() or f"{uuid.uuid4()}@workplace"
        ics = build_event_ics(
            event_uid, summary, start, end,
            description=description, location=location, all_day=all_day,
            timezone_name=timezone_name, sequence=sequence,
        )
        href = self._event_href(target["href"], event_uid)
        status, headers, raw = self.request(
            "PUT", href, ics,
            {
                "Content-Type": "text/calendar; charset=utf-8",
                "If-None-Match": "*",
            },
        )
        if status in (200, 201, 204):
            etag = _header(headers, "ETag") or self._etag_for(href)
            return {
                "uid": event_uid,
                "href": href,
                "etag": etag,
                "calendar": target["name"],
                "sequence": sequence,
            }
        if status in (409, 412):
            raise BridgeError(
                "event_exists",
                f"событие с UID {event_uid} уже существует",
                "укажите другой uid или используйте updateEvent",
            )
        raise self._status_error(status, raw, "PUT")

    # END_METHOD_create_event

    # START_METHOD_update_event
    # START_CONTRACT: update_event
    #   PURPOSE: Полностью заменяет VEVENT по UID или href, увеличивая SEQUENCE.
    #   INPUTS: { summary, start, end, description, location, all_day, timezone, calendar, uid, href, sequence }
    #   OUTPUTS: { dict - uid/href/etag/calendar/sequence }
    #   SIDE_EFFECTS: изменяет событие в Яндекс.Календаре
    # END_CONTRACT: update_event
    def update_event(
        self,
        summary: str,
        start: str,
        end: str,
        description: str = "",
        location: str = "",
        all_day: bool = False,
        timezone_name: str | None = None,
        calendar: str | None = None,
        uid: str | None = None,
        href: str | None = None,
        sequence: int | None = None,
    ) -> dict[str, Any]:
        target = pick_calendar(self.discover(), calendar)
        existing = self._find_event(target, uid=uid, href=href)
        event_uid = (uid or existing.get("uid") or "").strip()
        if not event_uid:
            raise BridgeError("invalid_input", "для updateEvent нужен uid или href существующего события")
        next_sequence = int(sequence) if sequence is not None else int(existing.get("sequence") or 0) + 1
        ics = build_event_ics(
            event_uid, summary, start, end,
            description=description, location=location, all_day=all_day,
            timezone_name=timezone_name, sequence=next_sequence,
            last_modified=datetime.now(timezone.utc),
        )
        headers = {
            "Content-Type": "text/calendar; charset=utf-8",
            "If-Match": existing.get("etag") or "*",
        }
        status, response_headers, raw = self.request("PUT", existing["href"], ics, headers)
        if status in (200, 201, 204):
            etag = _header(response_headers, "ETag") or self._etag_for(existing["href"]) or existing.get("etag")
            return {
                "uid": event_uid,
                "href": existing["href"],
                "etag": etag,
                "calendar": target["name"],
                "sequence": next_sequence,
            }
        if status == 404:
            raise BridgeError("event_not_found", f"событие не найдено: {existing['href']}")
        raise self._status_error(status, raw, "PUT")

    # END_METHOD_update_event

    # START_METHOD_delete_event
    # START_CONTRACT: delete_event
    #   PURPOSE: Удаляет событие по UID или href с If-Match.
    #   INPUTS: { uid: str|None; href: str|None; calendar: str|None }
    #   OUTPUTS: { dict - ok/uid/href }
    #   SIDE_EFFECTS: удаляет событие из Яндекс.Календаря
    # END_CONTRACT: delete_event
    def delete_event(
        self,
        uid: str | None = None,
        href: str | None = None,
        calendar: str | None = None,
    ) -> dict[str, Any]:
        target = pick_calendar(self.discover(), calendar)
        existing = self._find_event(target, uid=uid, href=href)
        headers = {"If-Match": existing["etag"]} if existing.get("etag") else {}
        status, _, raw = self.request("DELETE", existing["href"], None, headers)
        if status in (200, 202, 204):
            return {"ok": True, "uid": existing.get("uid") or uid or "", "href": existing["href"]}
        if status == 404:
            raise BridgeError("event_not_found", f"событие не найдено: {existing['href']}")
        raise self._status_error(status, raw, "DELETE")

    # END_METHOD_delete_event

    def _find_event(
        self,
        calendar: dict[str, Any],
        uid: str | None = None,
        href: str | None = None,
    ) -> dict[str, Any]:
        if not uid and not href:
            raise BridgeError("invalid_input", "нужен uid или href события")
        if href:
            status, headers, raw = self.request(
                "GET", href, None, {"Accept": "text/calendar"}
            )
            if status == 404:
                raise BridgeError("event_not_found", f"событие не найдено: {href}")
            if status != 200:
                raise self._status_error(status, raw, "GET")
            events = parse_calendar_data(raw.decode("utf-8", "replace"))
            first = events[0] if events else {}
            return {
                "href": href,
                "etag": _header(headers, "ETag"),
                "uid": first.get("uid") or uid or "",
                "sequence": int(first.get("sequence") or 0),
            }
        responses = self._report_uid(calendar["href"], str(uid))
        for entry in responses:
            data_element = entry["props"].get(_q(CALDAV, "calendar-data"))
            data = (data_element.text or "") if data_element is not None else ""
            if not data.strip():
                continue
            for event in parse_calendar_data(data):
                if event.get("uid") != uid:
                    continue
                return {
                    "href": urllib.parse.urljoin(calendar["href"], entry["href"]),
                    "etag": _text(entry["props"].get(_q(DAV, "getetag"))) or None,
                    "uid": event.get("uid"),
                    "sequence": int(event.get("sequence") or 0),
                }
        raise BridgeError("event_not_found", f"событие с UID {uid} не найдено", "проверьте uid и выбранный календарь")

    @staticmethod
    def _event_href(calendar_href: str, uid: str) -> str:
        base = calendar_href if calendar_href.endswith("/") else calendar_href + "/"
        return urllib.parse.urljoin(base, urllib.parse.quote(uid, safe="-_.~") + ".ics")

    def _etag_for(self, href: str) -> str | None:
        try:
            responses = self._propfind(href, _PROPFIND_ETAG, 0)
        except BridgeError:
            return None
        for entry in responses:
            etag = _text(entry["props"].get(_q(DAV, "getetag")))
            if etag:
                return etag
        return None


# END_CLASS_CalDavClient


# START_METHOD_check_caldav
# START_CONTRACT: check_caldav
#   PURPOSE: Проверяет аутентификацию CalDAV и перечисляет доступные календари.
#   INPUTS: { cfg: Config; timeout: float|None }
#   OUTPUTS: { dict - ok/url/calendars/detail }
#   SIDE_EFFECTS: сетевые PROPFIND
# END_CONTRACT: check_caldav
def check_caldav(cfg: Config, timeout: float | None = None) -> dict[str, Any]:
    client = CalDavClient(cfg, timeout)
    calendars = client.discover(refresh=True)
    return {
        "url": cfg.caldav_url,
        "calendars": [
            {"name": item["name"], "href": item["href"], "components": item["components"]}
            for item in calendars
        ],
        "detail": "вход выполнен, календарей: "
        + str(len(calendars))
        + " ("
        + ", ".join(item["name"] for item in calendars)
        + ")",
    }


# END_METHOD_check_caldav
