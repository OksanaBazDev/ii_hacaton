# Передача проекта: демо-стенд «Цифровой аватар руководителя»

Документ для разработчика, который продолжит проект. Секреты — в `CREDENTIALS.md` рядом.

## 1. Что это

Демо-стенд рабочего места руководителя: письма → сигналы → решения → протоколы → задачи/встречи, плюс цифровой аватар и запись встреч.

Стенд развёрнут на сервере `186.243.219.9` (Debian 13, 8 CPU, 23 ГБ RAM, 50 ГБ диска).

```
http://186.243.219.9          — веб-интерфейс, basic auth demo/demo
http://186.243.219.9/avatar/  — цифровой аватар
```

Тенанты: `work` («Работа», все демо-данные), `personal` («Личное», пустой).

## 2. Что где лежит на сервере

| Путь | Что |
|---|---|
| `/opt/workplace` | исходники workplace + compose + Caddyfile |
| `/opt/workplace/deploy/docker-compose.yml` | app, caddy, telegram |
| `/opt/workplace/deploy/.env` | секреты и настройки (LLM, Telegram, Яндекс, Atlassian) |
| `/opt/workplace/secrets/` | avatar.env, mail.env, atlassian.env |
| `/opt/avatar` | Python-сервис аватара (venv в `.venv`) |
| `/opt/meeting-recorder` | Linux-порт recorder + worker + bot |
| `/root/xray-vless.json` | конфиг v2ray/xray |

Docker:

| Контейнер | Что | Порты |
|---|---|---|
| `workplace-demo-app-1` | Node workplace | 4173 (внутри) |
| `workplace-demo-caddy-1` | Caddy, basic auth | 80, 443 |
| `workplace-demo-telegram-1` | Telegram-бот | — |
| `mr-lx-recorder` | recorder | 127.0.0.1:17340 |
| `mr-lx-worker` | STT GigaAM | 127.0.0.1:17341 |
| `mr-lx-bot` | Chrome-бот | 127.0.0.1:17342 |
| `xray-test` | v2ray/xray | 172.17.0.1:10808/10811 |

Systemd: `avatar.service` (порт 8770, слушает 0.0.0.0, доступен через Caddy `/avatar/`).

Тома: `workplace-demo_workplace-data` (SQLite `workplace.db`), `workplace-files` (outbox), `caddy-data`.

## 3. Команды эксплуатации

```bash
ssh root@186.243.219.9

# workplace
cd /opt/workplace
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f app
docker compose -f deploy/docker-compose.yml up -d --build app
docker compose -f deploy/docker-compose.yml restart caddy

# аватар
systemctl status avatar
systemctl restart avatar
journalctl -u avatar -n 100 --no-pager

# recorder
cd /opt/meeting-recorder
docker compose -f docker/compose.linux.yml --env-file docker/.env.linux ps
curl -s http://127.0.0.1:17340/health
curl -s http://127.0.0.1:17342/health

# xray
docker ps | grep xray
docker logs xray-test --tail 50
```

Пересборка после правок кода: скопировать изменённые файлы в `/opt/workplace`, затем `docker compose -f deploy/docker-compose.yml up -d --build app`.

## 4. Данные и БД

SQLite: `/app/data/workplace.db` внутри `workplace-demo-app-1`, том `workplace-demo_workplace-data`.

Демо-данные (тенант `work`):

- 5 встреч, 928 сегментов расшифровок;
- 12 человек;
- 16 извлечений, 5 протоколов;
- 15 задач (12 из датасета + 3 Jira KAN);
- 80 писем из синтетического датасета + 80 решений;
- календарь на декабрь 2026;
- живые письма Яндекса (автосинк).

Бэкап:

```bash
docker compose -f /opt/workplace/deploy/docker-compose.yml stop app telegram
docker run --rm -v workplace-demo_workplace-data:/data -v /root:/backup alpine \
  sh -c 'cp /data/workplace.db /backup/workplace-$(date +%F).db'
docker compose -f /opt/workplace/deploy/docker-compose.yml start app telegram
```

Восстановление: остановить app/telegram, удалить `workplace.db*` в томе, положить файл, запустить.

## 5. Интеграции

| Интеграция | Как работает | Секреты |
|---|---|---|
| DeepSeek | API `https://api.deepseek.com/v1`, модель `deepseek-chat` (vision/OCR) | `WORKPLACE_LLM_KEY` |
| Telegram | long polling через `curl` + v2ray, тот же токен | `TELEGRAM_*` |
| Яндекс.Почта | IMAP 993, SMTP 465 через прокси | `YANDEX_*` |
| Яндекс.Календарь | CalDAV `caldav.yandex.ru` | `YANDEX_CALDAV_PASSWORD` |
| Jira | REST API Cloud, Basic auth, прокси | `ATLASSIAN_*` |
| Confluence | REST API `/wiki`, Basic auth, прокси | `ATLASSIAN_*` |
| v2ray | SOCKS 10808 / HTTP 10811 на docker bridge | `xray-vless.json` |

