# START_MODULE_CONTRACT
#   PURPOSE: Скачивание моделей STT в portable data/models: GigaAM-v3 ONNX (int8) + Silero VAD.
#   SCOPE: варианты, статус, фоновая загрузка с прогрессом/отменой, удаление.
#   DEPENDS: huggingface_hub
#   LINKS: M-PY-WORKER, RW-204, P3-305, docs/core-rework-plan.xml#D-6
# END_MODULE_CONTRACT
#
# START_MODULE_MAP
#   VALID_VARIANTS / normalize_variant — id моделей (старые id → e2e-rnnt)
#   variant_files                      — какие файлы нужны варианту
#   is_model_ready                     — все файлы модели и VAD на месте
#   download_model                     — синхронная загрузка с колбэком прогресса
#   start_download_async / cancel / delete / list_variants_status — для UI
# END_MODULE_MAP

from __future__ import annotations

import json
import logging
import shutil
import threading
from pathlib import Path
from typing import Callable

logger = logging.getLogger(__name__)

HF_REPO_ID = "istupakov/gigaam-v3-onnx"
VAD_REPO_ID = "istupakov/silero-vad-onnx"
VAD_DIR_NAME = "silero-vad"
VAD_FILES: tuple[str, ...] = ("silero_vad.onnx", "config.json")
QUANTIZATION = "int8"

VALID_VARIANTS: tuple[str, ...] = ("gigaam-v3-e2e-rnnt", "gigaam-v3-e2e-ctc")
DEFAULT_VARIANT = VALID_VARIANTS[0]
LEGACY_VARIANTS: tuple[str, ...] = (
    "gigaam-v3-onnx",
    "gigaam-v3-pytorch",
    "gigaam-v3-long-onnx",
    "gigaam-v3-long-pytorch",
)

_VARIANT_FILES: dict[str, tuple[str, ...]] = {
    "gigaam-v3-e2e-rnnt": (
        "v3_e2e_rnnt_encoder.int8.onnx",
        "v3_e2e_rnnt_decoder.int8.onnx",
        "v3_e2e_rnnt_joint.int8.onnx",
        "v3_e2e_rnnt_vocab.txt",
        "config.json",
    ),
    "gigaam-v3-e2e-ctc": (
        "v3_e2e_ctc.int8.onnx",
        "v3_e2e_ctc_vocab.txt",
        "config.json",
    ),
}

VARIANT_SIZE_HINT_BYTES: dict[str, int] = {
    "gigaam-v3-e2e-rnnt": 229_000_000,
    "gigaam-v3-e2e-ctc": 227_000_000,
}

VARIANT_LABELS: dict[str, str] = {
    "gigaam-v3-e2e-rnnt": "GigaAM v3 RNN-T — по умолчанию (пунктуация, лучшее качество)",
    "gigaam-v3-e2e-ctc": "GigaAM v3 CTC — немного быстрее",
}

ProgressCallback = Callable[[int, str], None]


class DownloadCancelledError(Exception):
    """Загрузка отменена пользователем."""


_download_lock = threading.Lock()
_cancel_events: dict[str, threading.Event] = {}
_active_variants: set[str] = set()


def normalize_variant(variant: str | None) -> str:
    if variant in VALID_VARIANTS:
        return variant  # type: ignore[return-value]
    return DEFAULT_VARIANT


def is_known_variant(variant: str) -> bool:
    return variant in VALID_VARIANTS or variant in LEGACY_VARIANTS


def variant_files(variant: str) -> tuple[str, ...]:
    return _VARIANT_FILES[normalize_variant(variant)]


def variant_dir(models_dir: Path, variant: str) -> Path:
    return Path(models_dir) / normalize_variant(variant)


def progress_file_path(models_dir: Path, variant: str) -> Path:
    return variant_dir(models_dir, variant) / ".download_progress.json"


def write_download_progress(
    models_dir: Path,
    variant: str,
    percent: int,
    message: str,
    *,
    phase: str = "download",
    error: str | None = None,
) -> None:
    target = variant_dir(models_dir, variant)
    target.mkdir(parents=True, exist_ok=True)
    payload = {
        "variant": normalize_variant(variant),
        "percent": percent,
        "message": message,
        "phase": phase,
        "error": error,
    }
    progress_file_path(models_dir, variant).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def read_download_progress(models_dir: Path, variant: str) -> dict | None:
    path = progress_file_path(models_dir, variant)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None


def _files_present(folder: Path, names: tuple[str, ...]) -> bool:
    return all((folder / n).is_file() and (folder / n).stat().st_size > 0 for n in names)


# START_FUNCTION_is_model_ready
def is_model_ready(models_dir: Path, variant: str) -> bool:
    models_dir = Path(models_dir)
    return _files_present(variant_dir(models_dir, variant), variant_files(variant)) and _files_present(
        models_dir / VAD_DIR_NAME, VAD_FILES
    )
# END_FUNCTION_is_model_ready


def directory_size_bytes(path: Path) -> int:
    if not path.is_dir():
        return 0
    total = 0
    for item in path.rglob("*"):
        if item.is_file():
            try:
                total += item.stat().st_size
            except OSError:
                continue
    return total


def format_bytes(size: int) -> str:
    if size <= 0:
        return "—"
    units = ("Б", "КБ", "МБ", "ГБ", "ТБ")
    value = float(size)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            if unit == "Б":
                return f"{int(value)} {unit}"
            return f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} Б"


def is_download_active(variant: str) -> bool:
    with _download_lock:
        return normalize_variant(variant) in _active_variants


