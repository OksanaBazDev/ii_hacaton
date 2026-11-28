# START_MODULE_CONTRACT
#   PURPOSE: OpenAI-compatible chat client (httpx).
#   LINKS: M-PY-WORKER, P5-501
# END_MODULE_CONTRACT

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Any

import httpx

logger = logging.getLogger(__name__)


@dataclass
class LlmConfig:
    base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    model: str = "gpt-4o-mini"
    proxy_url: str | None = None
    ca_cert_path: str | None = None
    use_system_certs: bool = True
    insecure_skip_verify: bool = False
    streaming: bool = False
    max_tokens: int = 4096
    temperature: float = 0.3
    timeout_sec: int = 120


def llm_config_from_dict(data: dict[str, Any]) -> LlmConfig:
    tls = data.get("tls") or {}
    return LlmConfig(
        base_url=str(data.get("base_url", "https://api.openai.com/v1")).rstrip("/"),
        api_key=str(data.get("api_key", "")),
        model=str(data.get("model", "gpt-4o-mini")),
        proxy_url=data.get("proxy_url"),
        ca_cert_path=tls.get("ca_cert_path"),
        use_system_certs=bool(tls.get("use_system_certs", True)),
        insecure_skip_verify=bool(tls.get("insecure_skip_verify", False)),
        streaming=bool(data.get("streaming", False)),
        max_tokens=int(data.get("max_tokens", 4096)),
        temperature=float(data.get("temperature", 0.3)),
        timeout_sec=int(data.get("timeout_sec", 120)),
    )


def validate_llm_config(config: LlmConfig) -> str | None:
    """Сообщение об ошибке или None, если конфиг пригоден для реального запроса."""
    if not config.base_url.strip():
        return "Укажите Base URL провайдера LLM."
    if not config.api_key.strip():
        return "Укажите API-ключ (токен) в настройках LLM."
    if not config.model.strip():
        return "Укажите имя модели LLM."
    return None


class LlmClient:
    def __init__(self, config: LlmConfig) -> None:
        self.config = config
        verify: bool | str = True
        if config.insecure_skip_verify:
            verify = False
        elif config.ca_cert_path:
            verify = config.ca_cert_path
        elif not config.use_system_certs:
            verify = False
        self._client = httpx.Client(
            timeout=config.timeout_sec,
            proxy=config.proxy_url,
            verify=verify,
        )

    def test_connection(self) -> str:
        """Реальный запрос к API; без mock и без пустого ключа."""
        err = validate_llm_config(self.config)
        if err:
            logger.warning(
                "[PyWorker][llmClient][BLOCK_LLM_TEST_VALIDATE] %s",
                err,
                extra={"branch": "test_validate_fail"},
            )
            raise ValueError(err)
        if os.environ.get("MR_LLM_MOCK") == "1":
            raise ValueError(
                "Проверка соединения отключена: задана переменная MR_LLM_MOCK=1."
            )
        return self._real_chat_completion(
            "Ты помощник для проверки соединения.",
            "Ответь одним словом: ok",
            max_tokens=32,
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> "LlmClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def chat_completion(self, system: str, user: str) -> str:
        if os.environ.get("MR_LLM_MOCK") != "1":
            err = validate_llm_config(self.config)
            if err:
                # Раньше пустой ключ молча давал mock-summary в заметке пользователя.
                raise ValueError(err)
        if os.environ.get("MR_LLM_MOCK") == "1":
            logger.info(
                "[PyWorker][llmClient][BLOCK_LLM_MOCK] mock completion",
                extra={"branch": "mock"},
            )
            return _mock_completion(user)
        return self._real_chat_completion(system, user, max_tokens=self.config.max_tokens)

    def _real_chat_completion(
        self, system: str, user: str, *, max_tokens: int
    ) -> str:
        url = f"{self.config.base_url}/chat/completions"
        body = {
            "model": self.config.model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "max_tokens": max_tokens,
            "temperature": self.config.temperature,
        }
        headers = {
            "Authorization": f"Bearer {self.config.api_key}",
            "Content-Type": "application/json",
        }
        if self.config.streaming:
            content = self._chat_completion_stream(url, headers, body)
            logger.info(
                "[PyWorker][llmClient][BLOCK_LLM_STREAM_OK] stream completion",
                extra={"branch": "stream_ok"},
            )
            return content
        try:
            resp = self._client.post(
                url, headers=headers, json={**body, "stream": False}
            )
        except httpx.HTTPError as exc:
            logger.warning(
                "[PyWorker][llmClient][BLOCK_LLM_NET_FAIL] network error",
                extra={"branch": "net_fail"},
            )
            raise ValueError(f"Не удалось подключиться к LLM: {exc}") from exc
        if resp.status_code != 200:
            detail = resp.text[:300] if resp.text else resp.reason_phrase
            logger.warning(
                "[PyWorker][llmClient][BLOCK_LLM_FAIL] api error",
                extra={"status": resp.status_code, "branch": "api_fail"},
            )
            raise ValueError(
                f"LLM ответил HTTP {resp.status_code}: {detail}"
            )
        data = resp.json()
        content = data["choices"][0]["message"]["content"]
        logger.info(
            "[PyWorker][llmClient][BLOCK_LLM_OK] completion received",
            extra={"branch": "api_ok"},
        )
        return str(content)

    def _chat_completion_stream(
        self, url: str, headers: dict[str, str], body: dict[str, object]
    ) -> str:
        with self._client.stream(
            "POST", url, headers=headers, json={**body, "stream": True}
        ) as resp:
            if resp.status_code != 200:
                logger.warning(
                    "[PyWorker][llmClient][BLOCK_LLM_FAIL] stream api error",
                    extra={"status": resp.status_code, "branch": "stream_fail"},
                )
                resp.read()
                detail = resp.text[:300] if resp.text else resp.reason_phrase
                raise ValueError(f"LLM ответил HTTP {resp.status_code}: {detail}")
            return collect_sse_content(resp.iter_lines())


def collect_sse_content(lines: object) -> str:
    """Собирает текст из OpenAI-style SSE (data: {...})."""
    parts: list[str] = []
    for raw in lines:
        if not raw:
            continue
        line = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        if not line.startswith("data: "):
            continue
        payload = line[6:].strip()
        if payload == "[DONE]":
            break
        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            continue
        delta = chunk.get("choices", [{}])[0].get("delta", {})
        piece = delta.get("content")
        if piece:
            parts.append(str(piece))
    return "".join(parts)


def _mock_completion(user_prompt: str) -> str:
    return json.dumps(
        {
            "summary": (
                "Краткое содержание встречи (mock). "
                "Ключевой момент [00:00:00](#t-00-00-00)."
            ),
            "decisions": "- Принято продолжить работу над прототипом",
            "action_items": "- [ ] Подготовить демо\n- [ ] Обновить документацию",
            "open_questions": "- Когда релиз?",
        },
        ensure_ascii=False,
    )
