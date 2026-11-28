import json
import os

from meeting_recorder.llm_client import (
    LlmClient,
    LlmConfig,
    collect_sse_content,
    llm_config_from_dict,
)


def test_llm_mock_completion():
    os.environ["MR_LLM_MOCK"] = "1"
    client = LlmClient(LlmConfig(api_key=""))
    out = client.chat_completion("sys", "user")
    assert "summary" in out
    del os.environ["MR_LLM_MOCK"]


def test_llm_config_from_dict_proxy_tls():
    cfg = llm_config_from_dict(
        {
            "base_url": "https://llm.example/v1",
            "api_key": "k",
            "proxy_url": "http://proxy:8080",
            "streaming": True,
            "tls": {"ca_cert_path": "/ca.pem", "insecure_skip_verify": True},
        }
    )
    assert cfg.base_url == "https://llm.example/v1"
    assert cfg.proxy_url == "http://proxy:8080"
    assert cfg.streaming is True
    assert cfg.ca_cert_path == "/ca.pem"
    assert cfg.insecure_skip_verify is True


def test_collect_sse_content():
    lines = [
        b'data: {"choices":[{"delta":{"content":"Hello "}}]}',
        b'data: {"choices":[{"delta":{"content":"world"}}]}',
        b"data: [DONE]",
    ]
    assert collect_sse_content(lines) == "Hello world"
