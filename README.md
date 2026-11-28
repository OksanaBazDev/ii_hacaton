# ii_hacaton — цифровой помощник руководителя

Демо-стенд: **http://186.243.219.9** (`demo` / `demo`).

Проект собирает рабочее место руководителя: утренний план и решения, разбор почты, протоколы встреч, задачи, календарь, Telegram-бота и цифрового аватара.

## Состав репозитория

```
workplace/          Node.js/TypeScript: API, веб-интерфейс, Telegram, сценарии
avatar/             Python/FastAPI: аватар, Fish Audio, Simli, OBS-поток
meeting-recorder/   запись и транскрибация встреч (Rust + Python worker)
docs/               демо-сценарий, аудит, handover
```

## Быстрый запуск

### Workplace

```bash
cd workplace
npm ci
cp .env.example .env
npm run dev
```

Демо-данные:

```bash
node scripts/seedpack.ts
```

### Avatar

```bash
cd avatar
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
python -m avatar_app.cli serve
```

Открыть: `http://127.0.0.1:8770/stream?clean=1`.

### Meeting recorder

```bash
cd meeting-recorder
cp docker/.env.example docker/.env
docker compose -f docker/compose.linux.yml --env-file docker/.env up -d
```

Recorder API: `http://127.0.0.1:17340`.

## Что реализовано

- утренний дайджест и решения, ожидающие руководителя;
- разбор входящих писем по правилам;
- протокол встречи: решения, задачи, роли, зависимости;
- письмо с PDF, задачи, встреча, Jira, страница Confluence;
- Telegram-бот: `/digest`, `/tasks`, `/protocol_status`, `/person`, `/avatar`;
- календарь Workplace с недельным и месячным видом;
- цифровой аватар в Dion, голос Fish Audio, Simli/OBS-поток;
- второй руководитель (`beta`) без программирования;
- обучение правилам на исправлениях руководителя.

## Безопасность

В репозитории **нет** `.env`, токенов, паролей и пользовательских данных. Перед запуском заполните `.env` по примерам. После передачи стенда смените все токены и пароли.

## Документация

- [Демо на 3 минуты](docs/DEMO-3MIN.md)
- [Аудит сценариев](docs/DEMO-AUDIT.md)
- [Handover](docs/HANDOVER.md)
- [Watcher встреч](docs/MEETING-WATCHER.md)
