# MEETING-WATCHER — автоматический протокол после встречи

## Что сделано

Watcher проходит цепочку:

```
meeting.json.status = ready
        ↓
importMeeting (segments.jsonl → meeting/segment)
        ↓
runProtocol (LLM → protocol.proposed)
        ↓
sendProtocol (PDF + кнопки в Telegram)
        ↓
meeting_watcher.status = done
```

## Файлы

| Файл | Назначение |
|---|---|
| `src/meeting-watcher.ts` | чистая логика watcher, идемпотентность, состояние |
| `scripts/meeting-watcher.ts` | CLI: tenant, DB, chat, запуск |
| `deploy/docker-compose.yml` | bind-mount `/opt/meeting-recorder/data` → `/meeting-data:ro` |
| `/etc/systemd/system/meeting-watcher.service` | один прогон watcher |
| `/etc/systemd/system/meeting-watcher.timer` | запуск каждые 2 минуты |

## Состояние и идемпотентность

Таблица `meeting_watcher`:

| Поле | Смысл |
|---|---|
| `meeting_id` | id встречи из `meeting.json` |
| `status` | `processing` / `done` / `error` |
| `protocol_id` | созданный протокол |
| `message_id` | сообщение Telegram |
| `attempts` | число ошибок |
| `last_error` | последняя ошибка |

Правила:

- `done` — больше не трогаем;
- `error` с `attempts >= 3` — пропускаем, чтобы не спамить;
- протокол со статусом `approved` считается уже обработанным вручную — watcher не перегенерирует и не отправляет;
- один прогон обрабатывает не больше всех найденных ready-встреч; systemd-таймер запускает раз в 2 минуты, `flock` не даёт двум прогонам пересечься.

## Где смотреть

```bash
# последний прогон
journalctl -u meeting-watcher.service -n 30 --no-pager

# таймер
systemctl status meeting-watcher.timer --no-pager

# очередь watcher в БД
docker exec workplace-demo-app-1 node -e \
  "const D=require('better-sqlite3');const d=new D('/app/data/workplace.db');console.log(d.prepare('select * from meeting_watcher order by updated_at desc').all())"

# ручной прогон
systemctl start meeting-watcher.service
```

## Проверка на фикстуре

Тест на копии БД (`/tmp/watch.db`) и фикстуре:

```
первый прогон: scanned=1 imported=1 protocols=1 sent=1
второй прогон: scanned=1 imported=0 protocols=0 sent=0 skipped=1
state: status=done, message_id=999
```

То есть повторный запуск не создаёт второй протокол и не отправляет второе сообщение.

## Ограничения и риски

1. **App-контейнер видит данные только через mount** `/meeting-data`; если mount убрать — watcher вернёт `scanned=0`.
2. **LLM-генерация может быть долгой**; systemd `TimeoutStartSec=900`, `flock` исключает параллельный запуск.
3. **Окно сбоя**: если процесс упадёт между отправкой и записью `done`, сообщение может уйти повторно. Для демо принято; для продакшна нужен outbox/idempotency key Telegram.
4. **Ручной протокол**: если протокол уже `approved`, watcher считает его обработанным и не отправляет; если он был создан, но не отправлен — watcher отправит.
5. **Нет встреч** — watcher просто пишет `scanned=0`, это нормально.
6. **Данные встреч** читаются read-only; watcher не меняет файлы recorder.
7. **Recorder должен реально создать `/meeting-data/meetings/<id>/meeting.json` со статусом `ready`**; до транскрибации watcher ничего не делает.

## Ручной поток не сломан

`node src/batch.ts import --tenant work` и `/newprotocol <meetingId>` продолжают работать. Watcher использует те же `importMeeting` и `runProtocol`, но ведёт своё состояние в `meeting_watcher`.
