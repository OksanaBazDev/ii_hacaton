"""Голосовые движки: demo (edge-tts, без клона) и elevenlabs (клон из видео)."""
from __future__ import annotations

import asyncio
import subprocess
from pathlib import Path

import httpx

from . import media
from .config import Settings

ELEVEN_BASE = "https://api.elevenlabs.io/v1"
FISH_BASE = "https://api.fish.audio"


class VoiceError(RuntimeError):
    pass


class VoiceEngine:
    name = "base"

    async def synth(self, text: str, out_wav: Path) -> Path:
        raise NotImplementedError

    async def ensure_ready(self) -> None:
        return None


class EdgeVoice(VoiceEngine):
    """Бесплатный русский нейроголос Microsoft. Клонирования нет — только тембр из списка."""

    name = "demo:edge"

    def __init__(self, voice: str):
        self.voice = voice

    async def synth(self, text: str, out_wav: Path) -> Path:
        import edge_tts

        out_wav.parent.mkdir(parents=True, exist_ok=True)
        mp3 = out_wav.with_suffix(".mp3")
        communicate = edge_tts.Communicate(text, self.voice, rate="+0%")
        await communicate.save(str(mp3))
        media.to_wav(mp3, out_wav, sr=24000, mono=True)
        mp3.unlink(missing_ok=True)
        return out_wav


class SapiVoice(VoiceEngine):
    """Аварийный офлайн-голос Windows (робот). Используется, если нет сети для edge-tts."""

    name = "demo:sapi"

    async def synth(self, text: str, out_wav: Path) -> Path:
        out_wav.parent.mkdir(parents=True, exist_ok=True)
        wav_tmp = out_wav.with_name(out_wav.stem + "_sapi.wav")
        safe = text.replace("'", "''")
        ps = (
            "Add-Type -AssemblyName System.Speech; "
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
            f"$s.SetOutputToWaveFile('{wav_tmp}'); "
            f"$s.Speak('{safe}'); "
            "$s.Dispose()"
        )
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True)
        if not wav_tmp.exists():
            raise VoiceError("SAPI не смог синтезировать речь")
        media.to_wav(wav_tmp, out_wav, sr=24000, mono=True)
        wav_tmp.unlink(missing_ok=True)
        return out_wav


class ElevenVoice(VoiceEngine):
    """Клон голоса из видео через ElevenLabs Instant Voice Cloning."""

    name = "elevenlabs"

    def __init__(self, settings: Settings):
        self.s = settings
        self.voice_id = settings.eleven_voice_id or ""
        self._ready = False

    def _headers(self) -> dict:
        return {"xi-api-key": self.s.eleven_key}

    async def ensure_ready(self) -> None:
        if self._ready:
            return
        if not self.s.eleven_key:
            raise VoiceError("ELEVENLABS_API_KEY не задан в .env")

        cache = self.s.cache_dir / "eleven_voice_id.txt"
        if not self.voice_id and cache.exists():
            self.voice_id = cache.read_text(encoding="utf-8").strip()

        if not self.voice_id:
            if not self.s.voice_sample.exists():
                media.extract_voice_sample(self.s.video_path, self.s.voice_sample)
            async with httpx.AsyncClient(timeout=180) as c:
                with open(self.s.voice_sample, "rb") as f:
                    r = await c.post(
                        f"{ELEVEN_BASE}/voices/add",
                        headers=self._headers(),
                        data={"name": "avatar-voice", "remove_background_noise": "true"},
                        files={"files": ("sample.wav", f, "audio/wav")},
                    )
            if r.status_code >= 300:
                raise VoiceError(f"clone failed {r.status_code}: {r.text[:300]}")
            self.voice_id = r.json()["voice_id"]
            cache.write_text(self.voice_id, encoding="utf-8")

        self._ready = True

    async def synth(self, text: str, out_wav: Path) -> Path:
        await self.ensure_ready()
        out_wav.parent.mkdir(parents=True, exist_ok=True)
        mp3 = out_wav.with_suffix(".mp3")
        payload = {
            "text": text,
            "model_id": self.s.eleven_model,
            "voice_settings": {
                "stability": 0.45,
                "similarity_boost": 0.8,
                "style": 0.15,
                "use_speaker_boost": True,
            },
        }
        async with httpx.AsyncClient(timeout=120) as c:
            async with c.stream(
                "POST",
                f"{ELEVEN_BASE}/text-to-speech/{self.voice_id}/stream",
                headers={**self._headers(), "accept": "audio/mpeg"},
                json=payload,
            ) as r:
                if r.status_code >= 300:
                    body = await r.aread()
                    raise VoiceError(f"tts failed {r.status_code}: {body[:300]!r}")
                with open(mp3, "wb") as f:
                    async for chunk in r.aiter_bytes():
                        f.write(chunk)
        media.to_wav(mp3, out_wav, sr=24000, mono=True)
        mp3.unlink(missing_ok=True)
        return out_wav


