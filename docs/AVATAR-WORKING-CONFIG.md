# Рабочая конфигурация аватара

Зафиксировано: **30.11.2026, 14:15 MSK**.

Статус: **РАБОТАЕТ**.

## Что работает

- `http://186.243.219.9/avatar/` — аватар отображается и говорит.
- В Dion бот показывает **статичное фото** «Руководитель».
- Страница `/avatar/` и Dion используют разные режимы и не конфликтуют.

## Конфигурация

### Страница аватара

`/opt/avatar/.env`:

```env
RENDERER=simli
```

Страница `/avatar/`:

- iframe: `/avatar/stream?clean=1&sound=1&v=6`;
- WebSocket: `/avatar/ws`;
- при клике «Включить звук» Simli запускается повторно;
- если Simli не стартует за 10 секунд, остаётся фото.

### Бот в Dion

`/opt/meeting-recorder/docker/.env.linux`:

```env
AVATAR_URL=http://172.17.0.1:8770
AVATAR_STREAM_URL=
MR_FAKE_VIDEO=/home/node/avatar.y4m
```

Поведение:

- видео — fake camera с фото;
- Simli в Dion не используется;
- звук идёт через аудиомост;
- страница `/avatar/` не занимает сессию Dion.

## Ограничения

- Одна активная Simli-сессия.
- Не открывать одновременно `/avatar/`, `/avatar/stream` и OBS Browser Source.
- Не запускать второй экземпляр avatar-сервиса.
- Для Dion не включать `AVATAR_STREAM_URL`.

## Если страница перестала работать

1. Закрыть все вкладки `/avatar/` и `/stream`.
2. Перезапустить сервис:
   ```bash
   systemctl restart avatar
   ```
3. Открыть `http://186.243.219.9/avatar/`.
4. Нажать «Включить звук».

## Если в Dion чёрный экран

1. Убедиться, что `AVATAR_STREAM_URL` пустой.
2. Перезапустить бота:
   ```bash
   docker restart mr-lx-bot
   ```
3. Проверить:
   ```bash
   docker logs mr-lx-bot --tail 30 | grep -E 'guest joined|static video'
   ```

## Не менять без необходимости

- `RENDERER=simli` на странице;
- пустой `AVATAR_STREAM_URL` для Dion;
- путь `/avatar/ws` в `stream.html`.