Автосинк каждые 5 минут (`AUTO_SYNC_MINUTES`): почта, календарь, Jira. Логи: `[auto-sync][...]`.

Утренний дайджест в Telegram: кнопка «Собрать и отправить» на вкладке «Сценарии» → `POST /api/scheduler/run {job:"morning"}`.

## 6. API для интеграций

```
GET  /api/tenants
GET  /api/overview?tenant=work
GET  /api/meetings?tenant=work
GET  /api/people?tenant=work
GET  /api/agent/tasks?tenant=work
GET  /api/extracts?tenant=work
GET  /api/protocols?tenant=work
GET  /api/calendar/events?tenant=work&from=...&to=...
POST /api/chat?tenant=work          {"text":"..."}
POST /api/scheduler/run?tenant=work {"job":"morning"}
GET  /api/yandex/status
POST /api/yandex/mail/sync?tenant=work
POST /api/yandex/mail/send          {"to":"...","subject":"...","body":"..."}
POST /api/yandex/calendar/sync?tenant=work
POST /api/yandex/calendar/create    {"summary":"...","start":"...","end":"..."}
GET  /api/atlassian/status
POST /api/atlassian/jira/search     {"jql":"project = KAN"}
GET  /api/atlassian/confluence/search?query=...
POST /api/atlassian/import/jira?tenant=work
POST /api/atlassian/confluence/seed-protocols?tenant=work
GET  /avatar/
POST /avatar/api/speak              {"text":"..."}
```

## 7. MCP-инструменты агента

`search_kb`, `person_summary`, `person_meetings`, `find_project`, `calendar_today`, `meetings_today`, `stats`, `list_tasks`, `create_task`, `move_task`, `jira_search`, `jira_issue`, `confluence_search`, `protocols`.

## 8. Аватар

- Python FastAPI, `/opt/avatar`, systemd `avatar.service`.
- Голос Fish Audio (`fish:stream`), рендер Simli.
- Страница: `/avatar/`, поток для OBS: `/avatar/stream?clean=1`.
- API: `/avatar/api/info`, `/avatar/api/speak`, `/avatar/api/stop`.
- Ключи: `secrets/avatar.env`.

## 9. Recorder

- Linux-порт лежит в `/opt/meeting-recorder`, compose `docker/compose.linux.yml`, env `docker/.env.linux`.
- Гостевой вход в Dion по коду (`MR_GUEST_CODE=166144`), без кредов и DPAPI.
- Порты: recorder 17340, worker 17341, bot 17342 (все локальные).
- Отправить бота: `curl -X POST http://127.0.0.1:17340/ktalk/bot -d '{"url":"https://dion.vc/event/<slug>"}'`.
- Живая встреча на реальном SFU ещё не проверялась — только smoke и ingest.

## 10. Известные ограничения и что дальше

1. **Протокол end-to-end** (вопрос → новый протокол → утверждение в TG → отправка в Яндекс → задачи/встречи) собран частично, сквозной прогон не делали.
2. **Второй профиль руководителя** не создан; профили лежат в `profiles/*.yaml`.
3. **Недельный подсчёт освобождённых часов** не выведен в UI.
4. **Recorder на живой встрече** не проверен; нужен тест с реальным Dion.
5. **Аватар в конференции** — страница работает; отдельный Chrome-рендерер для встраивания в meeting-recorder не поднят.
6. **Outlook** — consumer-аккаунт, basic auth отключён, не используется. Яндекс полностью заменяет.
7. **Секреты** лежат в `.env` и `secrets/`; после передачи сменить все токены и пароли.
8. **Caddy** без HTTPS/домена — только IP и basic auth.

## 11. Что передаётся

- `handover/CREDENTIALS.md` — все доступы и токены.
- `handover/server.env`, `handover/secrets/` — копии серверных секретов.
- `handover/xray-vless.json` — конфиг прокси.
- `handover/workplace-src.tar.gz` — исходники workplace (без node_modules и данных).
- `handover/meeting-recorder-src.tar.gz` — Linux-порт recorder.
- `handover/avatar-demo-src.tar.gz` — исходники аватара.
- Сам сервер `186.243.219.9` — рабочий стенд.

## 12. Первые шаги для нового разработчика

1. Зайти на сервер, проверить `docker compose ps`, `systemctl status avatar`.
2. Открыть `http://186.243.219.9` (demo/demo), пройти вкладку «Сценарии».
3. Прочитать `CREDENTIALS.md`, сменить root-пароль и basic auth.
4. Прогнать утренний план, разбор почты, протокол, календарь, аватар.
5. Дальше — закрыть пункты из раздела 10.
