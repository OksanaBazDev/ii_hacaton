# Прогресс реализации

Обновлено: 2026-11-26. **P0 и P1 закрыты**, кроме GRACE (H3), отложенного решением пользователя.
Сводка: [final-report.md](final-report.md).

## Сделано

| ID | Задача | Артефакты | Тесты |
|---|---|---|---|
| F1 | `vendor/` и правила копирования | `vendor/README.md` | — |
| F2 | `npm run check` (tsc + unit + contract) | `package.json`, `tests/all.test.ts` | 67 |
| F3 | MCP-клиент stdio | `src/connectors/mcp.ts`, `tests/fixtures/fake-mcp-server.ts` | 4 |
| F4 | Обёртка агента (SDK, шлюз, tracing off, maxTurns) | `src/agent/run.ts` | — |
| F5 | Схемы результатов (zod) | `src/agent/schemas.ts` | — |
| F6 | Политика: чувствительные категории, allow-list, апрувы | `src/agent/policy.ts` | 11 |
| M1 | Почта через контейнер mail-merge-sync (EWS) | `src/connectors/mail.ts`, `vendor/mail_bridge/fetch_mail.py` | — |
| M2 | Единая воронка сигналов | `src/ingest/signals.ts`, `src/ingest/mail.ts` | 3 |
| M3 | Триаж: предохранитель + LLM + схема | `src/agent/tasks/triage.ts` | — (проверен на 20 реальных письмах) |
| M4a | Парсер ICS | `src/ingest/calendar.ts` | 14 |
| M4b | Хранилище календаря | `src/ingest/calendar-store.ts` | 7 |
| M5 | План дня | `src/agent/tasks/day-plan.ts` | 8 |
| T1 | Клиент Telegram Bot API | `src/connectors/telegram.ts` | 6 |
| T2a | Формат утреннего дайджеста | `src/agent/tasks/digest.ts` | 12 |
| T2b | Отправка дайджеста в Telegram | `src/api/telegram.ts`, `scripts/send-digest.ts` | 3 |
| T3 | Кнопки approve/reject, polling, создание задач | `src/api/telegram.ts`, `scripts/telegram-bot.ts` | 3 |
| P1 | Протокол встречи: саммари, решения, задачи, обещания с цитатами | `src/agent/tasks/protocol.ts` | 5 |
| P2 | Публикация протокола: задачи + черновик письма, идемпотентно | `src/tasks/from-protocol.ts` | 4 |
| P3 | Профиль руководителя как конфиг | `src/core/profile.ts`, `tests/fixtures/leader-profile.yaml` | 9 |
| P4 | Второй профиль без правок кода | `src/agent/tasks/triage.ts`, `tests/unit/triage-profile.test.ts` | 3 |
| M4c | Импорт календаря из ICS в базу | `scripts/import-calendar.ts`, `src/ingest/calendar-store.ts` | 7 |
| T4 | Утверждение протокола кнопкой в Telegram | `src/api/telegram.ts` | 1 |
| A1 | Модель задачи: вид, исполнитель, статусы, переходы | `src/core/task-model.ts` | 6 |
| A2 | Исполнитель агентских задач: очередь, черновик, ревью, откладывание | `src/agent/tasks/runner.ts` | 6 |
| A3 | Хуки по атрибутам задачи | `src/core/hooks.ts` | 6 |
| A4 | Телеметрия шагов | `src/core/telemetry.ts` | 3 |
| A5 | Обучение на правках | `src/agent/learning.ts` | 5 |
| H1 | Права тенанта и аудит | `src/core/access.ts` | 3 |
| H2 | Публикация во внешние системы с ретраями | `src/core/publish.ts` | 2 |
| M4d | Реальный календарь из EWS (фильтр заглушек, часовой пояс) | `src/connectors/calendar-ews.ts`, `vendor/mail_bridge/fetch_calendar.py` | 4 |
| H4 | Второй руководитель: онбординг, чат, профиль, маршрутизация | `src/core/tenants.ts`, `scripts/onboard.ts` | 4 |
| UI | Задачи в двух видах (канбан и список) с переключением — и в основной базе, и в админке; перетаскивание меняет статус | `web/index.html`, `web/admin.html`, `/api/agent/{create,move}` | — |
| Jira | Коннектор `jira-vpn`: чтение Jira/Confluence через VPN, dry-run публикации, тестовая задача AUTOTESTS-14396 | `src/connectors/atlassian.ts`, `vendor/atlassian_bridge/atlassian.py` | 2 |
| Контекст | Confluence-страницы подмешиваются в черновик агентской задачи (`CONFLUENCE_CONTEXT=1`) | `src/agent/context.ts`, `src/agent/tasks/runner.ts` | 4 |
| Календарь | Запись события в EWS: создание и удаление проверены | `vendor/mail_bridge/create_event.py`, `src/connectors/calendar-ews.ts` | — |

| Девелоника | REST через PowerShell (Schannel): Jira и Confluence, пространство DTCQ, задачи KASDEV-4864 создана/закрыта | `src/connectors/develonica-rest.ts`, `vendor/develonica_bridge/request.ps1` | — |
| Интеграции | Привязки тенанта к Jira/Confluence/календарю: таблица, API, вкладка в админке, Confluence-пространство для контекста | `src/core/integrations.ts`, `/api/integrations` | 5 |

