"""Живой MJPEG-поток из подготовленного фото + индикация речи.

Это транспортный слой: любой плеер (браузер, VLC, ffmpeg, OpenCV) читает поток
по HTTP. Когда включён Simli, сюда подставляется его видео — интерфейс не меняется.
"""
from __future__ import annotations

import io
import math
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

BOUNDARY = "avatarframe"


def _fit(img: Image.Image, w: int, h: int) -> Image.Image:
    scale = max(w / img.width, h / img.height)
    resized = img.resize((int(img.width * scale) + 1, int(img.height * scale) + 1), Image.LANCZOS)
    left = (resized.width - w) // 2
    top = (resized.height - h) // 2
    return resized.crop((left, top, left + w, top + h))


class FrameSource:
    """Готовит кадры 16:9 с лёгким «дыханием» и подсветкой при речи."""

    def __init__(self, photo: Path, w: int = 960, h: int = 540, quality: int = 78):
        self.base = _fit(Image.open(photo).convert("RGB"), w, h)
        self.w, self.h, self.quality = w, h, quality

    def frame(self, speaking: bool, t: float, overlay: bool = False) -> bytes:
        # «дыхание» 0.2% и лёгкий сдвиг при речи — картинка не выглядит мёртвой
        breath = 0.002 * math.sin(t * 1.1)
        pulse = 0.006 * math.sin(t * 7.0) if speaking else 0.0
        k = 1.0 + breath + max(0.0, pulse)
        if k != 1.0:
            nw, nh = int(self.w * k), int(self.h * k)
            img = self.base.resize((nw, nh), Image.BILINEAR)
            left, top = (nw - self.w) // 2, (nh - self.h) // 2
            img = img.crop((left, top, left + self.w, top + self.h))
        else:
            img = self.base

        if speaking:
            # мягкая подсветка снизу — визуальный признак «говорит»
            glow = Image.new("RGB", img.size, (40, 120, 255))
            mask = Image.new("L", img.size, 0)
            d = ImageDraw.Draw(mask)
            d.rectangle([0, int(self.h * 0.78), self.w, self.h], fill=46)
            mask = mask.filter(ImageFilter.GaussianBlur(60))
            img = Image.composite(glow, img, mask.point(lambda v: int(v * 0.35)))

        if overlay:
            d = ImageDraw.Draw(img)
            d.rectangle([12, 12, 12 + 74, 12 + 26], fill=(0, 0, 0))
            d.text((20, 18), time.strftime("%H:%M:%S"), fill=(120, 230, 160))

        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=self.quality, optimize=False)
        return buf.getvalue()


def mjpeg_chunks(source: FrameSource, is_speaking, fps: int = 12, overlay: bool = False):
    """Генератор multipart-кадров. is_speaking() -> bool."""
    delay = 1.0 / max(1, fps)
    t0 = time.perf_counter()
    while True:
        started = time.perf_counter()
        jpg = source.frame(bool(is_speaking()), started - t0, overlay)
        yield (
            b"--" + BOUNDARY.encode() + b"\r\n"
            b"Content-Type: image/jpeg\r\n"
            b"Content-Length: " + str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n"
        )
        rest = delay - (time.perf_counter() - started)
        if rest > 0:
            time.sleep(rest)
