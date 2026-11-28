# syntax=docker/dockerfile:1
#
# Бот: ОДИН headless Chromium + демон clients/ktalk-bot/daemon.js (control-HTTP 17342).
# Отдельный контейнер: recorder его НЕ спавнит (MR_KTALK_DAEMON_EXTERNAL=1) и ходит по имени сервиса.
# Вход в Dion — гостем по коду доступа (MR_GUEST_CODE), без кук/DPAPI/расширения.
# Контекст сборки — корень репозитория, игнор — bot.Dockerfile.dockerignore.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
# chromium — из дистрибутива (Debian), шрифты с кириллицей нужны для кликов по тексту кнопок Dion.
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-dejavu-core ca-certificates curl tini \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium \
    MR_CHROME_NO_SANDBOX=1 \
    MR_IN_CONTAINER=1 \
    KTALK_BOT_PROFILE=/home/node/bot-profile \
    KTALK_DAEMON_PORT=17342 \
    KTALK_DAEMON_BIND=0.0.0.0 \
    KTALK_BROKER=http://recorder:17340 \
    MR_BOT_NAME=Ассистент \
    HOME=/home/node

WORKDIR /app
# Ровно то, что нужно демону: демон → join.js, cdp-core.mjs (../../tools/ktalk), inject-скрипты платформ.
COPY clients/ktalk-bot ./clients/ktalk-bot
COPY clients/ktalk-extension ./clients/ktalk-extension
COPY tools/ktalk/cdp-core.mjs ./tools/ktalk/cdp-core.mjs

# Профиль Chrome и /tmp должны быть writable для пользователя node (не root).
RUN mkdir -p /home/node/bot-profile /home/node/.cache \
    && chown -R node:node /app /home/node

USER node
EXPOSE 17342

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:17342/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "clients/ktalk-bot/daemon.js"]
