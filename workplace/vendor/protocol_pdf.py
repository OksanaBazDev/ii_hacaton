#!/usr/bin/env python3
"""Собирает PDF протокола встречи из JSON (кириллица через DejaVu)."""
import json
import sys
from pathlib import Path

from fpdf import FPDF

FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'


def main() -> int:
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    data = json.loads(src.read_text(encoding='utf-8'))
    pdf = FPDF(format='A4', unit='mm')
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_page()
    pdf.add_font('DejaVu', '', FONT)
    pdf.set_font('DejaVu', size=11)

    def text(value: object, size: int = 11, bold: bool = False) -> None:
        pdf.set_font('DejaVu', size=size)
        pdf.multi_cell(0, 6, str(value or ''))
        pdf.ln(1)

    text('Протокол встречи', size=16)
    text(data.get('summary', ''), size=11)
    pdf.ln(3)

    text('Решения', size=13)
    for item in data.get('decisions') or []:
        text(f"- {item.get('text', '')}", size=10)

    text('Задачи', size=13)
    for item in data.get('tasks') or []:
        assignee = f" — {item.get('assignee')}" if item.get('assignee') else ''
        due = f" (до {item.get('due')})" if item.get('due') else ''
        text(f"- {item.get('title', '')}{assignee}{due}", size=10)

    if data.get('meetings'):
        text('Встречи', size=13)
        for item in data['meetings']:
            text(f"- {item.get('title', '')} — {item.get('when', '')}", size=10)

    dst.parent.mkdir(parents=True, exist_ok=True)
    pdf.output(str(dst))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
