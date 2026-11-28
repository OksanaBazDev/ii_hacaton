# Meeting Recorder — исчерпывающая спецификация

**Цель:** local-first Windows-приложение (аналог Notion AI Meeting Notes): запись mic + system audio, транскрипция через GigaAM (CPU), Markdown-заметки с summary, управление через tray / CLI / localhost API. Персональное использование, offline-first.

**Ориентир Notion:** [AI Meeting Notes](https://www.notion.com/help/ai-meeting-notes) — desktop захватывает mic + system audio; детекция по активности микрофона у процессов.

---

## 1. Нефункциональные требования

| Параметр | Значение |
|----------|----------|
| ОС | Windows **10** и новее (x64) |
| Железо | Обычный ПК, **без GPU**; RAM **8–16 GB** |
| STT | **GigaAM** (CPU), первый запуск — скачивание весов |
| Облако | **Только LLM** через OpenAI-compatible API (опционально). ASR в облаке **нет** |
| Сеть | **Offline-first**: запись и транскрипция без интернета; LLM-summary только при настроенном API |
| Дистрибуция | **Portable** (папка с бинарниками, без установщика и автообновлений) |
| Пользователи | Один пользователь, одна машина |
| Лицензии зависимостей | Бесплатные (open source) |
| UI | Только **русский** |
| Поиск по встречам | **Вне scope** — приложение только пишет файлы |
| Календарь Google/Outlook | **Не делаем** |
| Метрики WER / эталонное аудио | **Не требуются** |

---

## 2. Технологический стек

### 2.1. Архитектура: Rust + Python

```text
meeting-recorder/                 # portable root (рядом config.yaml)
├── meeting-recorder.exe          # Rust: tray, detector, audio capture (WASAPI), API, orchestration
├── meeting-recorder-cli.exe      # Rust: CLI → REST API запущенного приложения
├── meeting-recorder-service.exe  # Rust: фон без tray (опциональный режим)
├── python-worker/                # Python venv / embedded runtime
│   └── worker.exe                # GigaAM STT, LLM summary, merge transcript
└── data/                         # рабочая директория (настраивается, см. §4)
```

**Rust отвечает за:**

- захват mic + system audio **в процессе** через WASAPI (shared mode, mix-формат устройства, loopback устройства вывода по умолчанию), ресемплинг в 16 kHz;
- rolling chunk writer на диск;
- очередь обработки после записи (склейка → STT в worker → summary) со статусами и восстановлением;
- meeting detector (микрофон у любого процесса);
- overlay / tray / settings UI (**Tauri 2** или **egui** — выбор реализации на усмотрение агента; требование: лёгкий overlay + tray);
- localhost REST API;
- single-instance mutex;
- запуск и health-check Python worker (stdio JSON-RPC или HTTP на `127.0.0.1:порт_worker`);
- запись логов, recovery, manifest встреч.

**Python worker отвечает за:**

- загрузка и inference GigaAM-v3 (ONNX int8 через `onnx-asr`);
- Silero VAD: нарезка целой дорожки на фразы ≤ 20 с;
- merge дорожек mic («Вы») и system («Собеседник»), фильтр эха колонок;
- вызов LLM (OpenAI-compatible) для summary / action items / decisions;
- применение YAML-шаблонов instructions.

**IPC:** JSON-RPC 2.0 over stdin/stdout **или** локальный HTTP `127.0.0.1` (только loopback). Контракт сообщений — §12.

### 2.2. Почему не одна технология

- Rust: стабильный низколатентный захват аудио без GIL.
- Python: экосистема GigaAM без переписывания модели.

---

## 3. Продуктовый UX (обязательный сценарий)

```text
1. Пользователь в звонке (KTalk, DION, Яндекс Телемост, браузер, любой софт).
2. Агент видит: микрофон активен ≥ 5 с у любого процесса (без whitelist).
3. Появляется overlay (стиль Notion): «Начать запись заметок?»
   - [Начать] [Отложить до конца звонка]
4. Если в настройках включён «Авто-старт» — запись начинается через 5 с после детекции без клика.
5. Пишутся отдельные дорожки mic + system + rolling chunks.
6. Пользователь может Pause / Resume.
7. Stop → финализация чанков → STT (фоном, без жёсткого SLA по live) → merge → опционально LLM summary.
8. Результат: meeting.md + meeting.json + audio/ + chunks/ в настроенной папке встреч.
9. После «Отложить» — до завершения процесса не показывать overlay снова, но в tray — иконка «снова предложить запись».
```

**Просмотр транскрипта:** только в `.md` внешним редактором (Obsidian, Cursor и т.д.) — встроенного viewer **нет**.

---

## 4. Конфигурация и рабочие директории

Все пользовательские данные и секреты — **только в рабочей директории portable**, не в исходниках репозитория.

### 4.1. Расположение `config.yaml`

По умолчанию: `{portable_root}/config.yaml`. Путь к portable root = каталог, где лежит `meeting-recorder.exe`.

Перекрытие: переменная окружения `MEETING_RECORDER_HOME`.

### 4.2. Пример `config.yaml`

```yaml
version: 1

storage:
  meetings_dir: "./data/meetings"      # относительно portable root или абсолютный путь
  models_dir: "./data/models"
  templates_dir: "./data/templates"    # пользовательские YAML
  logs_dir: "./data/logs"

audio:
  sample_rate: 16000                   # экономичный профиль под STT
  sample_format: pcm_s16le
  channels: 1                          # mono на дорожку
  chunk_duration_sec: 30               # rolling chunk; настраиваемо
  vad:
    enabled: true
    min_speech_ms: 300
    max_silence_ms: 800
  devices:
    microphone_id: null                # null = из UI «по умолчанию»
    loopback_id: null

detection:
  enabled: true
  mic_active_threshold_sec: 5
  system_audio_check: true             # простой RMS на loopback > порога
  system_audio_threshold_sec: 5
  auto_start: false                    # галочка «Авто-старт»
  auto_start_delay_sec: 5
  overlay_snooze_until_process_end: true

stt:
  engine: gigaam
  model_variant: gigaam-v3-onnx      # см. §8
  language_primary: ru
  language_secondary: en              # редко; модель обрабатывает mix
  download_on_first_run: true

llm:
  enabled: false
  base_url: "https://api.openai.com/v1"
  api_key: ""                          # хранится только здесь
  model: "gpt-4o-mini"
  proxy_url: null
  tls:
    ca_cert_path: null                 # кастомный CA
    insecure_skip_verify: false
  streaming: true
  max_tokens: 4096
  temperature: 0.3
  timeout_sec: 120

summary:
  auto_after_transcribe: true
  language: ru
  default_template: default

consent:
  enabled: false
  copy_to_clipboard_text: "Я записываю и транскрибирую эту встречу для личных заметок."

api:
  host: "127.0.0.1"
  port: 17340
  open_worker_port: 17341

obsidian:
  vault_subfolder: ""                  # пусто = meetings_dir как есть; иначе подпапка

service:
  run_without_tray: false              # true → meeting-recorder-service.exe
```

Настройки дублируются в UI «Настройки»; сохранение = запись `config.yaml`.

---

## 5. Структура хранилища встречи

### 5.1. Каталог одной встречи

```text
{meetings_dir}/2026-05-18_14-02-03_a7f3c2/
├── meeting.json           # машиночитаемое состояние (схема §5.2)
├── meeting.md             # человекочитаемый результат
├── audio/
│   ├── mic.wav            # вся встреча (или склеенные chunk'и)
│   ├── system.wav
│   └── mixed.wav          # опционально, для прослушивания; не для STT
├── chunks/
│   ├── mic/
│   │   ├── 000001.wav
│   │   └── ...
│   └── system/
│       ├── 000001.wav
│       └── ...
└── transcript/
    ├── segments.jsonl     # сырые сегменты STT
    └── merged.json        # итог для md / LLM
```

**Именование папки встречи:** `YYYY-MM-DD_HH-mm-ss_{short_id}` где `short_id` — 6 символов hex от UUID.

**Заголовок встречи** (`title` в md): из шаблона «Новая встреча {date}» или из API/CLI параметра `title`.

### 5.2. Схема `meeting.json`

```json
{
  "schema_version": 1,
  "id": "uuid-v4",
  "folder": "2026-05-18_14-02-03_a7f3c2",
  "title": "Новая встреча",
  "status": "recording | paused | finalizing | transcribing | summarizing | ready | error",
  "created_at": "2026-05-18T14:02:03+03:00",
  "started_at": "2026-05-18T14:02:03+03:00",
  "ended_at": null,
  "paused_total_sec": 0,
  "source_hint": "process:chrome.exe",
  "detection": {
    "trigger": "manual | auto | api | cli",
    "process_name": "chrome.exe",
    "process_pid": 12345
  },
  "consent": {
    "mode": "disabled | clipboard"
  },
  "audio": {
    "sample_rate": 16000,
    "format": "pcm_s16le",
    "tracks": ["mic", "system"],
    "chunk_duration_sec": 30,
    "last_chunk_index": 42
  },
  "stt": {
    "model_variant": "gigaam-v3-onnx",
    "language": "ru",
    "progress_percent": 0,
    "error": null
  },
  "llm": {
    "enabled": true,
    "model": "gpt-4o-mini",
    "template": "default",
    "last_summary_at": null
  },
  "paths": {
    "md": "meeting.md",
    "mic": "audio/mic.wav",
    "system": "audio/system.wav"
  },
  "errors": []
}
```

### 5.3. Индекс встреч (без SQL)

Файл `{meetings_dir}/_index.json` — массив кратких записей, обновляется при create/status change:

```json
{
  "meetings": [
    {
      "id": "uuid",
      "folder": "2026-05-18_14-02-03_a7f3c2",
      "title": "...",
      "status": "ready",
      "started_at": "...",
      "ended_at": "..."
    }
  ]
}
```

Тяжёлых запросов нет — SQLite **не нужен**. При рассинхроне API может пересобрать индекс сканированием папок.

### 5.4. Retention

Автоудаление **не делаем**. Пользователь чистит папки вручную.

---

## 6. Аудиозахват

### 6.1. Формат (экономичный)

| Параметр | Значение |
|----------|----------|
| Sample rate | **16000 Hz** |
| Bit depth | **16-bit PCM** |
| Channels | **mono** на каждую дорожку |
| Контейнер chunk / final | **WAV** (PCM) |
| Дорожки | **mic.wav** и **system.wav** отдельно; **mixed.wav** — опционально для удобства прослушивания |

STT по умолчанию использует **mic**; если в сегменте на mic тишина, а на system есть речь — worker может брать system (эвристика в Python, без отдельного модуля диаризации).

### 6.2. Устройства

- Захват — в процессе приложения через WASAPI (shared mode, родной mix-формат устройства, ресемплинг в 16 kHz). Mic — устройство записи по умолчанию; **system** — loopback **устройства вывода по умолчанию**, при его смене (наушники ↔ колонки) запись переключается сама.
- `config.yaml`: `devices.microphone_id` / `loopback_id` — опциональные подсказки (id или часть имени). `audio.capture_backend` устарел и игнорируется.
- Перед записью — preflight (короткое открытие обоих потоков). Если Windows отклоняет захват для процесса (антивирус, например «Защита аудиопотока» Kaspersky, или приватность), запись **не начинается**, пользователь получает понятное сообщение. Без loopback запись идёт только с микрофона с предупреждением.

### 6.3. Rolling chunks

- Каждые `chunk_duration_sec` (по умолчанию 30) — новый файл в `chunks/{mic|system}/NNNNNN.wav`.
- При **Pause** запись чанков останавливается; таймер встречи учитывает `paused_total_sec`.
- При **Stop** — flush, склейка чанков в `audio/mic.wav` и `audio/system.wav` (ffmpeg в bundle или чистый Rust WAV concat).
- Длительность встречи **не ограничена**; ограничение только диск.

### 6.4. Headphones + редкий Zoom

- Целевое поведение: loopback захватывает удалённых участников.
- Если на конкретной машине loopback пустой — **не блокируем релиз**; в лог пишем предупреждение. Отдельный «режим Zoom» не делаем.

### 6.5. Recovery после сбоя

При старте приложение сканирует встречи со `status` ∈ `recording | paused | finalizing | transcribing | summarizing` и **автоматически** ставит их в очередь обработки: доступные `chunks/` склеиваются в `audio/`, затем STT (и summary). Любой сбой шага → `error` с причиной в `meeting.json → errors[]`; встреча не остаётся «вечно transcribing».

---

## 7. Meeting detection

### 7.1. Условие «идёт звонок»

```text
mic_active_seconds >= 5
  где mic_active = любой процесс держит capture устройство записи (Windows audio session)
  БЕЗ whitelist процессов

И опционально (если detection.system_audio_check):
  system_rms_above_threshold_seconds >= 5
  где порог — конфигурируемый RMS (простая энергия буфера loopback)
```

### 7.2. Overlay

- Небольшое always-on-top окно (можно скопировать логику Notion: заголовок + 2 кнопки).
- Тексты UI на русском:
  - «Начать запись заметок?»
  - «Начать» / «Не сейчас»
- **«Не сейчас»** = snooze до завершения процесса, который триггернул детекцию (`overlay_snooze_until_process_end`).

### 7.3. Повторное предложение

Пока процесс жив и запись не идёт — в tray статус «Можно записать» + пункт меню «Предложить запись снова» (показывает overlay).

### 7.4. Авто-старт

Если `detection.auto_start: true` → через `auto_start_delay_sec` (5) после срабатывания детекции вызвать `record/start` без overlay.

---

## 8. STT (GigaAM)

### 8.1. Общие правила

- Только **локальный** GigaAM.
- **Первый запуск:** wizard или фоновое скачивание в `models_dir`.
- Язык: **русский основной**, иногда английский — без отдельного language ID переключателя; модель v3 обрабатывает mix.
- **Live transcript не делаем**: транскрибация запускается после Stop по целым дорожкам (Silero VAD режет на фразы по паузам, ≤ 20 с). Скорость на CPU ≈ 15–20× быстрее реального времени (int8).
- Прогресс — в `meeting.json → stt.progress_percent` и в подсказке tray.

### 8.2. Варианты модели (выбор в UI)

| ID | Описание | Когда выбирать |
|----|----------|----------------|
| `gigaam-v3-e2e-rnnt` | ONNX int8 (`onnx-asr`), пунктуация и нормализация чисел, ~230 МБ | **По умолчанию** |
| `gigaam-v3-e2e-ctc` | ONNX int8, CTC — чуть быстрее | Слабый CPU |

Длинные встречи отдельной модели не требуют — длину ограничивает VAD-нарезка. Старые id (`gigaam-v3-onnx`, `*-pytorch`, `*-long-*`) автоматически заменяются на `gigaam-v3-e2e-rnnt`. В UI — краткая подсказка из таблицы. Смена модели: только через настройки + кнопка «Перетранскрибировать» (§8.4).

### 8.3. Pipeline

```text
Stop → chunks → audio/mic.wav + audio/system.wav
  → (worker job) Silero VAD → GigaAM-v3 по фразам → transcript/segments.jsonl
  → merge по времени + фильтр эха колонок + абзацы → transcript/merged.json
  → meeting.md (frontmatter, summary из transcript/summary.json, ## Транскрипт)
```

**Speaker labels:** по дорожкам — mic = «Вы», system = «Собеседник» (без библиотек диаризации). Mic-фраза, повторяющая по словам одновременную system-фразу, считается эхом колонок и удаляется. Привязка имён участников **не делается**.

### 8.4. Перетранскрибация

- Кнопка в tray / API `POST /meetings/{id}/retranscribe`.
- **Не автоматическая** при смене модели в настройках.
- Пересобирает transcript из `chunks/` или `audio/`, перезаписывает `transcript/` и секцию Transcript в md; summary **не** трогает unless отдельный вызов.

---

## 9. LLM Summary

### 9.1. Провайдер

Только **OpenAI-compatible** HTTP API (`/v1/chat/completions` или совместимый).

Настройки в `config.yaml`:

- `base_url`, `api_key`, `model`
- `proxy_url`
- `tls.ca_cert_path`, `tls.insecure_skip_verify`
- `streaming`, `max_tokens`, `temperature`, `timeout_sec`

### 9.2. Шаблоны instructions

- Встроенные: `data/templates/builtin/*.yaml`
- Пользовательские: `data/templates/*.yaml`
- Формат:

```yaml
name: standup
title: Стендап
sections:
  - summary
  - yesterday
  - today
  - blockers
  - action_items
  - decisions
  - open_questions
prompt: |
  Ты помощник для стендапа. Язык ответа: русский.
  ...
```

### 9.3. Генерация

После успешной транскрипции, если `llm.enabled` и `summary.auto_after_transcribe`:

1. Вход: `transcript/merged.json` + template prompt.
2. Выход: секции в `meeting.md` (Summary, Decisions, Action items, Open questions).
3. **Citations:** ссылки вида `[00:12:34](#t-00-12-34)` → якорь в Transcript `### 00:12:34` (единый формат на усмотрение реализации, но **стабильный** в пределах проекта).

**Регенерация summary:** `POST /meetings/{id}/summarize` или tray «Пересоздать summary» — transcript не меняется.

Язык генерации: **русский**.

---

## 10. Consent (опционально)

Если `consent.enabled: true` при старте записи:

- скопировать `copy_to_clipboard_text` в буфер обмена;
- запись в `meeting.json` → `consent.mode: "clipboard"`.

Аудио-озвучка, юридические поля, audit metadata — **не делаем**.

---

## 11. Markdown — целевой формат

```md
---
id: "uuid"
title: "Созвон с командой"
date: 2026-05-18
started_at: "14:02:03"
ended_at: "14:48:11"
status: ready
source_hint: "process:telemost.exe"
stt_model: gigaam-v3-onnx
llm_model: "gpt-4o-mini"
template: default
audio_mic: ./audio/mic.wav
audio_system: ./audio/system.wav
---

# Созвон с командой

## Краткое содержание

...

## Решения

- ...

## Задачи

- [ ] ...

## Открытые вопросы

- ...

## Транскрипт

### 00:00:03 — Спикер 1

Текст...

### 00:00:11 — Спикер 2

Текст...
```

Секции, которых нет в шаблоне, **не выводить** пустыми.

---

## 12. IPC: Rust ↔ Python worker

Транспорт: HTTP `127.0.0.1:{open_worker_port}`, контракт — `docs/openapi-worker.yaml`. Долгие операции — фоновые задачи: Rust ставит задачу и опрашивает статус раз в 2 с (каждый HTTP-вызов ≤ 10 с, без многоминутных запросов).

### 12.1. Методы worker

| Метод | Назначение |
|-------|------------|
| `GET /health` | ping, версия, вариант модели, скачана ли модель |
| `GET /models/status`, `POST/DELETE /download_model`, `GET /download_model/progress` | модели: статус, фоновая загрузка с прогрессом, удаление |
| `POST /jobs/transcribe` | `{ meeting_dir, variant? }` → job: audio/*.wav → transcript/* + meeting.md |
| `POST /jobs/summarize` | `{ meeting_dir, template?, llm_overrides? }` → job: summary.json + секции meeting.md |
| `GET /jobs/{id}` | `{ state: queued\|running\|done\|error, progress, message, error }`; 404 — воркер перезапущен, поставить заново |
| `POST /llm/test` | проверка соединения с LLM |

Перетранскрибация = повторный `jobs/transcribe` (transcript/ перезаписывается целиком, summary сохраняется).

---

## 13. Local REST API

- **Host:** `127.0.0.1` (только loopback)
- **Port:** `17340` (фиксированный; при занятости — ошибка в лог, не silent fallback)
- **Auth:** нет
- **Спека:** `docs/openapi.yaml` (OpenAPI 3.0) в репозитории

### 13.1. Endpoints

| Method | Path | Описание |
|--------|------|----------|
| GET | `/health` | статус app + worker |
| GET | `/meetings` | список из `_index.json` |
| GET | `/meetings/{id}` | `meeting.json` + paths |
| POST | `/record/start` | `{ title?, template? }` → id |
| POST | `/record/pause` | |
| POST | `/record/resume` | |
| POST | `/record/stop` | `202` → очередь обработки (finalizing → transcribing → …) |
| POST | `/meetings/import` | `{ path, title? }` — WAV-файл как новая встреча (CLI `transcribe`) |
| POST | `/meetings/{id}/transcribe` | вручную STT (`202`, в очередь) |
| POST | `/meetings/{id}/summarize` | LLM summary |
| POST | `/meetings/{id}/retranscribe` | STT заново |
| GET | `/config` | без api_key (masked) |
| PUT | `/config` | частичное обновление → запись yaml |

**Идемпотентность:** повторный `POST /record/start` при активной записи → `409 Conflict` с телом `{ active_meeting_id }`. Если захват звука не открылся → `422 { error: "capture_failed", message }` (встреча помечается `error`). `GET /health` дополнительно отдаёт `processing: { meeting_id, stage, progress, queued }`.

**Webhooks:** не реализуем.

---

## 14. CLI

Бинарник `meeting-recorder-cli.exe` (или подкоманда).

```text
meeting-recorder health
meeting-recorder record start [--title "..." ]
meeting-recorder record pause
meeting-recorder record resume
meeting-recorder record stop
meeting-recorder meetings list
meeting-recorder meetings show <id>
meeting-recorder transcribe <path-to-wav> [--title "..."]  # offline file → новая встреча
meeting-recorder summarize <id> [--template name]
meeting-recorder retranscribe <id>
meeting-recorder config show
meeting-recorder config set <key> <value>
meeting-recorder detect test    # печать текущих audio sessions (отладка)
```

Exit codes: `0` ok, `1` error, `2` usage.

---

## 15. Tray и UI

### 15.1. Меню tray (всё сразу)

- Начать запись
- Пауза / Продолжить
- Остановить
- Открыть папку встреч
- Пересоздать summary (если есть transcript)
- Перетранскрибировать
- Настройки…
- Выход

### 15.2. Окно «Настройки»

Вкладки (русский UI):

1. **Хранилище** — путь `meetings_dir`, Obsidian subfolder  
2. **Аудио** — устройства, тест уровня mic/system  
3. **Детекция** — вкл/выкл, авто-старт, пороги секунд  
4. **Модели** — выбор GigaAM variant, кнопка «Скачать модель»  
5. **LLM** — OpenAI-compatible поля, тест соединения  
6. **Шаблоны** — список, открыть папку templates  
7. **Consent** — вкл + текст  

### 15.3. Режимы запуска

| Режим | EXE | Поведение |
|-------|-----|-----------|
| Обычный | `meeting-recorder.exe` | tray + overlay + API |
| Фон | `meeting-recorder-service.exe` | без tray; detector + API; управление через CLI/API |

**Single instance:** второй запуск → активация существующего окна / передача аргументов CLI.

---

## 16. Логирование

- Путь: `{logs_dir}/meeting-recorder.log`, ротация по размеру (10 MB × 5).
- Формат: structured JSON lines или `tracing` subscriber с полями `level`, `module`, `meeting_id`, `branch`.
- GRACE markers в коде — по правилам проекта (`.cursor/rules/grace-logging.mdc`).
- Уровень по умолчанию: `info`; `debug` через config.

---

## 17. Тестирование

- **Unit / integration:** Rust (audio mock), Python (STT mock).
- **E2E UI:** Playwright против tray/settings (где возможно) + smoke API.
- **Аудио-fixtures:** короткие synthetic wav в `tests/fixtures/`.
- Качество STT **не** assert'им численно.

---

## 18. Portable layout (релиз)

```text
MeetingRecorder-portable/
├── meeting-recorder.exe
├── meeting-recorder-cli.exe
├── meeting-recorder-service.exe
├── python-worker/
├── config.yaml.example
├── README.txt                    # как скопировать example → config.yaml
└── data/                         # создаётся при первом запуске
```

Пользователь копирует папку куда угодно; `config.yaml` редактируется вручную или через UI.

---

## 19. Вне scope (явно)

- Календарь Google / Outlook  
- Облачный ASR  
- Встроенный поиск по встречам  
- Встроенный просмотр транскрипта  
- Тёмная тема / accessibility  
- Автообновления, MSI, Store  
- Whitelist процессов для детекции  
- Отдельные библиотеки диаризации (pyannote и т.д.)  
- Привязка имён спикеров  
- Юридический compliance UI  
- Webhooks  

**Низкий приоритет (можно после core):** Cursor MCP server для `list meetings` / `read meeting.md` / `start record`.

---

## 20. Матрица функций (Notion → реализация)

| Функция Notion | Статус |
|----------------|--------|
| Запись mic + system | ✅ отдельные дорожки + chunks |
| Не-бот в звонке | ✅ локальный recorder |
| Транскрипт | ✅ GigaAM post-chunk |
| Speaker labels | ⚠️ best effort из STT |
| Summary / tasks / decisions | ✅ LLM optional |
| Citations | ✅ якоря в md |
| Custom instructions | ✅ YAML templates |
| Calendar | ❌ |
| Meetings list | ✅ `_index.json` |
| Consent | ⚠️ опционально clipboard |
| Meeting detection | ✅ любой mic process |
| Privacy local | ✅ offline-first |

---

## 21. Критерии готовности (для агента-разработчика)

Считаем продукт готовым, если:

1. Portable запускается на Windows 10 без установки.  
2. В UI выбраны устройства; запись даёт `mic.wav` + `system.wav` + chunks.  
3. Pause/Resume/Stop работают; после Stop появляется `meeting.md` с Transcript (русская речь на тестовом 5-мин звонке).  
4. Детекция срабатывает на любом приложении с микрофоном ≥ 5 с; overlay и авто-старт по галочке.  
5. Snooze до конца процесса + повторное предложение из tray.  
6. GigaAM скачивается при первом запуске; доступен выбор variant.  
7. LLM summary при включённом API заполняет секции на русском; re-summarize не ломает transcript.  
8. CLI и REST покрывают операции из §13–14.  
9. Single instance + recovery незавершённой записи.  
10. `meeting-recorder-service.exe` работает без tray.  
11. E2E smoke зелёный.  

---

## 22. GRACE-артефакты (v1.1, синхронизированы)

| Файл | Версия | Назначение |
|------|--------|------------|
| `docs/grace-index.xml` | 1.1 | **Crosswalk:** UC ↔ 52 steps ↔ M-* ↔ VF-* |
| `docs/requirements.xml` | 1.1 | FR/NFR, UC + `ImplementationSteps`, `AcceptanceMapping` §21 |
| `docs/technology.xml` | 1.1 | Стек, `ExecutionPhases`, E2E paths по step-id |
| `docs/development-plan.xml` | 1.1 | **52 атомарных шага** P0-001…P5-509, Phase-0…5 |
| `docs/verification-plan.xml` | 1.1 | `StepVerification`, `Gate-Phase-0`…`5`, VF + proving-steps |
| `docs/knowledge-graph.xml` | 1.1 | M-* + `implementation-steps` |
| `docs/operational-packets.xml` | 1.1 | Packets с `plan-step-id` |
| `docs/openapi.yaml` | 1.0 | REST :17340 |
| `docs/openapi-worker.yaml` | 1.0 | Worker :17341 |
| `AGENTS.md` | — | Протокол + workflow по шагам |
| `config.yaml.example` | — | Portable config |

**Фазы:** Phase-0 (3) → Phase-1 (8) → Phase-2 (11) → Phase-3 (8) → Phase-4 (18) → Phase-5 (9).

**Critical path:** `P0-001 → P1-108 → P2-211 → P3-307 → P4-404 → P5-509`.

Исполнение: `grace-execute`, брать следующий `pending` step из `development-plan.xml`.

---

## Приложение A. Состояния встречи

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> recording: start
  recording --> paused: pause
  paused --> recording: resume
  recording --> finalizing: stop
  paused --> finalizing: stop
  finalizing --> transcribing: chunks flushed
  transcribing --> summarizing: merge done
  transcribing --> ready: llm disabled
  summarizing --> ready: summary done
  recording --> error: fatal
  transcribing --> error: stt fail
  summarizing --> error: llm fail
  error --> transcribing: retry transcribe
  ready --> transcribing: retranscribe
  ready --> summarizing: re-summarize
```

---

## Приложение B. Продуктовая формула

```text
Локальный Notion AI Meeting Notes для Windows 10:
замечает любой звонок по микрофону,
пишет mic и system audio в экономичном 16 kHz,
транскрибирует через GigaAM на CPU,
собирает Markdown с summary (OpenAI-compatible API, опционально),
управляется tray, фоновым service, CLI и localhost API —
всё portable и offline-first.
```
