# syntax=docker/dockerfile:1
#
# Python-worker: GigaAM-v3 (onnx-asr) + Silero VAD + LLM summary. HTTP 17341 (/health, /jobs/*, /models/*).
# Контекст сборки — python-worker/ (как и в docker/compose.yml), игнор — worker.Dockerfile.dockerignore.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MEETING_RECORDER_MODELS_DIR=/data/models \
    MEETING_RECORDER_TEMPLATES_DIR=/data/templates

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY meeting_recorder ./meeting_recorder

# Внутри контейнера слушаем 0.0.0.0: recorder ходит по имени сервиса (MR_WORKER_URL).
EXPOSE 17341
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:17341/health').status==200 else 1)"
CMD ["python", "-m", "uvicorn", "meeting_recorder.main:app", "--host", "0.0.0.0", "--port", "17341"]
