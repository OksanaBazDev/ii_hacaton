# workplace — прототип ядра рабочего места

![Как устроено сейчас](docs/current-architecture.png)

Текущее состояние: [архитектура](docs/current-architecture.png) · [сквозной поток](docs/current-flow.png).
Старая схема решения: [architecture.png](docs/architecture.png).

Документы:

- [Спецификация ARM](docs/spec.md) — понятия, домен, потоки, решения, маппинг на прототип
- [Хакатон «ИИкузница»: насколько ложится](docs/hackathon-fit.md) — требования, эксперимент триажа, пробелы
- [Что переиспользовать из готовых проектов](docs/reuse-map.md) — OWA/Jira/Confluence MCP, Telegram, EWS
- [План разработки](docs/implementation-plan.md) — фазы, задачи, тесты, автономный режим
- [Прогресс](docs/progress.md) — что сделано, что осталось, блокеры
- [Итоговый отчёт](docs/final-report.md) — что построено, чем проверено, ограничения
- [Jira и Confluence: доступ](docs/atlassian-access.md) — где найдены ключи, что работает, dry-run
- [Созданные артефакты](docs/created-artifacts.md) — тестовые задачи и события, которые надо почистить
- [Проект оставшейся функциональности](docs/design-remaining.md) — планировщик, обучение, синхронизация, хуки
- [Сценарии: что проверено](docs/scenarios.md) — хакатон и созвон с Оксаной
- [Чат и MCP](docs/design-chat.md) — инструменты агента, голос, файлы, внешние MCP
- [100 сценариев](docs/scenarios-100.md) — что проверять и где кнопка
- [Тенанты: что разделено](docs/tenant-isolation.md) — данные тенанта против глобальных
- [Говорящий аватар](docs/avatar.md) — текст → голос → липсинк, запуск и OBS
- [Аватар в звонке Dion](docs/avatar-dion.md) — бот говорит голосом и показывает лицо
- [E2E-прогон](docs/e2e-report.md) — 77 проверок через UI и Telegram со скриншотами
- [Аудит UI](docs/ui-audit.md) — что где расположено и чего не хватало
- [Покрытие 100 сценариев](docs/scenario-coverage.md) — чем доказан каждый
- [Агентский рантайм: спайк](docs/agent-runtime.md) — SDK против своего цикла, результаты проверки
- [Разбор созвона 2026-11-26](docs/research/call-2026-11-26.md) — конспект и решения
- Схемы потоков: [приём](docs/diagrams/01-intake.png) · [человеческая задача](docs/diagrams/02-human-task.png) · [агентская задача](docs/diagrams/03-agent-task.png) · [агент встреч](docs/diagrams/04-meeting-agent.png)

SQLite + FTS5 (триграммы) + sqlite-vec. Источник данных для проверки — встречи из
`meeting-recorder`.

## Что уже работает

