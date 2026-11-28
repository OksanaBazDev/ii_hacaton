from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent


def _env(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


@dataclass
class Settings:
    assets_dir: Path = field(default_factory=lambda: Path(_env("ASSETS_DIR", str(ROOT))))
    data_dir: Path = field(default_factory=lambda: Path(_env("DATA_DIR", str(ROOT / "data"))))
    photo_name: str = field(default_factory=lambda: _env("PHOTO_NAME", "photo.png"))
    video_name: str = field(default_factory=lambda: _env("VIDEO_NAME", "video.mp4"))

    voice_engine: str = field(default_factory=lambda: _env("VOICE_ENGINE", "demo").lower())
    edge_voice: str = field(default_factory=lambda: _env("EDGE_VOICE", "ru-RU-DmitryNeural"))
    piper_model: str = field(default_factory=lambda: _env("PIPER_MODEL", "data/piper/ru_RU-irina-medium.onnx"))
    eleven_key: str = field(default_factory=lambda: _env("ELEVENLABS_API_KEY"))
    eleven_model: str = field(default_factory=lambda: _env("ELEVENLABS_MODEL", "eleven_flash_v2_5"))
    eleven_voice_id: str = field(default_factory=lambda: _env("ELEVENLABS_VOICE_ID"))

    fish_key: str = field(default_factory=lambda: _env("FISH_API_KEY"))
    fish_model: str = field(default_factory=lambda: _env("FISH_MODEL", "s2.1-pro-free"))
    fish_reference_id: str = field(default_factory=lambda: _env("FISH_REFERENCE_ID"))

    renderer: str = field(default_factory=lambda: _env("RENDERER", "photo").lower())
    simli_key: str = field(default_factory=lambda: _env("SIMLI_API_KEY"))
    simli_face_id: str = field(default_factory=lambda: _env("SIMLI_FACE_ID"))
    simli_width: int = field(default_factory=lambda: int(_env("SIMLI_WIDTH", "1024")))
    simli_height: int = field(default_factory=lambda: int(_env("SIMLI_HEIGHT", "576")))

    host: str = field(default_factory=lambda: _env("HOST", "127.0.0.1"))
    port: int = field(default_factory=lambda: int(_env("PORT", "8770")))

    # ── производные пути ────────────────────────────────────────────────────
    @property
    def photo_path(self) -> Path:
        return self.assets_dir / self.photo_name

    @property
    def video_path(self) -> Path:
        return self.assets_dir / self.video_name

    @property
    def prepared_photo(self) -> Path:
        return self.media_dir / "avatar_16x9.png"

    @property
    def prepared_photo_square(self) -> Path:
        return self.data_dir / "avatar_square.png"

    @property
    def voice_sample(self) -> Path:
        return self.data_dir / "voice_sample.wav"

    @property
    def media_dir(self) -> Path:
        return self.data_dir / "media"

    @property
    def cache_dir(self) -> Path:
        return self.data_dir / "cache"

    def ensure_dirs(self) -> None:
        for p in (self.data_dir, self.media_dir, self.cache_dir):
            p.mkdir(parents=True, exist_ok=True)


def load_settings(env_file: str | Path | None = None) -> Settings:
    """Читает .env (если есть) и переменные окружения."""
    candidates = [env_file] if env_file else [ROOT / ".env", Path.cwd() / ".env"]
    for c in candidates:
        if c and Path(c).exists():
            load_dotenv(c, override=False)
            break
    s = Settings()
    # относительные пути считаем от корня проекта и всегда приводим к абсолютным:
    # иначе дочерние процессы (PowerShell/ffmpeg) пишут файлы не туда
    def _abs(p: Path) -> Path:
        p = Path(p).expanduser()
        return p if p.is_absolute() else (ROOT / p)

    s.assets_dir = _abs(s.assets_dir).resolve()
    s.data_dir = _abs(s.data_dir).resolve()
    s.ensure_dirs()
    return s
