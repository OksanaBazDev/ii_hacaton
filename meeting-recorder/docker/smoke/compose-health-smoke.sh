#!/usr/bin/env bash
# START_MODULE_CONTRACT
#   PURPOSE: Проверка health-эндпоинтов Linux-стека (recorder/worker/bot) после `docker compose up -d`.
#   SCOPE: статусы контейнеров, /health всех трёх сервисов, связка recorder→worker, гостевой режим бота.
#   DEPENDS: docker compose, curl, docker/compose.linux.yml, docker/.env.linux.
#   LINKS: docker/README.md, docker/smoke/bot-guest-smoke.mjs.
#   Запуск (на сервере, из корня репозитория):
#     bash docker/smoke/compose-health-smoke.sh
# END_MODULE_CONTRACT
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
ENV_FILE="${ENV_FILE:-docker/.env.linux}"
COMPOSE=(docker compose -f docker/compose.linux.yml)
if [[ -f "$ENV_FILE" ]]; then
  COMPOSE+=(--env-file "$ENV_FILE")
  # Порты публикации берём из того же env-файла, что и compose (переменные окружения главнее).
  set -a; . "$ENV_FILE"; set +a
fi

BIND="${MR_BIND_ADDR:-127.0.0.1}"
RECORDER_PORT="${RECORDER_PORT:-17340}"
WORKER_PORT="${WORKER_PORT:-17341}"
BOT_PORT="${BOT_PORT:-17342}"

fail=0
ok()   { echo "PASS  $1"; }
bad()  { echo "FAIL  $1 ${2:-}"; fail=1; }

echo "== контейнеры =="
"${COMPOSE[@]}" ps || true

echo "== recorder /health =="
R="$(curl -fsS "http://${BIND}:${RECORDER_PORT}/health" || true)"
if [[ -n "$R" ]]; then
  ok "recorder отвечает: $(echo "$R" | head -c 300)"
  echo "$R" | grep -q '"status":"ok"' && ok "recorder status=ok" || bad "recorder status != ok" "$R"
  echo "$R" | grep -q '"status":"unreachable"' && bad "recorder не видит worker" || ok "recorder видит worker"
else
  bad "recorder не отвечает на http://${BIND}:${RECORDER_PORT}/health"
fi

echo "== worker /health =="
W="$(curl -fsS "http://${BIND}:${WORKER_PORT}/health" || true)"
if [[ -n "$W" ]]; then ok "worker отвечает: $(echo "$W" | head -c 200)"; else bad "worker не отвечает на :${WORKER_PORT}/health"; fi

echo "== bot /health =="
B="$(curl -fsS "http://${BIND}:${BOT_PORT}/health" || true)"
if [[ -n "$B" ]]; then
  ok "bot отвечает: $(echo "$B" | head -c 300)"
  echo "$B" | grep -q '"guest":true' && ok "бот в гостевом режиме (MR_GUEST_CODE задан)" \
    || echo "WARN  бот без MR_GUEST_CODE: гостевой вход по коду недоступен"
else
  bad "bot не отвечает на http://${BIND}:${BOT_PORT}/health"
fi

echo "== healthchecks compose =="
UNHEALTHY="$("${COMPOSE[@]}" ps --format '{{.Name}} {{.Status}}' 2>/dev/null | grep -v 'healthy' || true)"
if [[ -z "$UNHEALTHY" ]]; then ok "все контейнеры healthy"; else bad "не healthy" "$UNHEALTHY"; fi

echo "== smoke бота без Dion (Chromium + CDP + гостевой вход) =="
if "${COMPOSE[@]}" run --rm --no-deps \
      -v "$ROOT/docker/smoke:/app/docker/smoke:ro" bot \
      node docker/smoke/bot-guest-smoke.mjs; then
  ok "bot-guest-smoke"
else
  bad "bot-guest-smoke"
fi

echo "== smoke ingest: WAV → data/meetings → STT → meeting.md =="
# MR_DATA_DIR в compose относителен папке docker/, поэтому считаем от $ROOT/docker.
DATA_HOST="${MR_DATA_DIR:-../data}"
[[ "$DATA_HOST" = /* ]] || DATA_HOST="$ROOT/docker/$DATA_HOST"
DATA_HOST="$(cd "$DATA_HOST" && pwd)"

SMOKE_ARGS=()
if [[ -n "${SMOKE_WAV:-}" ]]; then
  WAV_DIR="$(cd "$(dirname "$SMOKE_WAV")" && pwd)"; WAV_NAME="$(basename "$SMOKE_WAV")"
  SMOKE_ARGS=(-e "SMOKE_WAV=/wav/$WAV_NAME" -v "$WAV_DIR:/wav:ro")
fi
if "${COMPOSE[@]}" run --rm --no-deps \
      -e RECORDER_URL=http://recorder:17340 \
      -e SMOKE_DATA_DIR=/data \
      "${SMOKE_ARGS[@]}" \
      -v "$ROOT/docker/smoke:/app/docker/smoke:ro" \
      -v "$DATA_HOST:/data:ro" bot \
      node docker/smoke/ingest-smoke.mjs; then
  ok "ingest-smoke"
else
  bad "ingest-smoke"
fi

if [[ "$fail" -ne 0 ]]; then echo; echo "ЕСТЬ ОШИБКИ"; exit 1; fi
echo; echo "ВСЕ ПРОВЕРКИ ПРОШЛИ"
