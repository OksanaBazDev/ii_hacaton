# meeting-recorder в Docker

Два варианта запуска:

| Вариант | Файл | Что в контейнерах | Когда |
|---|---|---|---|
| **Windows (как было)** | `docker/compose.yml` | только worker (STT) | запись нативно в Windows, воркер в Docker |
| **Linux-сервер** | `docker/compose.linux.yml` | recorder + worker + bot | Debian 13, 8 CPU / 23 ГБ, всё в Docker, гость Dion по коду |

---

## 1. Linux-сервер (Debian 13, Docker): полная связка

### Что изменилось в коде ради Linux

| Мешало | Что сделано |
|---|---|
| recorder сам спавнил `clients/ktalk-bot/daemon.js` и ходил на жёсткий `127.0.0.1:17342` | появились `MR_KTALK_DAEMON_EXTERNAL=1` и `MR_KTALK_DAEMON_URL`: recorder демон **не запускает и не убивает**, а проксирует в него control-HTTP (`POST /ktalk/bot`, `GET /ktalk/bots`, `DELETE /ktalk/bot/:id`). На Windows по умолчанию всё как раньше |
| демон слушал только `127.0.0.1` и ходил за ingest на `127.0.0.1:17340` | `KTALK_DAEMON_BIND=0.0.0.0`, `KTALK_BROKER=http://recorder:17340`; адрес ingest для MAIN-скрипта инжектится как `window.__MR_INGEST_URL` (4 платформы), relay через CDP-binding работает и без этого |
| куки из браузера + DPAPI | гость Dion по коду доступа: `MR_GUEST_CODE` → имя + код + «Войти как гость»/«Войти». Куки/DPAPI/расширение не используются вовсе. На Linux шифр секретов — `IdentityCipher` (DPAPI только на Windows) |
| recorder спавнил python-воркер и ходил на `api.host:open_worker_port` | `MR_WORKER_URL` (воркер — отдельный контейнер) + уже существующий `api.external_worker: true` |
| путь `C:\...\data\meetings\<id>` → воркер не находил папку | общий том `${MR_DATA_DIR:-../data}:/data` и `storage.*_dir: /data/...` в `docker/linux/config.yaml`: **один и тот же путь** в recorder и worker, `MR_PATH_MAP` не нужен |
| Chrome `C:/Program Files/...`, headless в контейнере без sandbox | `CHROME_PATH=/usr/bin/chromium` (Debian), `MR_CHROME_NO_SANDBOX=1` → `--no-sandbox --disable-dev-shm-usage`, `shm_size: 1gb` |
| Tauri-приложение `mr-app` (GUI, WinAPI) | в контейнере собирается **только** headless-бинарь `meeting-recorder-service` (`cargo build -p mr-service`) |

### Файлы

```
docker/compose.linux.yml              стек: recorder + worker + bot, healthchecks, том ../data
docker/recorder.Dockerfile            Rust: meeting-recorder-service (Debian trixie runtime)
docker/worker.Dockerfile              python:3.12-slim + requirements.txt (GigaAM/onnx-asr)
docker/bot.Dockerfile                 node:22 + Debian chromium, CMD daemon.js
docker/linux/config.yaml              конфиг recorder для контейнера (пути /data, external_worker)
docker/.env.linux.example             env без секретов; копируется в docker/.env.linux
docker/smoke/bot-guest-smoke.mjs      smoke бота без Dion: Chromium + CDP + гостевой вход
docker/smoke/ingest-smoke.mjs         smoke ingest без ВКС: WS hello/PCM/bye → WAV → STT → meeting.md
docker/smoke/compose-health-smoke.sh  health всех сервисов + оба smoke'а
```

### Запуск

```bash
cd meeting-recorder
cp docker/.env.linux.example docker/.env.linux
# вписать гостевой код и ссылку на встречу (см. ниже), затем:
docker compose -f docker/compose.linux.yml --env-file docker/.env.linux up -d --build
docker compose -f docker/compose.linux.yml --env-file docker/.env.linux ps
bash docker/smoke/compose-health-smoke.sh
docker logs -f mr-lx-recorder            # JSON-логи в stdout + файл /data/logs
```

Порты публикуются только на loopback (`MR_BIND_ADDR=127.0.0.1`):
`17340` — API/ingest recorder, `17341` — worker, `17342` — control бота.

### Гостевой вход в Dion (без кредов)

Код доступа и имя передаются **только через env**, в git их нет:

```dotenv
# docker/.env.linux
MR_GUEST_CODE=123456            # код доступа события; в логи и файлы не попадает
MR_BOT_NAME=Ассистент           # имя, которое увидят участники
MR_BOT_MEETINGS=https://dion.vc/event/<slug>?showWeb=true
```

