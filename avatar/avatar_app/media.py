"""Работа с медиа: ffmpeg, извлечение голоса из видео, подготовка фото."""
from __future__ import annotations

import json
import subprocess
import wave
from pathlib import Path

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageFilter

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()


def _run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", *args],
        capture_output=True,
        text=True,
    )


def ffmpeg_version() -> str:
    return subprocess.run([FFMPEG, "-version"], capture_output=True, text=True).stdout.splitlines()[0]


def to_wav(src: Path, dst: Path, sr: int = 24000, mono: bool = True) -> Path:
    """Любой аудио/видео файл → WAV PCM16."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(src), "-vn", "-ac", "1" if mono else "2", "-ar", str(sr), "-c:a", "pcm_s16le", str(dst)]
    r = _run(args)
    if r.returncode != 0 or not dst.exists():
        raise RuntimeError(f"ffmpeg convert failed: {r.stderr.strip()[:400]}")
    return dst


def read_wav(path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        raw = w.readframes(w.getnframes())
    data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1)
    return data, sr


def write_wav(path: Path, data: np.ndarray, sr: int) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = np.clip(data, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())
    return path


def _best_window(data: np.ndarray, sr: int, seconds: float) -> tuple[int, int]:
    """Ищет самый «речевой» непрерывный кусок нужной длины (максимум энергии, минимум тишины)."""
    win = int(seconds * sr)
    if len(data) <= win:
        return 0, len(data)
    hop = int(0.25 * sr)
    frame = int(0.25 * sr)
    n = (len(data) - frame) // hop
    rms = np.array([float(np.sqrt(np.mean(data[i * hop: i * hop + frame] ** 2))) for i in range(n)])
    silence = rms < (rms.max() * 0.08 if rms.max() > 0 else 0)
    # скользящее среднее по окну и штраф за тишину
    k = max(1, int(seconds / 0.25))
    score = np.convolve(rms, np.ones(k) / k, mode="valid")
    penalty = np.convolve(silence.astype(float), np.ones(k) / k, mode="valid")
    score = score - penalty * (rms.max() * 0.5 + 1e-6)
    best = int(np.argmax(score))
    start = best * hop
    return start, min(start + win, len(data))


def extract_voice_sample(video: Path, out: Path, seconds: float = 30.0, sr: int = 24000) -> Path:
    """Достаёт из видео лучший кусок чистой речи для клонирования голоса."""
    tmp = out.with_name("_full.wav")
    to_wav(video, tmp, sr=sr, mono=True)
    data, sr = read_wav(tmp)
    start, end = _best_window(data, sr, seconds)
    chunk = data[start:end]
    # нормализация по пику + мягкий лимитер
    peak = float(np.max(np.abs(chunk))) or 1.0
    chunk = chunk / peak * 0.9
    write_wav(out, chunk, sr)
    tmp.unlink(missing_ok=True)
    return out


def prepare_photo(src: Path, dst_169: Path, dst_sq: Path, size=(1280, 720)) -> tuple[Path, Path]:
    """Готовит фото: 16:9 с размытым фоном (для OBS) и квадрат 512×512 (для рендереров)."""
    dst_169.parent.mkdir(parents=True, exist_ok=True)
    img = Image.open(src).convert("RGB")

    # 16:9 — вписываем фото целиком, фон — размытая растянутая копия
    W, H = size
    bg = img.copy()
    scale = max(W / bg.width, H / bg.height)
    bg = bg.resize((int(bg.width * scale) + 1, int(bg.height * scale) + 1), Image.LANCZOS)
    left = (bg.width - W) // 2
    top = (bg.height - H) // 2
    bg = bg.crop((left, top, left + W, top + H)).filter(ImageFilter.GaussianBlur(28))
    bg = Image.blend(bg, Image.new("RGB", (W, H), (14, 16, 20)), 0.35)

    fg_scale = min(W / img.width, H / img.height)
    fg = img.resize((int(img.width * fg_scale), int(img.height * fg_scale)), Image.LANCZOS)
    bg.paste(fg, ((W - fg.width) // 2, (H - fg.height) // 2))
    bg.save(dst_169, "PNG")

    # квадрат для Simli/облачных рендереров
    side = min(img.width, img.height)
    sq = img.crop(((img.width - side) // 2, 0, (img.width + side) // 2, side)).resize((512, 512), Image.LANCZOS)
    sq.save(dst_sq, "PNG")
    return dst_169, dst_sq


def wav_to_pcm16(path: Path, sr: int = 16000, out: Path | None = None) -> Path:
    """WAV → сырой PCM16 (для WebRTC-рендереров, которым нужны чанки)."""
    data, _ = read_wav(path)
    # простое ресемплирование через ffmpeg, если частоты не совпадают
    tmp = path.with_suffix(".resample.wav")
    to_wav(path, tmp, sr=sr, mono=True)
    data, sr = read_wav(tmp)
    out = out or path.with_suffix(".pcm")
    out.write_bytes((np.clip(data, -1, 1) * 32767).astype(np.int16).tobytes())
    tmp.unlink(missing_ok=True)
    return out


def pcm16_to_wav(pcm: bytes, path: Path, sr: int = 16000) -> Path:
    """Сырой PCM16 mono → WAV (без ffmpeg, чтобы не гонять процесс на каждый чанк)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    return path


def probe(path: Path) -> dict:
    """Длительность/размеры через ffmpeg -i (парсим stderr)."""
    r = subprocess.run([FFMPEG, "-i", str(path)], capture_output=True, text=True)
    return {"info": (r.stderr or "").strip().splitlines()[:6]}


def media_len(path: Path) -> float:
    data, sr = read_wav(path)
    return len(data) / sr if sr else 0.0
