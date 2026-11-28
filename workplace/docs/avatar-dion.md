# Аватар в звонке Dion — рабочая схема

Обновлено: 2026-11-27. Проверено живьём в `https://dion.vc/event/ivan-kotelnikov`.

## Итоговая архитектура

```
avatar-renderer :8780         отдельный Chrome, только Simli
  └─ держит Simli-сессию, получает PCM, рисует губы
  └─ шлёт непрерывную тишину 100 мс, чтобы не замирал
  └─ отдаёт последний кадр JPEG по GET /frame.jpg

Chrome бота (Dion, гость «Аватар»)
  └─ тянет /frame.jpg 10 раз/с → canvas 768×768 → captureStream()
  └─ микрофон: PCM голоса (Fish) → WebAudio
  └─ replaceTrack в sendonly-трансмиттеры Dion
```

Ключевое: Simli живёт в отдельном процессе Chrome; созвон — в своём. Конфликт WebRTC
из-за двух сессий в одном браузере устранён.

## Кастомный аватар

| Поле | Значение |
|---|---|
| face id | `0999a92e-cae2-4b5f-9e90-1084d576ab38` |
| создан | 2026-11-26 22:13:45 UTC |
| приватный | да, владелец — мы |
| исходник | `data/avatar_square.png`, `data/media/avatar_16x9.png` |

Face id прописан в `vendor/avatar-demo/.env` → `SIMLI_FACE_ID`.

Важно: Python-сервис аватара читает `.env` только при старте, поэтому после смены
face id его надо перезапускать. Рендерер теперь минтит токен Simli **сам**, напрямую
через `POST https://api.simli.ai/compose/token`, и от кэша сервера не зависит.

## Кадр (зафиксировано 2026-11-27)

- рендерер: viewport **1024×576**, `object-fit: cover`, `object-position: 50% 50%`;
- холст: **1024×576**, зум **1.24**, сдвиг вправо **11 %**, «дыхание» ±0.4 % каждые 80 мс;
- ровно **один** таймер перерисовки (второй даёт мерцание «зум/без зума» 10 раз в секунду);
- чёрные idle-кадры Simli (JPEG < 5 КБ) не рисуются: холст держит последний живой кадр;
- watchdog: перезапуск сессии, если `videoWidth = 0` дольше 20 с или кадров нет 60 с.

## Безопасность камеры

Chrome бота запускается с:

```
--use-fake-device-for-media-stream
--use-file-for-fake-video-capture=clients/ktalk-bot/assets/avatar-loop.y4m
--use-file-for-fake-audio-capture=clients/ktalk-bot/assets/silence.wav
```

Системная камера и микрофон в цепочке не участвуют: даже при включении камеры Dion
получает файл-заглушку, а не живого человека.

## Вопросы голосом (слушатель)

Аватар отвечает, когда к нему обращаются в встрече. Речь берётся из живой расшифровки
meeting-recorder (`data/meetings/<id>/meeting.md`), отдельный микрофон не нужен.

```powershell
cd C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace
node --env-file=.env scripts/avatar-listener.ts `
  --tenant develonica --project dev-sdls
```

- ловит обращения «аватар», «ассистент», «иван»;
- вопрос уходит в `POST /api/avatar/answer` с тенантом и проектом;
- ответ строится по базе знаний в рамках проекта и озвучивается через `:8770`.

Из админки (вкладка «Аватар») есть кнопки «слушать встречу» / «стоп» и поле проекта:
они запускают тот же слушатель через `POST /api/avatar/listen/start`.

Проверка (без озвучки):

```powershell
node --env-file=.env scripts/avatar-listener.ts --file docs/e2e/meeting-qa-test.md --once --no-speak
```

Пример разницы скоупа: вопрос «какие протоколы есть?» без проекта вернул 3 протокола,
с `projectId=dev-sdls` — «в проекте протоколов нет». Это подтверждает изоляцию.

Контракт и ограничения: [avatar-qa.md](avatar-qa.md).

## Запуск

```powershell
# 1) голосовой сервис (Fish)
cd C:\Users\IKotelnikov\Desktop\Projects\my-agentic-workspace\workplace
node --env-file=.env src/server.ts

# 2) рендерер Simli (отдельный Chrome)
npm run avatar:renderer
# сессия: POST http://127.0.0.1:8780/start

# 3) бот в Dion гостем по коду
cd C:\Users\IKotelnikov\Desktop\Projects\meeting-recorder
$env:AVATAR_URL="http://127.0.0.1:8770"
$env:AVATAR_GUEST_CODE="166144"
node clients\ktalk-bot\bot.js "https://dion.vc/event/ivan-kotelnikov"
```

Фразу отправляет кнопка «сказать» в админке, «озвучить» у протокола или `/say` в боте.

## Ограничения

1. Simli Free: 50 минут/мес, одна сессия; watchdog перезапускает сессию при пропаже видео.
2. Код гостя одноразовый/срочный — при смене обновить `AVATAR_GUEST_CODE`.
3. Кадр 1024×576, ~10 кадров/с: картинка мягче, задержка губ ~150–250 мс.
4. Проверено с одним реальным участником (хост).
5. Скриншоты: `docs/e2e/custom-cover2.jpg`, `dion-idle-anim.png`, `canvas-square.png`.