`MR_BOT_MEETINGS` (через запятую можно несколько) — бот откроет встречи сразу при старте.
Без него — отправить бота запросом:

```bash
curl -fsS -X POST http://127.0.0.1:17340/ktalk/bot \
  -H 'content-type: application/json' \
  -d '{"url":"https://dion.vc/event/<slug>?showWeb=true"}'
curl -fsS http://127.0.0.1:17340/ktalk/bots        # кто в комнате, кто говорит
curl -fsS -X DELETE http://127.0.0.1:17340/ktalk/bot/<id>
```

Поддерживаются обе гостевые формы Dion: `/event/<slug>` (код в ссылке) и
`/auth/login/guest?slug=<slug>&eventId=<uuid>` (код доступа вводится в поле).
Бот сам: заполняет имя → жмёт «Войти как гость» → вводит код → входит. Зал ожидания Dion (если включён) — как есть, авто-admit нет.

### Куда пишутся данные

```
data/meetings/<uuid>/
  meeting.json            метаданные встречи
  audio/*.wav             дорожки (mixed — из Dion; дописываются по ходу встречи)
  audio/ktalk.json        участники/дорожки/события (sidecar)
  transcript/*.json       сегменты + merged.json
  meeting.md              итоговый транскрипт (markdown)
  transcript/.stt-cache/  кэш распознанного (продолжение после падения воркера)
```

Том `../data` (папка `data/` проекта) монтируется в recorder и worker как `/data`.
`meeting.md` пишется воркером; при выключенном LLM — транскрипт без summary (LLM включается через
`PUT /config`, ключ — не в этом репозитории).

### Проверки (без Dion)

```bash
# 1) health всех сервисов + два smoke'а (бот и ingest)
bash docker/smoke/compose-health-smoke.sh
# с реальной речью в транскрипте:
SMOKE_WAV=/path/to/speech.wav bash docker/smoke/compose-health-smoke.sh

# 2) по отдельности:

# smoke бота: headless Chromium + CDP + гостевой вход по коду на локальной странице
docker compose -f docker/compose.linux.yml --env-file docker/.env.linux run --rm --no-deps \
  -v "$PWD/docker/smoke:/app/docker/smoke:ro" bot \
  node docker/smoke/bot-guest-smoke.mjs

# smoke ingest: имитация бота по WS (hello/track_add/PCM/bye) → WAV → STT → meeting.md
docker compose -f docker/compose.linux.yml --env-file docker/.env.linux run --rm --no-deps \
  -e RECORDER_URL=http://recorder:17340 -e SMOKE_DATA_DIR=/data \
  -v "$PWD/docker/smoke:/app/docker/smoke:ro" -v "$PWD/data:/data:ro" bot \
  node docker/smoke/ingest-smoke.mjs
```

`ingest-smoke.mjs` без `SMOKE_WAV` посылает тон 440 Гц (проверяет файлы и очередь STT, транскрипт пустой);
с `SMOKE_WAV=<wav 16 кГц PCM16>` — проверяет и текст в `meeting.md`.

Проверено на сервере разработчика (Windows + Docker Desktop, Linux-контейнеры): сборка всех трёх образов,
`up -d`, все три `/health` = 200, `compose-health-smoke.sh` — все проверки прошли (бот 11/11, ingest 7/7,
`meeting.md` с распознанной русской речью). Живой Dion из этой среды недоступен, поэтому реальный вход
гостем на `dion.vc` не проверялся (см. ограничения).

### Ограничения (что осталось)

1. **Dion вживую не проверен.** Селекторы гостевого экрана взяты из разведки (`tools/dion/*`, лог
   `dion.vc/auth/login/guest?slug=...&eventId=...`) и проверены на локальной копии формы. Если Dion
   сменит вёрстку — правится `clients/ktalk-bot/join.js` (один файл, общий с Windows-ботом).
2. **Захват звука из Linux-Chromium.** Захват идёт через CDP-binding relay (страница → node → ingest),
   звук — WebAudio из `RTCPeerConnection` (dion-main.js). Отдельного «Linux-аудиоустройства» нет, поэтому
   WASAPI-путь (`/record/start`) на Linux возвращает `Unsupported` — запись только через бота/расширение.
3. **Телемост/MTS Link в Linux не проверялись** (в коде есть, в smoke не входят).
4. **Зал ожидания Dion**: если организатор требует admit, бот ждёт в лобби; авто-admit нет.
5. **Воркер качает модель при первом старте** (~220 МБ в `/data/models`) — первый запуск дольше;
   `/health` воркера отвечает и без модели (`model_loaded: false`).
