# Meeting Recorder

Local-first Windows meeting notes: запись встреч **из браузера** (Контур.Толк, Dion, Яндекс Телемост —
расширение Chrome и headless-бот), транскрибация GigaAM-v3 на CPU, Markdown-заметка с именами говорящих,
опционально summary через OpenAI-compatible LLM. Есть и запись mic/system через WASAPI (вторичный режим).

**Начните здесь: [docs/getting-started.md](docs/getting-started.md)** — установка, расширение, Docker-воркер,
проверка на встрече, что нельзя передавать. Передать проект коллеге: `scripts/share-pack.ps1`
(архив только из git-файлов, без записей и секретов). Спека: `tech_task.md`, GRACE: `docs/`.

## Как это работает

```text
WASAPI mic + loopback (в процессе) → 16 kHz → chunks/*.wav (каждые 30 с)
Stop → очередь обработки: склейка audio/mic.wav, system.wav
     → python-worker: Silero VAD → GigaAM-v3 ONNX int8 → «Вы» / «Собеседник»
     → transcript/merged.json → meeting.md (+ summary, если включён LLM)
```

Статусы встречи честные: при любом сбое — `error` с причиной в `meeting.json → errors[]`;
незавершённые встречи после выхода/сбоя обрабатываются автоматически при следующем запуске.

## Требования

- **Rust** stable ([rustup](https://rustup.rs/))
- **Python** 3.11+ (проверено на 3.14)

## Сборка и тесты

```powershell
cargo build --workspace
cargo test --workspace -j 2
cd python-worker
python -m venv .venv; .venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m pytest tests
```

> Если сборка случайно падает с ICE / «only metadata stub found for std» / «LLVM out of memory» —
> кончилась виртуальная память Windows (проверка: `(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory`).
> Освободите память (закройте зависшие процессы), соберите с `-j 1`, после сбоя — `cargo clean`.

Интеграционный тест STT на настоящей модели: `MEETING_RECORDER_TEST_MODELS_DIR=<data/models> pytest tests/test_stt_engine.py`
(русская речь синтезируется Windows TTS).

## Диагностика захвата

```powershell
cargo run -p mr-audio --example capture_probe   # устройства, preflight, 5 с записи с уровнями
meeting-recorder-cli detect test                  # какие процессы сейчас держат микрофон
```

Если preflight пишет «Windows отказал программе в захвате…» (HRESULT 0x80070057 на всех
устройствах) — захват запрещён для процесса антивирусом. Добавьте `meeting-recorder.exe`
в доверенные программы (в KES — «Защита аудиопотока» / доверенные приложения).

## API

- App: `http://127.0.0.1:17340` — `docs/openapi.yaml`
- Worker: `http://127.0.0.1:17341` — `docs/openapi-worker.yaml`

Tray/service поднимают worker автоматически. Переопределения: `MEETING_RECORDER_PYTHON`,
`MEETING_RECORDER_HOME`, `MR_SKIP_WORKER_SPAWN=1`, `MR_AUDIO_MOCK=1` (синтетический захват;
`MR_AUDIO_MOCK_MIC_WAV` / `MR_AUDIO_MOCK_SYS_WAV` — проиграть WAV вместо устройств).

## Portable release

```powershell
cargo build --release
powershell -File scripts\package-portable.ps1
# dist\MeetingRecorder-portable\ — модель скачивается из Настроек при первом запуске (~230 МБ)
```