class PiperVoice(VoiceEngine):
    """Локальный нейроголос Piper: без регистрации, без интернета, RTF ≈ 0.15 на CPU.

    Клонирования нет — только предобученные голоса (ru_RU-irina, ru_RU-dmitri и др.),
    зато качество заметно выше SAPI и работает офлайн.
    """

    name = "local:piper"
    _cache: dict[str, object] = {}

    def __init__(self, model_path: str | Path):
        self.path = Path(model_path)

    def _load(self):
        from piper import PiperVoice as _PV

        key = str(self.path)
        voice = self._cache.get(key)
        if voice is None:
            if not self.path.exists():
                raise VoiceError(f"нет модели Piper: {self.path}")
            voice = _PV.load(key)
            self._cache[key] = voice
        return voice

    async def synth(self, text: str, out_wav: Path) -> Path:
        out_wav.parent.mkdir(parents=True, exist_ok=True)

        def _run() -> None:
            import wave

            voice = self._load()
            tmp = out_wav.with_name(out_wav.stem + "_piper.wav")
            with wave.open(str(tmp), "wb") as w:
                voice.synthesize_wav(text, w)
            media.to_wav(tmp, out_wav, sr=24000, mono=True)
            tmp.unlink(missing_ok=True)

        await asyncio.to_thread(_run)
        return out_wav