| Публикация | Задача из трекера → Jira Девелоники `DVLENGEXL-347`: запись включена, обратная связь в `external_link` | `src/connectors.ts` (jira-develonica) | — |

| Планировщик | Ядро расписания + демон: утренний дайджест, вечерний итог, очередь агентских задач | `src/core/scheduler.ts`, `scripts/scheduler.ts` | 7 |
| Обучение | Правка решения триажа → `correction`, подсказка в промпте; API `/api/triage/override` | `src/agent/tasks/triage.ts` | 2 |
| Jira sync | Обратная синхронизация статусов: маппинг, путь переходов, API `/api/jira/pull` | `src/core/jira-sync.ts` | 4 |
| Хуки | Форма создания правила в админке | `web/admin.html` | — |

Итого: **147 тестов** (96 unit+contract, 51 integration), `npm run check` и `npm run test:int` зелёные.

## P0 закрыт

Все задачи P0 из плана сделаны. Проверено вживую:

- почта → сигнал → триаж (20 писем, предохранитель сработал 6 раз);
- дайджест с планом дня (4 встречи из ICS) и очередью решений;
- кнопки ✅/❌ — нажаты через Telegram API, статусы меняются, задачи создаются;
- протокол встречи на реальной записи (54 сегмента): 1 решение, 2 задачи, 2 обещания, 0 выдуманных цитат;
- утверждение протокола кнопкой → задачи в базе + черновик письма в `outbox`.

## Что осталось (P1, после хакатона)

| ID | Что | Почему |
|---|---|---|
| H3 | GRACE: инициализация, контракты, граф, план верификации | отложено по решению пользователя |
| — | UI для задач, хуков, телеметрии, второго тенанта | интерфейс пока про разбор и встречи |

## Реальный календарь и второй руководитель

- EWS-календарь читается из контейнера: события с категориями, организатором, участниками;
  заглушки `[TR] Work` / `TR_SYNC` отфильтрованы, время показывается в московском поясе.
- Синхронизация: `node scripts/sync-calendar.ts develonica 7` — 4 события за неделю, 2 на сегодня.
- Дайджест на сегодня: «12:00–12:30 Namix AI», «13:00–13:30 КасПлан. AI».
- Второй руководитель: `node scripts/onboard.ts --id beta --name "Второй руководитель" --chat 999000111
  --profile profiles/beta.yaml`. Бот маршрутизирует сообщения по чату: у `develonica` чат `216437112`,
  у `beta` — свой. Проверено: `/digest` от пользователя вернул план тенанта `develonica`.

## Агентские задачи: проверено вживую

`node --env-file=.env scripts/agent-demo.ts develonica`:

- создана агентская задача «Напомнить Ольге про КП до пятницы»;
- модель вернула черновик напоминания (`action: reminder`, `needsReview: true`);
- задача ушла в `review`, черновик сохранён в `agent_run`, события в телеметрии.

## Проверено на реальных данных

- Почта: EWS-учётка `ivan.kotelnikov@develonica.ru`, 155 писем в ящике, 20 импортированы.
- Триаж: 20 писем, 2 батча, 52 с, 6 срабатываний предохранителя.
- Календарь: 50 событий из `calendar.ics` импортированы; план дня на 07.12 — 4 встречи.
- Протокол: встреча на 54 сегмента — 1 решение, 2 задачи, 2 обещания, 1 отброшенная цитата.
- Утверждение протокола кнопкой в Telegram → 2 задачи + черновик письма в `outbox`.

## Работает вживую

- Бот `@ass_boss3_bot` слушает, offset хранится в базе и переживает перезапуск.
- Кнопки ✅/❌ дайджеста и «Утвердить протокол» проверены **реальным нажатием через Telegram API**
  (пользовательская сессия в `workplace/.secrets`). Клавиатура после нажатия остаётся.
- Исправлен цикл: offset не обновлялся в поллере, клиент прибавлял +1.
- Команды: `node --env-file=.env scripts/send-digest.ts develonica [дата]`,
  `node --env-file=.env scripts/send-protocol.ts`, бот — `node --env-file=.env scripts/telegram-bot.ts`.
- Нажатие из CLI: `python scripts/tg_scan.py 3` → `python scripts/tg-press.py <id> --press protocol:`.

## Блокеры и ограничения

1. **Реального календаря нет** — ICS-фикстура; EWS-чтение календаря не сделано.
2. **Jira / Confluence** — ключей нет, коннекторы не проверены.
3. **Протокол не создаёт встречи** — только задачи и письмо; встречи из протокола не выделяются,
   пока в нём нет времени.

## Как проверять

```sh
npm run check        # 75 тестов
npm run test:int     # 17 тестов
node scripts/ingest-mail.ts develonica 20
node scripts/triage-mail.ts develonica 20
node scripts/import-calendar.ts develonica tests/fixtures/calendar.ics 2026-12-07
node scripts/preview-digest.ts develonica 2026-12-07
node scripts/protocol.ts <meeting_id> develonica 60
node scripts/apply-protocol.ts
```



