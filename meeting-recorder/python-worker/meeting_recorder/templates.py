# START_MODULE_CONTRACT
#   PURPOSE: Загрузка YAML-шаблонов instructions.
#   LINKS: M-PY-WORKER, P5-502
# END_MODULE_CONTRACT

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path

import yaml

logger = logging.getLogger(__name__)

SECTION_LABELS: dict[str, str] = {
    "summary": "Краткое содержание",
    "decisions": "Решения",
    "action_items": "Задачи",
    "open_questions": "Открытые вопросы",
    "yesterday": "Вчера",
    "today": "Сегодня",
    "blockers": "Блокеры",
}


@dataclass
class MeetingTemplate:
    name: str
    title: str
    sections: list[str] = field(default_factory=list)
    prompt: str = ""


def load_template(templates_dir: Path, name: str) -> MeetingTemplate:
    """START_BLOCK_LOAD_TEMPLATE"""
    for base in (templates_dir / "builtin", templates_dir):
        path = base / f"{name}.yaml"
        if path.is_file():
            raw = yaml.safe_load(path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError(f"invalid template: {path}")
            tpl = MeetingTemplate(
                name=str(raw.get("name", name)),
                title=str(raw.get("title", name)),
                sections=list(raw.get("sections", ["summary"])),
                prompt=str(raw.get("prompt", "")),
            )
            logger.info(
                "[PyWorker][loadTemplate][BLOCK_TEMPLATE_LOAD] template loaded",
                extra={"template": tpl.name, "path": str(path)},
            )
            return tpl
    logger.warning(
        "[PyWorker][loadTemplate][BLOCK_TEMPLATE_MISSING] using builtin default",
        extra={"template": name},
    )
    return MeetingTemplate(
        name="default",
        title="Встреча",
        sections=["summary", "decisions", "action_items", "open_questions"],
        prompt="Сделай краткое содержание встречи на русском языке.",
    )
    # END_BLOCK_LOAD_TEMPLATE
