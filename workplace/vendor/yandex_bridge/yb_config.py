# FILE: workplace/vendor/yandex_bridge/yb_config.py
# VERSION: 1.0.0
# START_MODULE_CONTRACT
#   PURPOSE: Читает и проверяет настройки Яндекс.Почты и Яндекс.Календаря из переменных окружения.
#   SCOPE: значения по умолчанию, обязательные креды, разбор портов, маскирование секретов.
#   DEPENDS: stdlib (os, dataclasses)
#   LINKS: docs/yandex.md, src/connectors/yandex.ts
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   BridgeError - доменная ошибка моста с кодом и подсказкой
#   Config - проверенная конфигурация подключения
#   load_config - загрузка конфигурации из env (с проверкой обязательных полей)
#   mask_email - маскирование адреса для вывода
#   redact_secret - удаление пароля из текста ошибки
#   timeout_from_env - таймаут сетевых операций
# END_MODULE_MAP
"""Конфигурация моста Яндекс.Почты и Яндекс.Календаря.

Пароль приложения читается только из переменных окружения и никогда не попадает
в argv, stdout или текст ошибок: это осознанное свойство коннектора.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Mapping

DEFAULT_IMAP_HOST = "imap.yandex.ru"
DEFAULT_IMAP_PORT = 993
DEFAULT_SMTP_HOST = "smtp.yandex.ru"
DEFAULT_SMTP_PORT = 465
DEFAULT_CALDAV_URL = "https://caldav.yandex.ru/"


# START_CLASS_BridgeError
# START_CONTRACT: BridgeError
#   PURPOSE: Единая ошибка моста: стабильный код, человеческое сообщение и подсказка.
#   INPUTS: { code: str - машинный код; message: str - сообщение; hint: str|None - что делать }
#   OUTPUTS: { BridgeError - исключение с to_dict() }
#   SIDE_EFFECTS: нет
#   LINKS: cli.py (преобразование в JSON-конверт), src/connectors/yandex.ts (YandexError)
# END_CONTRACT: BridgeError
class BridgeError(Exception):
    def __init__(self, code: str, message: str, hint: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint

    def to_dict(self) -> dict[str, str]:
        payload = {"code": self.code, "message": redact_secret(self.message)}
        if self.hint:
            payload["hint"] = redact_secret(self.hint)
        return payload


# END_CLASS_BridgeError


# START_CLASS_Config
# START_CONTRACT: Config
#   PURPOSE: Неизменяемый снимок проверенных настроек подключения.
#   INPUTS: { email, password, imap_host, imap_port, smtp_host, smtp_port, caldav_url }
#   OUTPUTS: { Config - dataclass }
#   SIDE_EFFECTS: нет
#   LINKS: load_config
# END_CONTRACT: Config
@dataclass(frozen=True)
class Config:
    email: str
    password: str
    imap_host: str = DEFAULT_IMAP_HOST
    imap_port: int = DEFAULT_IMAP_PORT
    smtp_host: str = DEFAULT_SMTP_HOST
    smtp_port: int = DEFAULT_SMTP_PORT
    caldav_url: str = DEFAULT_CALDAV_URL
    # Яндекс умеет выдавать отдельные пароли приложений для Почты и Календаря.
    caldav_password: str | None = None

    @property
    def calendar_secret(self) -> str:
        return self.caldav_password or self.password


# END_CLASS_Config


# START_METHOD_load_config
# START_CONTRACT: load_config
#   PURPOSE: Собирает Config из env; при require=True требует YANDEX_EMAIL и YANDEX_APP_PASSWORD.
#   INPUTS: { env: Mapping|None - источник; require: bool - падать ли на пустых кредах }
#   OUTPUTS: { Config|None - проверенная конфигурация }
#   SIDE_EFFECTS: нет
#   LINKS: yb_mail.py, yb_caldav.py, cli.py
# END_CONTRACT: load_config
def load_config(env: Mapping[str, str] | None = None, require: bool = True) -> Config | None:
    source = os.environ if env is None else env
    email = str(source.get("YANDEX_EMAIL") or "").strip()
    password = _normalize_password(source.get("YANDEX_APP_PASSWORD") or "")
    missing = []
    if not email:
        missing.append("YANDEX_EMAIL")
    if not password:
        missing.append("YANDEX_APP_PASSWORD")
    if missing:
        if not require:
            return None
        raise BridgeError(
            "config_missing",
            "не заданы переменные окружения: " + ", ".join(missing),
            "укажите полный адрес в YANDEX_EMAIL и пароль приложения в YANDEX_APP_PASSWORD; см. docs/yandex.md",
        )
    if "@" not in email or email.startswith("@") or email.endswith("@"):
        raise BridgeError(
            "config_invalid",
            "YANDEX_EMAIL должен быть полным адресом вида user@yandex.ru",
            "логин IMAP/SMTP/CalDAV у Яндекса — полный адрес почты",
        )

    return Config(
        email=email,
        password=password,
        imap_host=str(source.get("YANDEX_IMAP_HOST") or DEFAULT_IMAP_HOST).strip(),
        imap_port=_parse_port(source.get("YANDEX_IMAP_PORT"), DEFAULT_IMAP_PORT, "YANDEX_IMAP_PORT"),
        smtp_host=str(source.get("YANDEX_SMTP_HOST") or DEFAULT_SMTP_HOST).strip(),
        smtp_port=_parse_port(source.get("YANDEX_SMTP_PORT"), DEFAULT_SMTP_PORT, "YANDEX_SMTP_PORT"),
        caldav_url=_ensure_trailing_slash(str(source.get("YANDEX_CALDAV_URL") or DEFAULT_CALDAV_URL).strip()),
        caldav_password=_normalize_password(source.get("YANDEX_CALDAV_PASSWORD") or "") or None,
    )


# END_METHOD_load_config


# START_METHOD_mask_email
# START_CONTRACT: mask_email
#   PURPOSE: Маскирует локальную часть адреса для вывода в лог/консоль.
#   INPUTS: { email: str - адрес }
#   OUTPUTS: { str - вид i***@yandex.ru }
#   SIDE_EFFECTS: нет
# END_CONTRACT: mask_email
def mask_email(email: str) -> str:
    if not email or "@" not in email:
        return "***"
    local, _, domain = email.partition("@")
    return f"{local[:1]}***@{domain}"


# END_METHOD_mask_email


# START_METHOD_redact_secret
# START_CONTRACT: redact_secret
#   PURPOSE: Вырезает пароль приложения из произвольного текста (сообщения, hint, stderr).
#   INPUTS: { text: str - исходный текст; secret: str|None - пароль (по умолчанию из env) }
#   OUTPUTS: { str - текст без секрета }
#   SIDE_EFFECTS: нет
# END_CONTRACT: redact_secret
def redact_secret(text: str, secret: str | None = None) -> str:
    if secret is not None:
        value = _normalize_password(secret)
        return text.replace(value, "***") if len(value) >= 4 and value in text else text
    for name in ("YANDEX_APP_PASSWORD", "YANDEX_CALDAV_PASSWORD"):
        value = _normalize_password(os.environ.get(name, ""))
        if len(value) >= 4 and value in text:
            text = text.replace(value, "***")
    return text


# END_METHOD_redact_secret


# START_METHOD_timeout_from_env
# START_CONTRACT: timeout_from_env
#   PURPOSE: Таймаут сетевых операций из YANDEX_TIMEOUT (секунды) с безопасным дефолтом.
#   INPUTS: { env: Mapping|None - источник; default: float - значение по умолчанию }
#   OUTPUTS: { float - таймаут в секундах }
#   SIDE_EFFECTS: нет
# END_CONTRACT: timeout_from_env
def timeout_from_env(env: Mapping[str, str] | None = None, default: float = 30.0) -> float:
    source = os.environ if env is None else env
    raw = str(source.get("YANDEX_TIMEOUT") or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise BridgeError("config_invalid", "YANDEX_TIMEOUT должен быть числом секунд")
    if value <= 0 or value > 600:
        raise BridgeError("config_invalid", "YANDEX_TIMEOUT должен быть в диапазоне 1..600 секунд")
    return value


# END_METHOD_timeout_from_env


# START_BLOCK_INTERNAL_HELPERS
def _normalize_password(value: str) -> str:
    """Пароли приложений Яндекса иногда копируют с пробелами — убираем все пробельные символы."""
    return "".join(str(value).split())


def _parse_port(raw: object, default: int, name: str) -> int:
    text = str(raw).strip() if raw is not None else ""
    if not text:
        return default
    try:
        port = int(text)
    except ValueError:
        raise BridgeError("config_invalid", f"{name}: ожидается число, получено {text!r}")
    if not 1 <= port <= 65535:
        raise BridgeError("config_invalid", f"{name}: порт вне диапазона 1..65535")
    return port


def _ensure_trailing_slash(url: str) -> str:
    return url if url.endswith("/") else url + "/"


# END_BLOCK_INTERNAL_HELPERS
