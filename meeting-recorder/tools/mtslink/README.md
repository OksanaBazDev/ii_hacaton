# MTS Link — разведка и статус

**Статус 2026-11-26: в работе, НЕ проверено end-to-end.** На живых вебинарах найдены аудиодорожка
и спикеры; hello/track_add дошли до recorder, но ненулевой WAV и транскрипт ещё не получены.

## Протокол

MTS Link использует Webinar/Mediasoup, не Jitsi. Ссылка `/j/<brand>/<event>/<stage>/<sessionId>`,
где stage = `beforeevent` | `session` | `stream-new`. `sessionId` определяет комнату. Переход
`beforeevent → stream-new` не является выходом.

- Входящий звук: одна дорожка `asv2_<mixer>_0`, общий микс эфира. Анализатором подтверждён реальный PCM.
- DataChannel `test`: `switchers` + `mixed`, VAD микшера. Идентификаторы не являются участниками.
- Ведущие и говорящий: `[data-testid="vcsItem"]`; активная рамка —
  `[data-testid="VcsItemSoundBorder.Active"]`; имя — `span[title]`.
- Свой userId: `GET /api/login`; слушатели не добавляются в ростер, только ведущие.

## Сложности

MTS запрещает `blob:` AudioWorklet через CSP. Для расширения подготовлен
`clients/ktalk-extension/mtslink-worklet.js` (web-accessible resource). Изолированный CDP Chrome
запускается с `--disable-web-security`; это НЕ настройки личного Chrome. Перехват ответов и отдельный
CDP-binding для worklet оказались нестабильными и удалены.

## Проверка завтра

1. `powershell -ExecutionPolicy Bypass -File tools/mtslink/launch-debug-browser.ps1 -Url <ссылка>`
2. `node tools/mtslink/cdp-autocap.mjs`
3. При необходимости `node tools/mtslink/cdp-eval.mjs "location.reload()"` и ввод имени/вход гостем.
4. Проверить `track_add`, `tap через AudioWorklet`, `PCM > 0`, реальный WAV в `data/meetings/.../audio`.
5. Транскрипт с именами, затем `POST /ktalk/bot` и автовыход. До этого не считать поддержку готовой.

Диагностический Chrome и node остановлены после сеанса. Тестовые папки без аудио не удаляем без
разрешения пользователя.