class FishVoice(VoiceEngine):
    """Клон голоса через Fish Audio.

    Бесплатный аккаунт + модель `s2.1-pro-free` позволяют клонировать голос
    без оплаты. Один раз создаём persistent-модель из data/voice_sample.wav
    (ASR-транскрипт Fish делает сам), дальше синтез идёт по reference_id.
    """

    name = "fish"

    def __init__(self, settings: Settings):
        self.s = settings
        self.reference_id = settings.fish_reference_id or ""
        self._ready = False

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.s.fish_key}", "model": self.s.fish_model}

    async def ensure_ready(self) -> None:
        if self._ready:
            return
        if not self.s.fish_key:
            raise VoiceError("FISH_API_KEY не задан в .env (ключ бесплатный: fish.audio → Developers)")

        cache = self.s.cache_dir / "fish_model_id.txt"
        if not self.reference_id and cache.exists():
            self.reference_id = cache.read_text(encoding="utf-8").strip()

        if not self.reference_id:
            if not self.s.voice_sample.exists():
                media.extract_voice_sample(self.s.video_path, self.s.voice_sample)
            data = {
                "type": "tts",
                "title": "avatar-voice",
                "train_mode": "fast",
                "visibility": "private",
                "enhance_audio_quality": "true",
            }
            async with httpx.AsyncClient(timeout=300) as c:
                with open(self.s.voice_sample, "rb") as f:
                    r = await c.post(
                        f"{FISH_BASE}/model",
                        headers=self._headers(),
                        data=data,
                        files={"voices": ("sample.wav", f, "audio/wav")},
                    )
            if r.status_code >= 300:
                raise VoiceError(
                    "Fish не даёт создать модель через API на бесплатном аккаунте "
                    f"({r.status_code}: {r.text[:160]}). Создайте голос в веб-кабинете "
                    "fish.audio (upload data/voice_sample.wav) и впишите его id в FISH_REFERENCE_ID."
                )
            payload = r.json()
            self.reference_id = payload.get("_id") or payload.get("id") or ""
            if not self.reference_id:
                raise VoiceError(f"fish не вернул id модели: {str(payload)[:300]}")
            cache.write_text(self.reference_id, encoding="utf-8")

        self._ready = True

    async def synth(self, text: str, out_wav: Path) -> Path:
        await self.ensure_ready()
        out_wav.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "text": text,
            "reference_id": self.reference_id,
            "format": "wav",
            "latency": "normal",
            "normalize": True,
        }
        async with httpx.AsyncClient(timeout=120) as c:
            r = await c.post(
                f"{FISH_BASE}/v1/tts",
                headers={**self._headers(), "Content-Type": "application/json"},
                json=payload,
            )
        if r.status_code >= 300:
            raise VoiceError(f"fish tts failed {r.status_code}: {r.text[:300]}")

        body = r.content
        raw = out_wav.with_name(out_wav.stem + "_fish.bin")
        raw.write_bytes(body)
        media.to_wav(raw, out_wav, sr=24000, mono=True)
        raw.unlink(missing_ok=True)
        return out_wav

    async def stream(self, text: str, sample_rate: int = 16000):
        """Стриминг PCM16 16 кГц через WebSocket: первый звук ~0.7 с вместо ~4 с."""
        await self.ensure_ready()
        import msgpack
        import websockets

        url = "wss://api.fish.audio/v1/tts/live"
        async with websockets.connect(
            url,
            additional_headers={"Authorization": f"Bearer {self.s.fish_key}", "model": self.s.fish_model},
            max_size=None,
            open_timeout=20,
        ) as ws:
            await ws.send(msgpack.packb({
                "event": "start",
                "request": {
                    "text": "",
                    "format": "pcm",
                    "sample_rate": sample_rate,
                    "reference_id": self.reference_id,
                    "latency": "low",
                    "chunk_length": 100,
                    "normalize": True,
                },
            }, use_bin_type=True))
            await ws.send(msgpack.packb({"event": "text", "text": text}, use_bin_type=True))
            await ws.send(msgpack.packb({"event": "flush"}, use_bin_type=True))
            await ws.send(msgpack.packb({"event": "stop"}, use_bin_type=True))

            async for raw in ws:
                try:
                    msg = msgpack.unpackb(raw, raw=False)
                except Exception:  # noqa: BLE001
                    continue
                if msg.get("event") == "audio":
                    audio = msg.get("audio") or b""
                    if audio:
                        yield audio
                elif msg.get("event") == "finish":
                    if msg.get("reason") == "error":
                        raise VoiceError("fish stream вернул finish/error")
                    break


def build_voice(settings: Settings) -> VoiceEngine:
    if settings.voice_engine == "elevenlabs":
        return ElevenVoice(settings)
    if settings.voice_engine == "fish":
        return FishVoice(settings)
    if settings.voice_engine == "piper":
        return PiperVoice(settings.piper_model)
    return EdgeVoice(settings.edge_voice)


def _valid(path: Path) -> bool:
    """Отсекаем пустой/тихий результат: 78-байтный WAV — это не речь."""
    try:
        import numpy as np

        data, sr = media.read_wav(path)
        if sr == 0 or len(data) / sr < 0.25:
            return False
        return float(np.sqrt((data ** 2).mean())) > 0.004
    except Exception:  # noqa: BLE001
        return False


async def synth_with_fallback(engine: VoiceEngine, text: str, out_wav: Path) -> tuple[Path, str]:
    """Пробует движки по очереди и проверяет, что получилась настоящая речь."""
    candidates: list[VoiceEngine] = [engine]
    if not isinstance(engine, SapiVoice):
        candidates.append(SapiVoice())

    errors: list[str] = []
    for candidate in candidates:
        try:
            path = await candidate.synth(text, out_wav)
            if _valid(path):
                if candidate is not engine:
                    print(f"[voice] fallback → {candidate.name}")
                return path, candidate.name
            errors.append(f"{candidate.name}: пустой звук")
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{candidate.name}: {exc}")

    raise VoiceError("ни один голосовой движок не сработал → " + "; ".join(errors)[:400])
