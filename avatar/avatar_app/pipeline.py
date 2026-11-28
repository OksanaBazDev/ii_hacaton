"""Пайплайн: текст → предложения → голос → медиафайлы → события в браузер."""
from __future__ import annotations

import asyncio
import re
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from . import media
from .config import Settings
from .renderers import PhotoRenderer, build_renderer
from .voices import VoiceEngine, build_voice, synth_with_fallback

SENT_SPLIT = re.compile(r"(?<=[.!?…])\s+")


def split_text(text: str, max_len: int = 220, min_len: int = 60) -> list[str]:
    """Режем на фразы, но короткие склеиваем: каждое обращение к TTS стоит ~1.4 с
    на рукопожатие, поэтому «Привет!» ×10 выгоднее отдать одним блоком."""
    text = " ".join(text.split())
    if not text:
        return []
    parts = [p for p in SENT_SPLIT.split(text) if p.strip()]
    out: list[str] = []
    for p in parts:
        if len(p) <= max_len:
            out.append(p.strip())
            continue
        # длинное предложение режем по запятым/точкам с запятой
        buf = ""
        for chunk in re.split(r"(?<=[,;:])\s+", p):
            if len(buf) + len(chunk) + 1 <= max_len:
                buf = f"{buf} {chunk}".strip()
            else:
                if buf:
                    out.append(buf)
                buf = chunk
        if buf:
            out.append(buf)

    # склейка слишком коротких фрагментов
    merged: list[str] = []
    for p in out:
        if not merged:
            merged.append(p)
            continue
        cand = f"{merged[-1]} {p}"
        if len(cand) <= max_len:
            merged[-1] = cand
        elif len(merged[-1]) < min_len and len(cand) <= int(max_len * 1.5):
            merged[-1] = cand
        else:
            merged.append(p)
    return merged


@dataclass
class Utterance:
    id: str
    text: str
    audio_url: str
    pcm_url: str | None
    duration: float
    voice: str


@dataclass
class State:
    status: str = "idle"          # idle | speaking | preparing | error
    last_error: str = ""
    current: Utterance | None = None
    history: list[dict] = field(default_factory=list)


