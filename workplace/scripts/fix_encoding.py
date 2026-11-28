"""Починка двойной перекодировки в указанных файлах: utf-8 -> cp1251 -> utf-8."""
import sys
import pathlib

for raw in sys.argv[1:]:
    path = pathlib.Path(raw)
    text = path.read_text(encoding="utf-8")
    if text.startswith("\ufeff"):
        text = text[1:]
    try:
        repaired = text.encode("cp1251").decode("utf-8")
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL {path.name}: {type(exc).__name__}: {exc}")
        continue
    path.write_text(repaired, encoding="utf-8")
    print(f"OK {path.name}")
