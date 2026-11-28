"""HTTP/WebSocket сервер: страница управления и страница-поток для OBS."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .config import Settings, load_settings
from .pipeline import Pipeline
from .video import BOUNDARY, FrameSource, mjpeg_chunks

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"


class SpeakRequest(BaseModel):
    text: str
    interrupt: bool = True


class TextRequest(BaseModel):
    text: str


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    pipeline = Pipeline(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        settings.ensure_dirs()
        try:
            await pipeline.prepare()
            print(f"[startup] voice={pipeline.voice.name} renderer={pipeline.renderer.mode}")
        except Exception as exc:  # noqa: BLE001
            print(f"[startup] prepare failed: {exc}")
        yield

    app = FastAPI(title="Avatar Stream", lifespan=lifespan)
    app.state.pipeline = pipeline
    app.state.settings = settings

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    app.mount("/media", StaticFiles(directory=settings.media_dir), name="media")

    @app.get("/")
    async def index():
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/stream")
    async def stream():
        return FileResponse(STATIC_DIR / "stream.html")

    # ── видеопоток ──────────────────────────────────────────────────────────
    def _source(w: int, h: int, q: int) -> FrameSource:
        return FrameSource(settings.prepared_photo, w, h, q)

    def _speaking() -> bool:
        return pipeline.state.status == "speaking"

    @app.get("/video.mjpeg")
    async def video_mjpeg(w: int = 960, h: int = 540, fps: int = 12, q: int = 78, overlay: int = 0):
        """Живой MJPEG-поток: читается браузером, VLC, ffmpeg, OpenCV."""
        if not settings.prepared_photo.exists():
            return JSONResponse({"error": "фото не подготовлено, выполните prepare"}, status_code=409)
        return StreamingResponse(
            mjpeg_chunks(_source(w, h, q), _speaking, fps=fps, overlay=bool(overlay)),
            media_type=f"multipart/x-mixed-replace; boundary={BOUNDARY}",
            headers={"Cache-Control": "no-store", "Connection": "close"},
        )

    @app.get("/frame.jpg")
    async def frame_jpg(w: int = 960, h: int = 540, q: int = 82):
        """Один кадр — удобно для агентов, которые не умеют видео, а умеют картинки."""
        src = _source(w, h, q)
        import time as _t

        return Response(src.frame(_speaking(), _t.time(), False), media_type="image/jpeg")

    @app.get("/video")
    async def video_page():
        return FileResponse(STATIC_DIR / "video.html")

    @app.get("/api/info")
    async def info():
        snap = pipeline.snapshot()
        snap["photo_ready"] = settings.prepared_photo.exists()
        snap["voice_sample"] = settings.voice_sample.exists()
        return snap

    @app.get("/api/state")
    async def state():
        return pipeline.snapshot()

    @app.post("/api/speak")
    async def speak(req: SpeakRequest):
        result = await pipeline.speak(req.text, interrupt=req.interrupt)
        return JSONResponse(result)

    @app.post("/api/stop")
    async def stop():
        pipeline.stop()
        return {"ok": True}

    @app.post("/api/log")
    async def client_log(req: dict):
        """Ошибки из браузера — в лог сервера, иначе их не видно."""
        msg = str(req.get("message", ""))[:1500]
        where = str(req.get("where", ""))[:200]
        print(f"[client] {where}: {msg}", flush=True)
        return {"ok": True}

    @app.post("/api/simli/session")
    async def simli_session():
        renderer = pipeline.renderer
        if not getattr(renderer, "needs_browser_avatar", False):
            return JSONResponse({"ok": False, "reason": "renderer=photo"}, status_code=400)
        try:
            payload = await renderer.start_session()  # type: ignore[attr-defined]
            return {"ok": True, **payload}
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"ok": False, "reason": str(exc)}, status_code=500)

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket):
        await ws.accept()
        q = pipeline.subscribe()
        try:
            await ws.send_json({"type": "hello", "state": pipeline.snapshot()})
            while True:
                try:
                    event = await asyncio.wait_for(q.get(), timeout=20)
                    await ws.send_json(event)
                except asyncio.TimeoutError:
                    await ws.send_json({"type": "ping"})
        except WebSocketDisconnect:
            pass
        except Exception:  # noqa: BLE001
            pass
        finally:
            pipeline.unsubscribe(q)

    return app


def main() -> None:
    import uvicorn

    s = load_settings()
    uvicorn.run(create_app(s), host=s.host, port=s.port, log_level="info")


if __name__ == "__main__":
    main()