class Pipeline:
    def __init__(self, settings: Settings):
        self.s = settings
        self.voice: VoiceEngine = build_voice(settings)
        self.renderer = build_renderer(settings)
        self.state = State()
        self._subs: set[asyncio.Queue] = set()
        self._task: asyncio.Task | None = None
        self._ready = False
        self._lock = asyncio.Lock()
        self.effective_voice = self.voice.name

    # ── события ─────────────────────────────────────────────────────────────
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=200)
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subs.discard(q)

    def _emit(self, event: dict) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass

    def _set(self, **kw) -> None:
        for k, v in kw.items():
            setattr(self.state, k, v)
        self._emit({"type": "state", "state": self.snapshot()})

    def snapshot(self) -> dict:
        return {
            "status": self.state.status,
            "error": self.state.last_error,
            "voice": self.effective_voice,
            "renderer": self.renderer.mode,
            "photo_url": "/media/avatar_16x9.png",
            "current": self.state.current.text if self.state.current else None,
            "audio": self.state.current.audio_url if self.state.current else None,
        }

    # ── подготовка ──────────────────────────────────────────────────────────
    async def prepare(self) -> dict:
        if self._ready:
            return self.snapshot()
        self._set(status="preparing")
        s = self.s

        if not s.photo_path.exists():
            raise FileNotFoundError(f"нет фото: {s.photo_path}")
        media.prepare_photo(s.photo_path, s.prepared_photo, s.prepared_photo_square)

        if not s.voice_sample.exists():
            if not s.video_path.exists():
                raise FileNotFoundError(f"нет видео с голосом: {s.video_path}")
            media.extract_voice_sample(s.video_path, s.voice_sample, seconds=30)

        try:
            await self.voice.ensure_ready()
        except Exception as exc:  # noqa: BLE001
            self.state.last_error = f"voice: {exc}"

        try:
            await self.renderer.prepare()
        except Exception as exc:  # noqa: BLE001
            self.state.last_error = f"renderer: {exc}"

        self._ready = True
        self._set(status="idle")
        return self.snapshot()

    # ── речь ────────────────────────────────────────────────────────────────
    async def speak(self, text: str, interrupt: bool = True) -> dict:
        if not self._ready:
            await self.prepare()
        sentences = split_text(text)
        if not sentences:
            return {"ok": False, "reason": "empty text"}

        async with self._lock:
            if interrupt and self._task and not self._task.done():
                self._task.cancel()
            self._task = asyncio.create_task(self._run(sentences))
        return {"ok": True, "sentences": len(sentences)}

    def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
        self._set(status="idle", current=None)
        self._emit({"type": "stop"})

    async def _run(self, sentences: list[str]) -> None:
        try:
            self._set(status="speaking", last_error="")
            for i, sent in enumerate(sentences):
                uid = uuid.uuid4().hex[:10]
                if hasattr(self.voice, "stream"):
                    await self._run_streaming(uid, sent, i, len(sentences))
                    continue

                wav = self.s.media_dir / f"{uid}.wav"
                path, voice_name = await synth_with_fallback(self.voice, sent, wav)
                self.effective_voice = voice_name
                pcm = media.wav_to_pcm16(path, sr=16000)
                dur = media.media_len(path)
                utt = Utterance(
                    id=uid,
                    text=sent,
                    audio_url=f"/media/{path.name}",
                    pcm_url=f"/media/{pcm.name}",
                    duration=dur,
                    voice=voice_name,
                )
                self.state.current = utt
                self._emit(
                    {
                        "type": "utterance",
                        "id": utt.id,
                        "text": utt.text,
                        "audio": utt.audio_url,
                        "pcm": utt.pcm_url,
                        "duration": round(dur, 3),
                        "voice": utt.voice,
                        "index": i,
                        "total": len(sentences),
                    }
                )
                self.state.history.append({"text": sent, "duration": round(dur, 3), "voice": voice_name})
                # ждём, пока браузер проиграет фразу (небольшой запас на сеть)
                await asyncio.sleep(dur + 0.12)
        except asyncio.CancelledError:
            self._emit({"type": "stop"})
        except Exception as exc:  # noqa: BLE001
            self._set(status="error", last_error=str(exc)[:400])
            self._emit({"type": "error", "message": str(exc)[:400]})
            return
        finally:
            if self.state.status == "speaking":
                self.state.current = None
                self._set(status="idle")
                self._emit({"type": "turn_end", "at": time.time()})

    async def _run_streaming(self, uid: str, sent: str, index: int, total: int) -> None:
        """Стриминг: чанки уходят в браузер/Simli по мере генерации (первый звук ~0.7 с)."""
        import base64

        self.effective_voice = "fish:stream"
        self._emit(
            {
                "type": "utterance_start",
                "id": uid,
                "text": sent,
                "voice": "fish:stream",
                "index": index,
                "total": total,
            }
        )
        buf = bytearray()
        async for chunk in self.voice.stream(sent):  # type: ignore[attr-defined]
            buf += chunk
            self._emit({"type": "pcm", "id": uid, "data": base64.b64encode(chunk).decode()})

        dur = len(buf) / 2 / 16000
        wav = media.pcm16_to_wav(bytes(buf), self.s.media_dir / f"{uid}.wav", 16000)
        utt = Utterance(
            id=uid,
            text=sent,
            audio_url=f"/media/{wav.name}",
            pcm_url=None,
            duration=dur,
            voice="fish:stream",
        )
        self.state.current = utt
        self.state.history.append({"text": sent, "duration": round(dur, 3), "voice": "fish:stream"})
        self._emit(
            {
                "type": "utterance_end",
                "id": uid,
                "text": sent,
                "audio": utt.audio_url,
                "duration": round(dur, 3),
            }
        )
