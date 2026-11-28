"""CLI: doctor / prepare / serve / say."""
from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

from . import media
from .config import load_settings
from .pipeline import Pipeline


def cmd_doctor(args) -> int:
    s = load_settings(args.env)
    ok = True
    print(f"Python        : {sys.version.split()[0]}")
    try:
        print(f"ffmpeg        : {media.ffmpeg_version()}")
    except Exception as exc:  # noqa: BLE001
        print(f"ffmpeg        : ОШИБКА {exc}")
        ok = False

    print(f"ASSETS_DIR    : {s.assets_dir}")
    print(f"  фото        : {'OK ' + str(s.photo_path) if s.photo_path.exists() else 'НЕТ ' + str(s.photo_path)}")
    print(f"  видео       : {'OK ' + str(s.video_path) if s.video_path.exists() else 'НЕТ ' + str(s.video_path)}")
    ok = ok and s.photo_path.exists()

    print(f"DATA_DIR      : {s.data_dir}")
    print(f"голос         : {s.voice_engine}" + (f" ({s.edge_voice})" if s.voice_engine == "demo" else ""))
    if s.voice_engine == "elevenlabs" and not s.eleven_key:
        print("  ВНИМАНИЕ    : ELEVENLABS_API_KEY пуст → клон не заработает")
    print(f"рендерер      : {s.renderer}")
    if s.renderer == "simli" and not (s.simli_key and s.simli_face_id):
        print("  ВНИМАНИЕ    : SIMLI_API_KEY / SIMLI_FACE_ID не заданы")
    print(f"адрес         : http://{s.host}:{s.port}")
    return 0 if ok else 1


def cmd_prepare(args) -> int:
    s = load_settings(args.env)

    media.prepare_photo(s.photo_path, s.prepared_photo, s.prepared_photo_square)
    print(f"фото  → {s.prepared_photo}")
    print(f"фото  → {s.prepared_photo_square}")

    media.extract_voice_sample(s.video_path, s.voice_sample, seconds=args.seconds)
    dur = media.media_len(s.voice_sample)
    print(f"голос → {s.voice_sample} ({dur:.1f} c)")
    return 0


def cmd_say(args) -> int:
    s = load_settings(args.env)

    async def run():
        pipe = Pipeline(s)
        await pipe.prepare()
        wav = s.media_dir / "cli_say.wav"
        from .voices import synth_with_fallback

        path, voice = await synth_with_fallback(pipe.voice, args.text, wav)
        print(f"голос: {voice}")
        print(f"файл : {path} ({media.media_len(path):.2f} c)")

    asyncio.run(run())
    return 0


def cmd_serve(args) -> int:
    import uvicorn

    from .server import create_app

    s = load_settings(args.env)
    if args.port:
        s.port = args.port
    app = create_app(s)
    print(f"→ http://{s.host}:{s.port}   (поток: /stream?clean=1)")
    uvicorn.run(app, host=s.host, port=s.port, log_level="info")
    return 0


def main() -> int:
    # консоль Windows часто в cp1251 — принудительно UTF-8, иначе падаем на «→»
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass
    p = argparse.ArgumentParser(prog="avatar", description="Текст → говорящий аватар (видео-поток)")
    p.add_argument("--env", default=None, help="путь к .env")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("doctor", help="проверить окружение и файлы").set_defaults(func=cmd_doctor)
    pr = sub.add_parser("prepare", help="подготовить фото и образец голоса")
    pr.add_argument("--seconds", type=float, default=30.0, help="сколько секунд речи взять из видео")
    pr.set_defaults(func=cmd_prepare)

    sv = sub.add_parser("serve", help="запустить сервер")
    sv.add_argument("--port", type=int, default=None)
    sv.set_defaults(func=cmd_serve)

    sy = sub.add_parser("say", help="синтезировать одну фразу в файл")
    sy.add_argument("text")
    sy.set_defaults(func=cmd_say)

    args = p.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