def cancel_download_in_dir(models_dir: Path, variant: str) -> bool:
    variant = normalize_variant(variant)
    with _download_lock:
        evt = _cancel_events.get(variant)
    if evt is None:
        return False
    evt.set()
    write_download_progress(models_dir, variant, 0, "отмена загрузки…", phase="cancelling")
    logger.info(
        "[PyWorker][downloadModel][BLOCK_CANCEL_REQ] cancel requested",
        extra={"branch": "cancel_req", "variant": variant},
    )
    return True


def delete_model_variant(models_dir: Path, variant: str) -> None:
    if variant not in VALID_VARIANTS:
        raise ValueError(f"unknown variant: {variant}")
    if is_download_active(variant):
        cancel_download_in_dir(models_dir, variant)
    target = variant_dir(models_dir, variant)
    if target.is_dir():
        shutil.rmtree(target, ignore_errors=True)
    logger.info(
        "[PyWorker][downloadModel][BLOCK_DELETE_OK] model files removed",
        extra={"branch": "delete_ok", "variant": variant},
    )


def list_variants_status(models_dir: Path) -> list[dict]:
    items: list[dict] = []
    for variant in VALID_VARIANTS:
        target = variant_dir(models_dir, variant)
        installed = directory_size_bytes(target)
        progress = read_download_progress(models_dir, variant) or {}
        hint = VARIANT_SIZE_HINT_BYTES.get(variant, 0)
        items.append(
            {
                "variant": variant,
                "label": VARIANT_LABELS.get(variant, variant),
                "ready": is_model_ready(models_dir, variant),
                "installed_bytes": installed,
                "installed_human": format_bytes(installed),
                "size_hint_bytes": hint,
                "size_hint_human": format_bytes(hint),
                "downloading": is_download_active(variant),
                "phase": progress.get("phase", "idle"),
                "percent": progress.get("percent", 0),
            }
        )
    return items


# START_FUNCTION_download_model
def download_model(variant: str, models_dir: Path, progress: ProgressCallback | None = None) -> Path:
    """Скачивает недостающие файлы варианта и VAD. Возвращает каталог модели."""
    from huggingface_hub import HfApi, hf_hub_download

    variant = normalize_variant(variant)
    models_dir = Path(models_dir)
    target = variant_dir(models_dir, variant)
    vad_target = models_dir / VAD_DIR_NAME
    plan: list[tuple[str, str, Path]] = [(HF_REPO_ID, n, target) for n in variant_files(variant)]
    plan += [(VAD_REPO_ID, n, vad_target) for n in VAD_FILES]
    sizes: dict[tuple[str, str], int] = {}
    try:
        api = HfApi()
        for repo in (HF_REPO_ID, VAD_REPO_ID):
            info = api.model_info(repo, files_metadata=True)
            for s in info.siblings or []:
                sizes[(repo, s.rfilename)] = int(s.size or 0)
    except Exception as exc:  # без метаданных — прогресс по числу файлов
        logger.info(
            "[PyWorker][downloadModel][BLOCK_SIZES_UNKNOWN] %s",
            exc,
            extra={"branch": "sizes_unknown"},
        )
    total = sum(sizes.get((r, n), 1) for r, n, _ in plan) or 1
    done = 0

    def report(pct: int, msg: str) -> None:
        if progress:
            progress(pct, msg)

    for repo, name, folder in plan:
        weight = sizes.get((repo, name), 1)
        if (folder / name).is_file() and (folder / name).stat().st_size > 0:
            done += weight
            continue
        report(int(100 * done / total), f"загрузка {name}")
        folder.mkdir(parents=True, exist_ok=True)
        # START_BLOCK_FETCH_FILE
        hf_hub_download(repo_id=repo, filename=name, local_dir=str(folder))
        # END_BLOCK_FETCH_FILE
        done += weight
        report(int(100 * done / total), f"{name} готов")
    # hf_hub_download(local_dir=...) оставляет служебный .cache — в portable он не нужен.
    for folder in (target, vad_target):
        shutil.rmtree(folder / ".cache", ignore_errors=True)
    logger.info(
        "[PyWorker][downloadModel][BLOCK_DOWNLOAD_OK] model ready",
        extra={"branch": "download_ok", "variant": variant},
    )
    return target
# END_FUNCTION_download_model


def start_download_async(models_dir: Path, variant: str) -> str:
    if variant not in VALID_VARIANTS:
        raise ValueError(f"unknown variant: {variant}")
    with _download_lock:
        if variant in _active_variants:
            return "already_running"
        evt = threading.Event()
        _cancel_events[variant] = evt
        _active_variants.add(variant)

    def worker() -> None:
        try:
            write_download_progress(models_dir, variant, 0, "старт загрузки", phase="starting")

            def report(pct: int, msg: str) -> None:
                if evt.is_set():
                    raise DownloadCancelledError()
                write_download_progress(models_dir, variant, pct, msg, phase="download")

            download_model(variant, models_dir, progress=report)
            write_download_progress(models_dir, variant, 100, "готово", phase="done")
        except DownloadCancelledError:
            write_download_progress(models_dir, variant, 0, "загрузка отменена", phase="cancelled")
            logger.info(
                "[PyWorker][downloadModel][BLOCK_CANCELLED] download cancelled",
                extra={"branch": "cancelled", "variant": variant},
            )
        except Exception as exc:
            write_download_progress(models_dir, variant, 0, "ошибка загрузки", phase="error", error=str(exc))
            logger.warning(
                "[PyWorker][downloadModel][BLOCK_DOWNLOAD_FAIL] %s",
                exc,
                extra={"branch": "download_fail", "variant": variant},
            )
        finally:
            with _download_lock:
                _active_variants.discard(variant)
                _cancel_events.pop(variant, None)

    threading.Thread(target=worker, daemon=True, name=f"download-{variant}").start()
    return "started"
