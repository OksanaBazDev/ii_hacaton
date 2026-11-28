# Бэклог: коннекторы SaluteJazz, Zoom, Google Meet, MS Teams

Статус: **разведка сделана, к реализации не приступали** (решение 2026-10-27: «пока не надо, понадобится в будущем»).
Готовые коннекторы и их схема — Контур.Толк, Dion, Яндекс Телемост: `clients/ktalk-extension/*-main.js`,
бот-демон `clients/ktalk-bot/daemon.js`, общий CDP-движок `tools/ktalk/cdp-core.mjs`.

## Как устроен любой наш коннектор (повторяем то же)

1. **MAIN-скрипт** `clients/ktalk-extension/<platform>-main.js` (в расширении — content script, в боте — CDP-впрыск):
   хуки `RTCPeerConnection` / `WebSocket` (во всех фреймах, если звонок в iframe), захват PCM через AudioWorklet,
   участники/присутствие/«кто говорит» из сигналинга или DOM, выход/смена встречи, `__mrKtalkLive` / `__mrKtalkLeave`
   (в верхнее окно, если звонок в iframe — см. `publish` в telemost-main.js).
2. **Звук:** если у каждого участника своя дорожка — `per_speaker` + привязка `track_identity`; если общий
   микс — одна `mixed`-дорожка + события `dominant_speaker` с `track_id` и `t_ms` = позиция в миксе
   (воркер режет фразы: `split_by_timeline`, python-worker/meeting_recorder/transcript.py).
3. **Транспорт:** CDP-binding `__mrIngestRelay` (бот) → мост расширения → прямой WS. `source=bot` при наличии binding
   (арбитраж «расширение главнее бота» — mr-ktalk ingest, `set_suspended`).
4. **Подключение:** `PLATFORMS` в cdp-core.mjs, `platformOf`, манифест (matches/host_permissions/all_frames),
   `sw.js` (повторный впрыск моста), демон (`URL_RE`, `JOIN_*`, нормализация ссылки, права mic/camera = denied,
   куки или гость), панель `crates/mr-app/ui/ktalk.js`.
5. **Разведка:** отдельный отладочный Chrome на своём порту (`tools/<platform>/launch-debug-browser.ps1`),
   `tools/dion/cdp-recon.mjs` (лог WS/DC/треков/fetch, полные кадры), затем `tools/<platform>/cdp-autocap.mjs`
   (путь бота) для проверки захвата. Тест — всегда живой звонок вдвоём (гость из инкогнито/телефона).

