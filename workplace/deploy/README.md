# Демо-стенд на сервере

Сервер: `186.243.219.9` (Debian 13, 8 CPU, 23 ГБ RAM, 50 ГБ диска).
Docker установлен. Разворачиваем изолированный демо-контур, **без личных данных** из локальной базы.

## Состав

```
Caddy :80 (basic auth demo/demo)
  └─ workplace :4173 (Node 24, SQLite в томе workplace-data)
```

Позже при необходимости добавляются:

- `llm-proxy` — OpenAI-совместимый шлюз к DeepSeek (ключ в env, не в образе);
- `recorder` — meeting-recorder + STT-воркер (тяжёлый, отдельный профиль compose);
- `avatar` — Python-сервис Fish/Simli (нужны ключи и исходящая сеть).

## Что важно

1. **Данные**. Демо-база собирается отдельно из материалов коллег, личная `workplace.db`
   на сервер не уезжает. Контейнер видит только том `workplace-data`.
2. **Тенант**. Демо живёт в тенанте `demo`; интеграции Outlook/Jira/Telegram выключены,
   чтобы стенд не трогал реальные системы.
3. **LLM**. Локальный шлюз `127.0.0.1:3461` с домашней машины серверу недоступен — нужен
   ключ DeepSeek на сервере (env) или отдельный прокси-контейнер.
4. **Доступ**. Сейчас IP + basic auth. Домен и HTTPS — когда будет домен.

## Запуск

```bash
cd /opt/workplace
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f app
```

## Проверка

- `http://186.243.219.9/` → логин `demo`, пароль `demo`;
- `/api/tenants` → список тенантов демо-базы;
- здоровье: `docker compose ps`, `docker compose logs app`.