6. **Импорт в демо-тенант workplace** — отдельный шаг вне этого репозитория: данные лежат в `data/meetings`
   и доступны по `GET /meetings`, `GET /meetings/:id` (в `paths.folder` — папка встречи).
7. **Контейнеры recorder/worker работают root внутри своего namespace.** Общий bind-том `../data` пишут
   оба сервиса; если бы они работали разными uid, папки встреч оказались бы чужими и запись падала бы
   молча. На сервере это одна машина/один тенант — приемлемо; при желании добавь `user:` в compose и
   `chown -R` на `data/`.
8. **`PUT /config` в контейнере живёт до пересоздания контейнера** (пишет `/app/config.yaml` в образе).
   Постоянные настройки — в `docker/linux/config.yaml` + пересборка/перезапуск.
9. **Dion: одна встреча на бота** (`PLATFORM_MAX.dion = 1`) — одна учётка гостя на событие; несколько
   встреч параллельно требуют разных кодов/профилей.

---

## 2. Windows (как было): worker в Docker, recorder нативно

### Как устроена запись

Звук ОС (WASAPI) **не используется** — его блокирует Касперский. Всё идёт через браузер:

1. **Вы на встрече** (Толк, Dion, Телемост) — расширение `clients/ktalk-extension` в вашем Chrome перехватывает
   звук и спикеров прямо во вкладке и шлёт их по WebSocket в **recorder** (`127.0.0.1:17340/ktalk/ingest/ws`).
2. **Бот на встрече** — recorder сам запускает `clients/ktalk-bot/daemon.js` (Node, `127.0.0.1:17342`),
   тот поднимает headless Chrome, заходит по ссылке и шлёт звук в тот же ingest. Авторизацию берёт из
   вашего браузера: расширение публикует куки в recorder (`/auth/cookies/*`, DPAPI), демон их подставляет.
3. **Recorder** (Rust: `meeting-recorder.exe` / `-service.exe`) дописывает `data/meetings/<id>/audio/*.wav`
   каждые 30 с (по WAV на дорожку) и каждый раз ставит **воркеру** задачу
   `POST /jobs/transcribe {meeting_dir: "C:\...\data\meetings\<id>"}` — транскрипт растёт по ходу встречи.
4. **Воркер** (python, GigaAM + LLM-summary) распознаёт **только новый звук**: уже распознанное начало
   дорожек лежит в `transcript/.stt-cache/`. Пишет транскрипт и `meeting.md` в ту же папку; wav удаляются
   через 20 минут после готовности (audio janitor).

### Запуск (Windows)

```powershell
cd meeting-recorder\docker
copy .env.example .env     # один раз: MR_HOST_DATA = абсолютный путь к data\ проекта
docker compose up -d --build worker
docker compose ps
curl.exe -sS http://127.0.0.1:17341/health
```

### Подключить recorder к контейнеру (Windows)

1. **Путь встречи.** Recorder передаёт `meeting_dir` путём хоста; в `compose.yml` задан
   `MR_PATH_MAP: "${MR_HOST_DATA}=/data"` — воркер переводит его в `/data/...`.
2. **Флаг внешнего воркера.** В `config.yaml`: `api.open_worker_port: 17341`, `api.external_worker: true`.
   Без флага recorder при старте убивает процесс, который слушает 17341 (чистка «осиротевших» воркеров).

Если контейнер недоступен дольше 2 минут, встреча получает статус «ошибка: воркер недоступен».
Её звук сохраняется, а когда воркер снова отвечает, recorder в течение минуты сам ставит такие встречи
на перерасшифровку (`worker_retry`).

Для пробы рядом с нативным воркером: `WORKER_PORT=17441` в `docker/.env` и `open_worker_port: 17441`.

### Ресурсы (Windows)

`worker`: `cpus: 4.0`, `memory: 4g`. Память не растёт с длиной встречи (дорожки читаются окнами по 5 мин):
встреча 2 ч 40 мин, 13 дорожек — пик ~1 ГБ.

### Автозапуск при входе в Windows

1. **Docker Desktop**: Settings → General → «Start Docker Desktop when you sign in».
2. **Recorder** — задача Планировщика в вашей сессии (не Windows-сервис: DPAPI):

   ```powershell
   cd C:\Users\IKotelnikov\Desktop\Projects\meeting-recorder
   cargo build --release -p mr-app
   .\scripts\autostart.ps1               # трей; -Service — без трея; -Remove — убрать
   ```