- **Почта** — чтение EWS из контейнера `mail-merge-sync`, воронка `source_signal`, дедуп.
- **Триаж** — предохранитель правилами + LLM, 5 действий, решения в `triage_decision`.
- **Telegram** — дайджест с планом дня и кнопками ✅/❌, утверждение протокола, маршрутизация по тенантам.
- **Календарь** — реальные события из EWS, план дня, защита слотов.
- **Протокол встречи** — саммари, решения, задачи, обещания с проверкой цитат; утверждение → задачи и письмо.
- **Агентские задачи** — очередь, черновик, ревью, отложить; телеметрия каждого шага.
- **Хуки** — правила по атрибутам задачи.
- **Второй руководитель** — тенант, чат, профиль из YAML.
- **Админка** — [`/admin.html`](http://127.0.0.1:4173/admin.html): задачи, очередь, черновики, хуки, телеметрия, тенанты, протоколы, календарь.

Подробности: [итоговый отчёт](docs/final-report.md), [прогресс](docs/progress.md).

## Новые команды

```sh
node --env-file=.env src/server.ts                 # UI и API
node --env-file=.env scripts/telegram-bot.ts       # бот слушает кнопки
node scripts/ingest-mail.ts develonica 20          # почта → сигналы
node scripts/triage-mail.ts develonica 20          # триаж
node scripts/sync-calendar.ts develonica 7         # календарь из EWS
node --env-file=.env scripts/send-digest.ts develonica
node scripts/protocol.ts <meeting_id> develonica 60
node --env-file=.env scripts/send-protocol.ts      # протокол в Telegram
node --env-file=.env scripts/agent-demo.ts develonica
node scripts/onboard.ts --id beta --name "Второй" --chat 999000111 --profile profiles/beta.yaml
```

## Статус методологии

Прототип ведётся **вне GRACE**: свои документы ([spec.md](docs/spec.md), research, smoke-тесты),
без `docs/*.xml`, контрактов в коде и `grace lint`. Это осознанный компромисс ради скорости
хакатона. Переход на GRACE (контракты модулей, граф знаний, план верификации) — после питча,
если проект продолжается.

## Быстрый старт

```sh
npm install
node src/cli.ts init
node src/cli.ts import "C:\Users\IKotelnikov\Desktop\Projects\meeting-recorder\data\meetings\2026-11-19_13-04-41_eedac6" --tenant alfa --project alfa-orchestrator
node src/cli.ts extract eedac6fb-596e-46fa-8058-77df42d9f7a9 --tenant alfa
node src/cli.ts list --tenant alfa
node src/cli.ts accept <id> --tenant alfa
node src/cli.ts search "команда" --tenant alfa --limit 5
node src/cli.ts search "что решили про фронтенд" --tenant alfa --expand
node src/cli.ts stats --tenant alfa
```

## Эмбеддинги

Провайдер выбирается автоматически, размерность подстраивается (таблица `segment_vec`
пересоздаётся при смене модели):

| Провайдер | Как включить |
|---|---|
| Локальный шлюз (bge_m3_embed, 1024) | включён по умолчанию, если слушает `127.0.0.1:3461` |
| Ollama (bge-m3) | `ollama pull bge-m3`, подхватится, если шлюза нет |
| Любой OpenAI-совместимый | `WORKPLACE_EMBEDDER=openai`, `WORKPLACE_EMBED_URL`, `WORKPLACE_EMBED_MODEL`, `WORKPLACE_EMBED_KEY` |
| Заглушка | `WORKPLACE_EMBEDDER=stub` (векторы отключаются, остаётся FTS) |

После смены модели — `node src/cli.ts reindex`.

## Атрибуция встреч

Тенант определяется по правилам, а не по умолчанию:

| Сигнал | Правило | Уверенность |
|---|---|---|
| почта участников | домен из `audio/ktalk.json`: `@develonica.ru` → Девелоника, `@alfabank.ru` → Альфа | 0.95 |
| `detection.trigger` | `dion` → Девелоника, `ktalk` → Альфа | 0.85 |
| заголовок | `orchestrator` → `alfa-orchestrator`, `mindstream` → `alfa-mindstream` | 0.5 |
| ручное переопределение | таблица `meeting_tenant_override` | 1.0 |

Заголовок уточняет проект, но не отменяет платформу: если расходятся — верим платформе.

Если сигналов нет или они противоречат друг другу, встреча получает `attribution_status =
'needs_review'` и попадает на вкладку **Разбор**. Там показана причина вопроса и **ближайшее
предложение**: по совпадению спикеров с уже размеченными встречами или по векторной близости
сегментов. Подтверждение создаёт запись в `meeting_tenant_override` — дальше правило
переопределения сильнее любых эвристик.
Пересчитать всё: `node src/reattribute.ts`. Поправить одну встречу:

```sh
node src/cli.ts attribute <meetingId> --tenant develonica --project dev-sdls-kazna --note "вручную"
```

Источник и уверенность пишутся в `meeting.attribution_source` / `attribution_confidence`
и в журнал `event`.

## Веб-интерфейс

```sh
node src/server.ts          # http://127.0.0.1:4173
```

Четыре экрана: **Обзор** (счётчики, распределение по типам, встречи по неделям),
**Встречи** (список с числом сегментов и извлечений, клик — расшифровка и извлечения рядом),
**Извлечения** (фильтр по типу, приём/отклонение кнопками), **Поиск** (FTS + векторы, `expand` —
расширение запроса), **Разбор** (встречи с неоднозначным тенантом), **Люди** (профили участников
из ВКС: имя, должность, почта, число встреч). Тенант переключается в шапке. Порт меняется через
`WORKPLACE_PORT`.

Профили участников берутся из `audio/ktalk.json` (`display_name`, `email`, `post`) и связываются
с репликами по имени говорящего.

Человек — глобальная сущность, идентичности копятся в `person_identity`, а виды идентичностей
живут в реестре `identity_kind` — новый вид добавляется строкой, без правки кода.

| Вид | Область | Нормализация |
|---|---|---|
| `email` | глобально | нижний регистр |
| `vk` | тенант | как есть |
| `telegram`, `slack`, `matrix`, `jira`, `gitlab`, `linkedin` | глобально | `@` отбрасывается, нижний регистр |
| `phone`, `whatsapp` | глобально | только цифры и `+` |
| `mattermost`, `teams`, `name` | тенант | нижний регистр, без пунктуации |

Порядок разрешения задаётся `priority` (почта → ВКС → телеграм → телефон → … → имя).

Новый вид заводится без правки кода:

```sh
node src/cli.ts kind-add skype "Skype" --scope global --priority 55 --normalizer handle
node src/cli.ts kind-disable skype
```

Или кнопкой «＋ вид» в карточке человека (`POST /api/identity-kind`). Поля: код (латиница,
2–32 символа), название, область (`global` / `tenant`), приоритет, нормализатор
(`handle` / `email` / `phone` / `text`).

Коннекторы находят человека через `resolveByIdentity(db, kind, value, tenantScope)` и
привязывают через `addIdentity(...)` — остальное подхватывается автоматически.

Свои идентичности: `node src/cli.ts ident <personId> <kind> <value> [--scope alfa]`
или кнопкой в карточке человека.

Слияние дублей:

```sh
node src/cli.ts dupes                      # кандидаты
node src/cli.ts merge <sourceId> <targetId>
```

Если у человека есть только имя (в звонке не было профиля), он сохраняется как есть, с
происхождением в `person_identity.source` — позже доклеивается, когда появится почта.

## Задачи

Задачи — база у нас, наружу уходят копии. Поля: заголовок, описание, проект, статус
(`open` / `in_progress` / `blocked` / `done` / `cancelled`), приоритет, срок, исполнитель,
происхождение (`source_extract_id`).

```sh
node src/cli.ts tasks --tenant alfa [--status open]
node src/cli.ts task-add "Заголовок" --tenant alfa --project alfa-orchestrator --priority high --due 2026-12-01
node src/cli.ts task-status <id> done
```

В интерфейсе — вкладка **Задачи**: фильтры по статусу, создание, переходы «в работу» и «готово».
Таблица `external_link` заранее заводит привязку к внешней системе (`system`, `external_id`, `url`):
когда появится мост в Jira, он будет писать туда, не меняя модель задачи.

## Досье человека

В карточке (`/api/person?id=...`) собирается всё: идентичности, теги, заметки, обязательства,
встречи.

- **Теги** — `person_tag`, свободные метки в пределах тенанта.
- **Заметки** — `person_note`, с видом `fact` (проверяемое) или `impression` (субъективное).
  Смешивать их в одном поле нельзя, поэтому вид обязателен.
- **Обязательства** — из таблицы `obligation`, в обе стороны («мы» / «нам»).

```sh
curl -X POST /api/person/note  -d '{"personId":"...","text":"...","kind":"fact"}'
curl -X POST /api/person/tag   -d '{"personId":"...","tag":"архитектор"}'
```

## Мост во внешние системы

Задача живёт у нас; наружу уходит копия через **коннектор**. Коннекторы — записи в таблице
`connector` (id, тип, конфиг, включён), а реализации типов — в `src/connectors.ts`.

| Тип | Что умеет | Конфиг |
|---|---|---|
| `file` | `task.push` | `{ "dir": "outbox" }` |
| `jira` | `task.push`, `task.pull` | `{ "baseUrl", "token", "email", "project", "issueType" }` |
| `webhook` | `task.push` | `{ "url", "headers": {...} }` |

В конфиге можно ссылаться на переменные окружения: `"token": "${JIRA_TOKEN}"` — токен не
попадёт в базу. Если поле не задано, Jira берёт `JIRA_BASE_URL` / `JIRA_TOKEN` / `JIRA_PROJECT`.

```sh
node src/cli.ts connectors
node src/cli.ts connector-add jira-alfa jira --config '{"baseUrl":"https://jira.example","project":"ABC","token":"${JIRA_TOKEN}"}'
node src/cli.ts connector-toggle jira-alfa off
node src/cli.ts task-push <id> --to jira-alfa
node src/cli.ts task-pull <id> --to jira-alfa
```

В интерфейсе — вкладка **Коннекторы**: добавление, состояние («готов» / «не настроен: причина»),
включение и выключение. На вкладке «Задачи» у каждой строки появляются кнопки по числу
включённых push-коннекторов.

Привязка хранится в `external_link` (задача, коннектор, внешний id, url, время синхронизации).

## Изоляция тенантов

Правило: **нет запроса без явного тенанта**. `--tenant` обязателен для `import`, `extract`,
`list`, `accept`, `reject`, `search`, `stats`; можно задать `WORKPLACE_TENANT`.

- у встречи есть `tenant_id`; сегменты и предложения наследуют его через встречу;
- импорт проверяет, что проект принадлежит указанному тенанту;
- `accept`/`reject` проверяют, что предложение из встречи этого тенанта;
- поиск фильтрует и FTS, и векторы по тенанту — чужой тенант возвращает пусто;
- `stats` считает только свой тенант.

Это логическая изоляция: один файл базы, но случайно «увидеть» чужое нельзя, не указав тенант
явно. Физическое разделение (файл на тенанта) — отдельное решение, цена — потеря сквозных запросов.

## Команды

| Команда | Что делает |
|---|---|
| `init` | создаёт дерево проектов (Девелоника, Альфа, бизнесы, личное) |
| `import <folder> [--project id]` | импортирует встречу: сегменты, люди, контакты, FTS, векторы |
| `extract <meetingId\|all>` | правила v0: задачи, решения, обещания, риски, вопросы |
| `list [--status proposed]` | предложения на ревью |
| `accept <id>` / `reject <id>` | подтверждение или отклонение |
| `reindex` | пересобирает векторы под текущую модель |
| `search <query> [--project id] [--limit n]` | гибридный поиск: FTS + векторы + RRF |
| `stats` | счётчики |

База по умолчанию — `workplace.db` (переопределяется `--db` или `WORKPLACE_DB`).

## Проверено

`node test/smoke.ts` — импорт реальной встречи (256 сегментов), извлечение (31 предложение),
принятие задачи, полнотекстовый поиск, повторный импорт (0 новых сегментов), повторное
извлечение (0 дублей). Проходит.

`npx tsc --noEmit` — чисто.

## Корпус (прогон 2026-11-24)

68 встреч из meeting-recorder, 19 750 сегментов, все с векторами `bge_m3_embed`.

| Тип | Кол-во | Средняя уверенность |
|---|---|---|
| задача | 1066 | 0.75 |
| риск | 873 | 0.75 |
| вопрос | 579 | 0.71 |
| решение | 561 | 0.74 |
| обещание | 328 | 0.78 |

Две встречи без извлечений — пустая запись и короткий созвон без содержания.
Точных дублей по тексту нет.

## Ограничения текущей версии

1. **Извлечение — LLM `k3`** через локальный шлюз `127.0.0.1:3461` (OpenAI-совместимый).
   Замер: `k3` ~7 с на 10 реплик, `kimi-for-coding` ~9 с, `k3.1-pro` ~27 с и срыв —
   поэтому по умолчанию `k3`; `k3.1-pro` включается через `WORKPLACE_LLM_MODEL`.
   Фолбэки: DeepSeek по ключу, `WORKPLACE_LLM_PROVIDER=ollama` — локальный Qwen3-4B.
   `--rules` — офлайн-заглушка без LLM.
2. **Эмбеддинги настоящие**: `bge_m3_embed` (1024) через тот же шлюз, 256 сегментов
   пересобираются за секунды. Векторный поиск работает; `stub` остаётся только как аварийный
   режим без сети.
3. **Нормализация спикеров примитивная**: display name → id, «Вы» → `self`. Омонимы и
   «Иванов И.» не сливаются (M-07).
4. **Изоляция логическая, не физическая** — один файл базы; тенант проверяется на уровне
   запросов, но не отделён файлом.
5. **Нет UI**: только CLI и SQL.

## Что дальше

1. Заменить правила на LLM-извлечение через агента (шаг `agent` в потоке).
2. Докачать `bge-m3` и пересобрать векторы: `ollama pull bge-m3`, затем `reindex`.
3. Перенести в cordis-сервисы (`store`, `scheduler`, `executor`) и мост в DSH.

















