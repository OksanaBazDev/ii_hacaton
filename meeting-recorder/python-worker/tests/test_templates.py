from pathlib import Path

from meeting_recorder.templates import load_template

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = ROOT / "templates"


def test_load_builtin_default():
    tpl = load_template(TEMPLATES, "default")
    assert tpl.name == "default"
    assert "summary" in tpl.sections
