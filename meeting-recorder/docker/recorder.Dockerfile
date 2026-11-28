# syntax=docker/dockerfile:1
#
# Recorder (Rust) для Linux: headless-бинарь meeting-recorder-service (API 17340 + ingest + очередь STT).
# Tauri-приложение (mr-app) в контейнер НЕ собирается — на сервере нет GUI; сборка только -p mr-service.
# Контекст сборки — корень репозитория (см. docker/compose.linux.yml), игнор — recorder.Dockerfile.dockerignore.
FROM rust:1-slim-bookworm AS build
WORKDIR /src
# openssl-sys (reqwest/native-tls) и x11rb (arboard: буфер обмена, только согласие на запись) — системные либы.
RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config libssl-dev libxcb1-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p mr-service

FROM debian:trixie-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libssl3 curl tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /data
COPY --from=build /src/target/release/meeting-recorder-service /usr/local/bin/meeting-recorder-service
COPY docker/linux/config.yaml /app/config.yaml
ENV MEETING_RECORDER_HOME=/app \
    RUST_LOG=info
WORKDIR /app
# Работаем root внутри контейнера: общий bind-том ../data пишут и recorder, и worker (python: root),
# а uid хоста может быть любым — иначе папки встреч окажутся чужими и запись молча упадёт.
USER root
EXPOSE 17340
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:17340/health || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["meeting-recorder-service"]
