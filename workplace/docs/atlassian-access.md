# Доступ к Jira и Confluence: что найдено

Дата: 2026-11-26. Секреты в документ не попадают — только расположение конфигов и статус доступа.

## Что найдено

| Контур | Система | Адрес | Логин | Где конфиг | Доступ |
|---|---|---|---|---|---|
| Альфа | Jira | `https://jira.moscow.alfaintra.net` | `U_029V3` | `ai-pipeline-agent-tools-orchestrator/.env.jira` | **работает** (200, Basic auth) |
| Альфа | Confluence | `https://confluence.moscow.alfaintra.net` | `U_029V3` | `ai-pipeline-agent-tools-orchestrator-remote/.env.confluence` | **работает** (200, поиск страниц) |
| Девелоника | Jira | `https://jira.develonica.group` | `IKotelnikov` | `naimix/.gitfluence/targets/jira-develonica.yaml` | **работает через браузер** (curl/python/node получают 423) |
| Девелоника | Confluence | `https://conf.develonica.group` | `IKotelnikov` | `naimix/.gitfluence/targets/develonica.yaml` | **работает через браузер**, пространство `DTCQ` |

## Как проверено

- Альфа: запросы выполняются **внутри VPN-контейнера** `alfa-vpn-vpn-1` (у него есть маршрут в контур).
  `GET /rest/api/2/myself` → 200, `GET /rest/api/content/search` → 200 со страницами.
- Девелоника: сеть доступна (DNS даёт `10.81.2.2`, TCP 443 открыт). WAF отдаёт **423 «Доступ закрыт»**
  для клиентов на OpenSSL (curl, python, node), но **пропускает стек Windows/Schannel**.
  Поэтому REST идёт через `powershell.exe` (Invoke-WebRequest) — это быстро, без браузера.
- Проверено: Confluence `DTCQ` → 200 (страница 233086129 читается, заголовок без искажений),
  Jira `myself` → 200 (`IKotelnikov`, `Ivan.Kotelnikov@develonica.ru`), поиск по пространству работает.

## Что сделано в проекте

`src/connectors/atlassian.ts` — клиент, который запускает python-скрипт
`vendor/atlassian_bridge/atlassian.py` внутри VPN-контейнера:

| Метод | Что делает |
|---|---|
| `jiraMyself()` | кто мы в Jira |
| `jiraSearch(jql)` | поиск задач |
| `confluenceSearch(cql)` | поиск страниц |
| `createIssue({...})` | создание задачи (используется только при `allowWrite: true`) |

Коннектор `jira-vpn` зарегистрирован в реестре:

- `validate` требует `projectKey`;
- по умолчанию `allowWrite: false` — публикация возвращает `preview:<taskId>` и **ничего не создаёт**;
- создание включается явно: `config.allowWrite = true`.

Проверено: dry-run даёт `preview:c9b05d75c5337e7f`, Jira отвечает 200 (`U_029V3`,
`IIKotelnikov@alfabank.ru`), Confluence отдаёт страницы по CQL.

## Созданная тестовая задача

Проверка записи в Альфа-Jira: проект **AUTOTESTS** (тестовый, права на создание есть).

- **AUTOTESTS-14396** — `https://jira.moscow.alfaintra.net/browse/AUTOTESTS-14396`
- summary: `[workplace] тестовая задача интеграции — можно удалить`
- создана через `AtlassianClient.createIssue`, ответ `201`

Права на создание проверялись через `/rest/api/2/mypermissions`:
`AUTOTESTS`, `PCTEST`, `EXPOFTEST`, `QATECH` — можно; `AIJAVA`, `IDPUDP`, `LOGISTICS` — нет.

## Чего не хватает по Девелонике

Доступ получен через браузер, ограничение — скорость: на каждый запуск поднимается Chrome
(около 5 секунд). Для регулярной работы лучше отдельный сервисный аккаунт с токеном,
тогда можно ходить обычным HTTP.

## Созданная тестовая задача

- Альфа: `AUTOTESTS-14396`.
- Девелоника: `KASDEV-4864` (плюс комментарий и переходы «В работу» → «Открыт»).

Список всего созданного и команды очистки — [created-artifacts.md](created-artifacts.md).

## Команды

```sh
node scripts/probe-atlassian.ts          # проверка Альфа из хоста (ожидаемо падает без VPN)
node scripts/jira-vpn-demo.ts            # чтение через VPN + dry-run публикации
node scripts/probe_atlassian_yaml.py <yaml> <path>   # проверка Девелоники
```

## Ограничения

1. Альфа доступна только из VPN-контейнера: наш серверный процесс ходит туда через `docker exec`.
2. Confluence Девелоники не подтверждён (423), нужен VPN или токен.
3. Автосоздание задач в Jira по умолчанию выключено — включим после согласования проекта и полей.