Главный донор знаний — **[Vexa](https://github.com/Vexa-ai/vexa)** (Apache-2.0): модули
`core/meetings/modules/{zoom,gmeet,teams}-capture` (кто говорит, захват) и `core/meetings/modules/join/src/{zoom,googlemeet,msteams}`
(вход, зал ожидания, выход, селекторы). С Телемостом это сработало: протокол Goloom и селекторы взяты из их PR #1735.

## Zoom

- **Вход (веб-клиент):** `https://<x>.zoom.us/j/<id>?pwd=…` → `https://app.zoom.us/wc/<id>/join?pwd=…`
  (Vexa `join/src/zoom/join.ts: buildZoomWebClientUrl`; брендированные порталы не переписывать).
  Имя гостя → выключить mic/cam в превью → Join; возможен зал ожидания; кнопки «Allow» на разрешения.
- **Звук:** по WebRTC-дорожке на участника (Vexa: «5 streams / 5 speakers, 0 remaps») — лучше Dion/Телемоста.
- **Имена:** Zoom не говорит, чья дорожка. Vexa: DOM активного говорящего (опрос ~250 мс,
  `[class*="single-"][class*="-container__video-frame"]` + футер с именем) + **голосование** дорожка↔имя
  (`zoom-capture/src/track-name-resolver.ts`: «громкая дорожка + ровно одна подсвеченная плитка» = голос;
  гистерезис margin=3, 1:1 по идентичности, исключение себя, «Спикер A/B» для неназванных).
  Слабое место: подсветка запаздывает и залипает при демонстрации экрана.
- **Сначала проверить в разведке:** нет ли в сигналинге Zoom точной карты дорожка/ssrc → участник
  (как AudioSourcesMap в Толке) — тогда голосование не нужно.
- **Не наш путь:** Zoom Meeting SDK ([abarias/zoom-bot](https://github.com/abarias/zoom-bot) — точные id,
  но приложение в Marketplace + разрешение организатора на запись), RTMS ([zoom/arlo](https://github.com/zoom/arlo) —
  админ аккаунта + одобрение приложения).
- **Сложность:** средняя (звук отличный, имена — эвристика).

## Google Meet

- **Звук:** каждый входящий канал — отдельный `<audio>` (живой MediaStream), но каналы — **анонимный пул**
  самых громких (канал ≠ человек).
- **Имена:** «свечение» плитки говорящего; Vexa штампует каждый кусок PCM именем, подсвеченным в этот момент
  (`gmeet-capture`: `pickBoundName` — имя только когда подсвечена ровно одна плитка; `GmeetChannelBinder` —
  корреляция энергии канала и свечения). Сигналинг — бинарный protobuf, только DOM.
- **Бот:** ⚠️ трудно. Google ловит автоматизацию (reCAPTCHA, «You can't join this video call»); Vexa эмулирует
  живой ввод (`join/src/googlemeet/humanized`, X11-мокап). Гостя впускает организатор (knock).
- **Расширение** в личном Chrome — реально и надёжно (пользователь сам на встрече, антибот не мешает).
- **Сложность:** расширение — средняя; бот — высокая, возможно не делать.

## Microsoft Teams

- **Звук:** одна общая дорожка (как Dion/Телемост) → наш `mixed` + таймлайн.
- **Кто говорит:** DOM — рамка громкости `[data-tid="voice-level-stream-outline"]`, обёртки потоков
  `[data-stream-type][data-tid]` (Vexa `teams-capture`: селекторы участников/имён/id). У Vexa в Teams также есть
  «CSRC spine» — говорящие по RTP contributing sources общего потока (`RTCRtpReceiver.getContributingSources()`)
  → **проверить в разведке**: если CSRC сопоставляются с участниками, это точнее DOM.
- **Бот:** teams.microsoft.com / teams.live.com, «Продолжить в этом браузере», зал ожидания; политика организации
  может запрещать анонимный вход → редирект на login.microsoftonline (Vexa `msteams/auth-redirect.ts` —
  терминальная ошибка, а не таймаут).
- **Сложность:** ниже остальных — почти копия Телемоста.

## SaluteJazz (Сбер, salutejazz.ru/calls)

- **Готовых открытых интеграций нет** (GitHub пусто; коммерческий бот — [mymeet.ai](https://mymeet.ai/blog/mymeet-ai-salutejazz-integration)).
- **Ключевая находка: Jazz построен на Jitsi (lib-jitsi-meet) — как Контур.Толк.** В официальном
  [@salutejs/jazz-sdk-web](https://www.npmjs.com/package/@salutejs/jazz-sdk-web) 26.11.23 (`dist/index.js`, `index.d.ts`):
  `JitsiXmppEvents`, `JitsiRemoteTrack` (`userID`, `ssrc`, `p2p`), `rtc.dominant_speaker_changed`, jitsi-videobridge,
  `xmpp-websocket`, и — главное — те же colibri-сообщения, что в Толке: `AudioSourcesMap` (ssrc → владелец),
  `DominantSpeakerEndpointChangeEvent`, `EndpointMessage`; presence с `nick`.
- **Значит:** звук по дорожке на участника + ТОЧНАЯ привязка имён (как в Толке), без эвристик.
  Основа — `clients/ktalk-extension/inject-main.js`: поменять проверку хоста, формат личности в presence
  (у Толка `user-info` JSON с key; у Jazz `user-info` нет — видимо ник/свой элемент, смотреть в разведке),
  свой ключ участника (у Толка `ext_sub` из OIDC), id комнаты из URL. Гости/P2P вдвоём уже обработаны.
- **Официальный SDK** (комнаты, потоки участников, `dominantSpeakerChanged`, `getParticipantMediaSource`) требует
  SDK Key с developers.sber.ru и транспортный токен ([демо](https://github.com/salute-developers/jazz-web-sdk-demo)) —
  наш браузерный путь без ключей проще; SDK — полезный справочник по событиям.
- **Бот:** вход по ссылке (гостем или куками учётки — как решим), зал ожидания возможен.
- **Сложность:** низкая — ближайший родственник уже работающего коннектора.

## Порядок, если понадобится

0. **SaluteJazz** (тот же Jitsi, что Толк — минимум работы) → 1. Teams (почти как Телемост) →
2. Zoom (лучший звук, эвристика имён) → 3. Meet (сначала только расширение).
Перед стартом: какие платформы реально используются, тестовый аккаунт/встреча, второй участник.

## Прочие найденные проекты (справочно)

- [screenappai/meeting-bot](https://github.com/screenappai/meeting-bot) — запись Meet/Zoom/Teams, без имён.
- [GKhotyan/meeting-assistant](https://github.com/GKhotyan/meeting-assistant) — Zoom-рекордер на коде Vexa.
- [Meeting-BaaS](https://github.com/Meeting-Baas) — API ботов, облачные STT.
- [AiXenix/bb-plugin-meetings](https://github.com/AiXenix/bb-plugin-meetings) — Zoom/Meet/Телемост/Jitsi, GigaAM v3.
- [Recall.ai: How to build a Zoom bot](https://www.recall.ai/blog/how-to-build-a-zoom-bot) — SDK vs браузер.
