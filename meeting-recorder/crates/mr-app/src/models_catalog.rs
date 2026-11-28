//! START_MODULE_CONTRACT
//!   PURPOSE: Статус моделей STT на диске, когда воркер недоступен.
//!   SCOPE: варианты onnx-asr, проверка файлов модели и VAD, размеры, удаление.
//!   DEPENDS: нет
//!   LINKS: M-UI, RW-204
//! END_MODULE_CONTRACT

use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize)]
/// `ready` | `partial` | `missing` | `downloading`
pub struct VariantStatus {
  pub variant: String,
  pub label: String,
  pub state: String,
  pub ready: bool,
  pub installed_bytes: u64,
  pub installed_human: String,
  pub size_hint_bytes: u64,
  pub size_hint_human: String,
  pub downloading: bool,
  pub phase: String,
  pub percent: u8,
  pub message: Option<String>,
}

/// Совпадает с python-worker/meeting_recorder/model_download.py (onnx-asr, int8).
const VARIANTS: &[(&str, &str, u64)] = &[
  ("gigaam-v3-e2e-rnnt", "GigaAM v3 RNN-T — по умолчанию (пунктуация, лучшее качество)", 229_000_000),
  ("gigaam-v3-e2e-ctc", "GigaAM v3 CTC — немного быстрее", 227_000_000),
];

fn variant_files(variant: &str) -> &'static [&'static str] {
  match variant {
    "gigaam-v3-e2e-ctc" => &["v3_e2e_ctc.int8.onnx", "v3_e2e_ctc_vocab.txt", "config.json"],
    _ => &[
      "v3_e2e_rnnt_encoder.int8.onnx",
      "v3_e2e_rnnt_decoder.int8.onnx",
      "v3_e2e_rnnt_joint.int8.onnx",
      "v3_e2e_rnnt_vocab.txt",
      "config.json",
    ],
  }
}

pub fn list_variants_status(models_dir: &Path) -> Value {
  let variants: Vec<VariantStatus> = VARIANTS
    .iter()
    .map(|(id, label, hint)| build_variant_status(models_dir, id, label, *hint))
    .collect();
  json!({ "variants": variants })
}

fn build_variant_status(
  models_dir: &Path,
  variant: &str,
  label: &str,
  size_hint_bytes: u64,
) -> VariantStatus {
  let target = models_dir.join(variant);
  let ready = is_variant_ready_on_disk(models_dir, variant);
  let installed_bytes = directory_size(&target);
  let progress = read_progress_file(&target);
  let phase = progress
    .as_ref()
    .and_then(|p| p.get("phase"))
    .and_then(|v| v.as_str())
    .unwrap_or("idle")
    .to_string();
  let percent = progress
    .as_ref()
    .and_then(|p| p.get("percent"))
    .and_then(|v| v.as_u64())
    .unwrap_or(0) as u8;
  let message = progress
    .as_ref()
    .and_then(|p| p.get("message"))
    .and_then(|v| v.as_str())
    .map(str::to_string);
  let downloading =
    matches!(phase.as_str(), "starting" | "download" | "cancelling") && !ready;

  const PARTIAL_BYTES: u64 = 50_000_000;
  let state = if downloading {
    "downloading"
  } else if ready {
    "ready"
  } else if installed_bytes >= PARTIAL_BYTES {
    "partial"
  } else {
    "missing"
  };

  VariantStatus {
    variant: variant.to_string(),
    label: label.to_string(),
    state: state.to_string(),
    ready,
    installed_bytes,
    installed_human: format_bytes(installed_bytes),
    size_hint_bytes,
    size_hint_human: format_bytes(size_hint_bytes),
    downloading,
    phase,
    percent,
    message,
  }
}

fn files_present(dir: &Path, names: &[&str]) -> bool {
  names
    .iter()
    .all(|n| dir.join(n).metadata().map(|m| m.len() > 0).unwrap_or(false))
}

pub fn directory_size(path: &Path) -> u64 {
  if !path.is_dir() {
    return 0;
  }
  let mut total = 0u64;
  if let Ok(entries) = fs::read_dir(path) {
    for entry in entries.flatten() {
      let p = entry.path();
      if p.is_file() {
        total += entry.metadata().map(|m| m.len()).unwrap_or(0);
      } else if p.is_dir() {
        total += directory_size(&p);
      }
    }
  }
  total
}

pub fn format_bytes(size: u64) -> String {
  if size == 0 {
    return "—".into();
  }
  const UNITS: [&str; 5] = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let mut value = size as f64;
  for unit in UNITS {
    if value < 1024.0 || unit == "ТБ" {
      if unit == "Б" {
        return format!("{size} {unit}");
      }
      return format!("{value:.1} {unit}");
    }
    value /= 1024.0;
  }
  format!("{size} Б")
}

fn read_progress_file(target: &Path) -> Option<Value> {
  let path = target.join(".download_progress.json");
  let text = fs::read_to_string(path).ok()?;
  serde_json::from_str(&text).ok()
}

pub fn write_progress_cancelled(models_dir: &Path, variant: &str) {
  let target = models_dir.join(variant);
  let _ = fs::create_dir_all(&target);
  let payload = json!({
    "variant": variant,
    "percent": 0,
    "message": "загрузка отменена",
    "phase": "cancelled",
    "error": null
  });
  let _ = fs::write(
    target.join(".download_progress.json"),
    payload.to_string(),
  );
}

pub fn delete_variant_dir(models_dir: &Path, variant: &str) -> Result<(), String> {
  let target = models_dir.join(variant);
  if target.is_dir() {
    fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
  }
  Ok(())
}

pub fn valid_variant(variant: &str) -> bool {
  VARIANTS.iter().any(|(id, _, _)| *id == variant)
}

pub fn variant_dir(models_dir: &Path, variant: &str) -> std::path::PathBuf {
  models_dir.join(variant)
}

/// Файлы модели и Silero VAD на месте (та же проверка, что в воркере).
pub fn is_variant_ready_on_disk(models_dir: &Path, variant: &str) -> bool {
  files_present(&variant_dir(models_dir, variant), variant_files(variant))
    && files_present(&models_dir.join("silero-vad"), &["silero_vad.onnx", "config.json"])
}
