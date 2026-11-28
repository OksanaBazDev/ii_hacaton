# Итоговый отчёт

Дата: 2026-11-26. Область: P0 и P1 плана ([implementation-plan.md](implementation-plan.md)),
кроме GRACE (H3), отложенного решением пользователя.

## Что построено

| Слой | Модули |
|---|---|
| Приём | `src/ingest/signals.ts`, `mail.ts`, `calendar.ts`, `calendar-store.ts`, `connectors/mail.ts`, `connectors/calendar-ews.ts` |
| Агент | `src/agent/run.ts`, `schemas.ts`, `policy.ts`, `learning.ts`, `tasks/{triage,day-plan,digest,protocol,runner}.ts` |
| Домен | `src/core/{task-model,hooks,task-create,telemetry,access,publish,tenants,profile}.ts`, `src/tasks/from-protocol.ts` |
| Коннекторы | `src/connectors/{mcp,telegram}.ts`, `src/connectors.ts` |
| API и UI | `src/server.ts`, `web/index.html`, `web/admin.html` |
| Внешний код | `vendor/mail_bridge/{fetch_mail,fetch_calendar}.py` |

## Проверено на живых данных

| Что | Результат |
|---|---|
| Почта EWS | 155 писем в ящике, 20 импортированы в `source_signal` |
| Триаж | 20 писем, 2 батча, 52 с, 6 срабатываний предохранителя |
| Календарь EWS | 4 реальных события за неделю, заглушки `[TR] Work` отфильтрованы |
| План дня | «12:00–12:30 Namix AI», «13:00–13:30 КасПлан. AI» (московское время) |
| Протокол встречи | 54 сегмента → 1 решение, 2 задачи, 2 обещания, 1 выдуманная цитата отброшена |
| Утверждение протокола | кнопка в Telegram → 2 задачи + черновик письма в `outbox` |
| Кнопки дайджеста | нажаты через Telegram API: approve → «принято», reject → «отклонено» |
| Агентская задача | модель подготовила напоминание, задача ушла в `review`, запуск в `agent_run` |
| Второй руководитель | тенант `beta` с чатом и профилем, бот маршрутизирует по чату |
| Админка | `/admin.html`: задачи, очередь, черновики, хуки, телеметрия, тенанты, протоколы, календарь |

## Тесты

```
npm run check      # 85 (unit + contract)
npm run test:int   # 37 (интеграционные, временная SQLite)
tsc --noEmit       # чисто
```

Всего **122** теста. Покрыты: предохранитель, переходы статусов, хуки, телеметрия,
парсер ICS, хранилище календаря, MCP-клиент, Telegram-клиент, дайджест, протокол и его
применение, агентский запуск, публикация с ретраями, тенанты, обучение на правках.

## Что не входит

| Что | Почему |
|---|---|
| GRACE (H3) | отложено решением пользователя; статус зафиксирован в README |
| Jira / Confluence | нет ключей, коннекторы не проверены на живых системах |
| Аватар на встрече (голос) | вне объёма итерации, отмечено как направление |
| Полная защита прав | есть проверка тенанта и аудит, но нет ролей и разграничения API |

## Как запускать

```sh
node --env-file=.env src/server.ts                 # http://127.0.0.1:4173
node --env-file=.env scripts/telegram-bot.ts       # бот слушает кнопки
node scripts/ingest-mail.ts develonica 20
node scripts/triage-mail.ts develonica 20
node scripts/sync-calendar.ts develonica 7
node --env-file=.env scripts/send-digest.ts develonica
node scripts/protocol.ts <meeting_id> develonica 60
node --env-file=.env scripts/send-protocol.ts
node --env-file=.env scripts/agent-demo.ts develonica
node scripts/onboard.ts --id beta --name "Второй руководитель" --chat 999000111 --profile profiles/beta.yaml
```

## Известные ограничения

1. Календарь читается только из EWS-учётки Develonica; вторая почта (Альфа) — EAS, календарь не подключён.
2. Протокол не создаёт встречи: в протоколе нет времени, только задачи и письмо.
3. Telegram-сессия пользователя лежит в `workplace/.secrets` (локально, не в репозитории).
4. `task.assignee` — FK на `person`; имя исполнителя хранится в `assignee_name`, связь с человеком — следующий шаг.
5. Часовой пояс отображения — `Europe/Moscow` (переопределяется `WORKPLACE_TZ`).
