# Avatar Stream — текст → говорящий аватар

Локальный сервис: принимает текст на русском, синтезирует речь голосом из вашего видео
и отдаёт видео-поток с аватаром (фото), который забирает OBS → виртуальная камера → Zoom/Meet.

## Что уже работает без ключей

- извлечение голоса из `video.mp4` (лучшие 30 секунд чистой речи);
- подготовка фото: 16:9 с размытым фоном для OBS + квадрат 512×512 для облачных рендереров;
- синтез русской речи и стриминг фраз в браузер (первая фраза звучит через ~0.5–1 с);
- страница-поток для OBS, очередь фраз, остановка, статусы;
- HTTP API и WebSocket.

## Что требует ключей

| Режим | Что даёт | Что нужно |
|---|---|---|
| `VOICE_ENGINE=elevenlabs` | **ваш голос** из видео (клон) | ключ ElevenLabs + план с Instant Voice Cloning |
| `RENDERER=simli` | **движение губ** по фото | ключ Simli + `SIMLI_FACE_ID` (аватар из фото в кабинете) |

Без ключей работает `VOICE_ENGINE=demo` (русский нейроголос Microsoft, без клона)
и `RENDERER=photo` (фото + голос, без липсинка).

## Быстрый старт

```powershell
cd C:\Develonica\avatar1
.\run.ps1
```

Откроется:
- `http://127.0.0.1:8770` — панель управления (введите текст → «Сказать»);
- `http://127.0.0.1:8770/stream?clean=1` — поток для OBS.

## Подключение к Zoom

1. OBS → **Источники → + → Браузер**: URL `http://127.0.0.1:8770/stream?clean=1`, ширина 1280, высота 720.
2. В свойствах источника включите **«Управление аудио через OBS»**.
3. OBS → **Запустить виртуальную камеру**.
4. Zoom → Настройки → Видео → камера **OBS Virtual Camera**.
5. Чтобы голос шёл в микрофон: установите **VB-Cable**, в OBS → Настройки → Аудио → Мониторинг укажите CABLE Input,
   а в Zoom микрофон = CABLE Output.

## CLI

```powershell
.\.venv\Scripts\python.exe -m avatar_app.cli doctor    # проверить окружение
.\.venv\Scripts\python.exe -m avatar_app.cli prepare   # фото + образец голоса
.\.venv\Scripts\python.exe -m avatar_app.cli serve     # сервер
.\.venv\Scripts\python.exe -m avatar_app.cli say "Проверка связи"
```

## API

```
POST /api/speak  {"text":"…","interrupt":true}   → {"ok":true,"sentences":3}
POST /api/stop
GET  /api/state
GET  /api/info
WS   /ws                                        → hello, state, utterance, turn_end, error
```

## Структура

```
avatar1/
├─ photo.png, video.mp4      исходники (лежат рядом)
├─ .env                      настройки (создаётся из .env.example)
├─ run.ps1                   установка + запуск
├─ avatar_app/
│  ├─ config.py              чтение .env, пути
│  ├─ media.py               ffmpeg, извлечение голоса, подготовка фото
│  ├─ voices.py              demo (edge-tts) / elevenlabs (клон)
│  ├─ renderers.py           photo / simli
│  ├─ pipeline.py            текст → фразы → аудио → события
│  ├─ server.py              FastAPI + WebSocket
│  └─ cli.py                 doctor / prepare / serve / say
└─ static/                   index.html, stream.html
```

## Как включить клон голоса

Клону нужны **10–30 секунд чистой речи**. Наш образец уже нарезан из `video.mp4`
в `data/voice_sample.wav` (30 c, 24 кГц, без клиппинга — проверка: `tools/sample_quality.py`).

