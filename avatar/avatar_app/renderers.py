"""Рендереры аватара: photo (без ключей) и simli (реальный липсинк).

Simli-схема (проверено по docs.simli.com, ноябрь 2026):
  1. Сервер: POST https://api.simli.ai/compose/token
     header: x-simli-api-key
     body:   {faceId, apiVersion: "v2", audioInputFormat: "pcm16", ...}
     ответ:  {session_token}  (живёт 5 минут)
  2. Браузер: new SimliClient(session_token, videoEl, audioEl) → start()
  3. Аудио: sendAudioData(PCM16, 16 кГц, моно, куски ~6000 байт)
"""
from __future__ import annotations

import httpx

from .config import Settings

SIMLI_BASE = "https://api.simli.ai"


class RendererError(RuntimeError):
    pass


class PhotoRenderer:
    """Статичное фото + голос. Работает без ключей и без GPU."""

    mode = "photo"
    needs_browser_avatar = False

    async def prepare(self) -> dict:
        return {"mode": "photo"}

    async def session_payload(self) -> dict:
        return {}


class SimliRenderer:
    """Липсинк по фото: Simli рендерит видео из нашего PCM-аудио."""

    mode = "simli"
    needs_browser_avatar = True

    def __init__(self, settings: Settings):
        self.s = settings

    async def prepare(self) -> dict:
        if not self.s.simli_key:
            raise RendererError("SIMLI_API_KEY не задан в .env")
        if not (self.s.simli_face_id or "").strip():
            raise RendererError(
                "SIMLI_FACE_ID не задан. Создайте аватар из фото на app.simli.com "
                "(Create avatar → загрузка фото, Trinity-2 ~4 часа) и впишите его ID в .env. "
                "Для быстрого теста можно взять готовый face id из Default Faces."
            )
        return {"mode": "simli", "face_id": self.s.simli_face_id}

    async def start_session(self) -> dict:
        """Минтит session_token на нашем сервере — ключ в браузер не уходит."""
        payload = {
            "faceId": self.s.simli_face_id,
            "apiVersion": "v2",
            "audioInputFormat": "pcm16",
            "handleSilence": True,          # дозаполняет паузы, видео не замирает
            "maxSessionLength": 1800,
            "maxIdleTime": 120,             # быстрее освобождаем слот при зависшей вкладке
            "streaming_width": self.s.simli_width,
            "streaming_height": self.s.simli_height,
        }
        headers = {"x-simli-api-key": self.s.simli_key}
        try:
            async with httpx.AsyncClient(timeout=30) as c:
                r = await c.post(f"{SIMLI_BASE}/compose/token", json=payload, headers=headers)
        except Exception as exc:  # noqa: BLE001
            raise RendererError(f"нет связи с api.simli.ai: {exc}") from exc

        if r.status_code >= 300:
            detail = r.text[:300]
            raise RendererError(f"simli token failed {r.status_code}: {detail}")
        data = r.json()
        token = data.get("session_token")
        if not token or str(token).startswith("FAIL"):
            raise RendererError(f"simli вернул FAIL-токен: {data.get('detail') or data}")
        return {
            "session_token": token,
            "face_id": self.s.simli_face_id,
            "width": self.s.simli_width,
            "height": self.s.simli_height,
        }


def build_renderer(settings: Settings):
    if settings.renderer == "simli":
        return SimliRenderer(settings)
    return PhotoRenderer()