**Fish Audio (бесплатно):**
1. [fish.audio](https://fish.audio) → Developers → **Get API key** (один клик).
2. В `.env`:
   ```
   VOICE_ENGINE=fish
   FISH_API_KEY=…
   FISH_MODEL=s2.1-pro-free
   ```
3. Перезапуск. При первом запуске создастся persistent-модель из `voice_sample.wav`
   (транскрипт Fish делает сам через ASR), id закэшируется в `data/cache/fish_model_id.txt`.
4. Проверка: `python -m avatar_app.cli say "Проверка клонированного голоса"`.

**ElevenLabs (платно, лучше качество):** `VOICE_ENGINE=elevenlabs`, `ELEVENLABS_API_KEY=…`.
Нужен план Starter и выше — на Free клонирование недоступно.

**Локально без регистрации:** `VOICE_ENGINE=piper` — голос `ru_RU-irina-medium`,
RTF ≈ 0.15 на CPU, но **без клонирования** (фиксированный тембр).

## Как включить липсинк (Simli)

**Текущая рабочая конфигурация:**

```
VOICE_ENGINE=fish            # клон голоса из video.mp4 (ваш тембр)
FISH_MODEL=s2.1-pro-free     # бесплатная модель Fish
FISH_REFERENCE_ID=…          # id вашей голосовой модели (создаётся в кабинете fish.audio)
RENDERER=simli
SIMLI_FACE_ID=9fcd5739-bf66-49a5-b525-d02d7f0bc2fc   # Hank (пресет)
```

Проверено: текст → ваш голос (стриминг, первый звук ~0.7 с) → губы Hank → звук в браузере.

1. Зарегистрируйтесь на [app.simli.com](https://app.simli.com/sign-in).
2. **Ключ:** Dashboard → *API keys* → Create key. В `.env`: `SIMLI_API_KEY=…`
3. **Лицо:** либо пресет (см. таблицу ниже — работает на free-тарифе), либо своё фото
   (`data/avatar_square.png`) через *Create avatar* — генерация ~4 часа, нужен платный план.
4. Откройте `http://127.0.0.1:8770/stream?clean=1`.

**Пресеты Simli (Trinity-2, работают на free):**

| Имя | face id |
|---|---|
| Hank | `9fcd5739-bf66-49a5-b525-d02d7f0bc2fc` |
| Anna | `14c60d62-6ebf-424d-b626-1f4f91c33b04` |
| Victor | `3bad681f-1b4a-4507-bc54-fbc675c191b7` |
| Daniel | `03ce3ee8-db97-4150-a333-8f643d48fee9` |
| Fred | `c1cf7312-5b70-454b-a3c2-a0b0b7e32caf` |
| Lukas | `a36d66df-a23d-4569-996b-d0e990019857` |

**Тарифы Simli:** Free — 50 минут/мес, 1 сессия, только пресеты; Hobby $10/мес — 1000 минут
и 1 кастомный аватар в месяц (своё лицо).

### Известные особенности (проверено на практике)

| Симптом | Причина | Решение |
|---|---|---|
| Видно фото, а не аватар | нет свободного слота Simli | `RATE LIMIT REACHED` — закрыть лишние вкладки; страница сама переподключится через 5 с |
| Аватар есть, но молчит | Chrome блокирует автозвук до клика | один клик по плашке «Нажмите, чтобы включить звук»; в OBS не требуется |
| `start()` не поднимается | видео-элемент был `display:none` | исправлено: видео видимо до старта, прозрачность включается после |
| Сессия «висит» | вкладка закрыта без `stop()` | добавлен `pagehide`-хендлер + idle-таймаут 120 с |

**Как это работает внутри:** сервер минтит `session_token` через `POST /compose/token`
(ключ в браузер не попадает), страница поднимает `simli-client` по WebRTC и отправляет
PCM16 16 кГц чанками по 6000 байт — ровно то, что производит наш TTS.

## Ограничения прототипа

- Один «говорящий» за раз; фразы идут очередью, паузы между ними ~0.12 с.
- Русский липсинк у облачных моделей может быть хуже английского — тестируйте на своих фразах.
- Считается время сессии, а не речи: рендерер, подключённый весь созвон, тарифицируется целиком.
