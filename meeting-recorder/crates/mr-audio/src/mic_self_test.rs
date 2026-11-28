//! START_MODULE_CONTRACT
//!   PURPOSE: Проверка микрофона из настроек: короткая запись в WAV + пик уровня.
//!   SCOPE: run, play_wav, default_test_dir.
//!   DEPENDS: M-CONFIG, wasapi_stream, wav_io
//!   LINKS: M-AUDIO, M-UI, RW-105
//! END_MODULE_CONTRACT

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mr_config::AudioConfig;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MicSelfTestResult {
  pub ok: bool,
  pub device_name: Option<String>,
  pub sample_rate: u32,
  pub samples_count: usize,
  pub peak: f32,
  pub duration_sec: f64,
  pub wav_path: Option<String>,
  pub open_error: Option<String>,
  pub summary: String,
}

/// Ниже этого пика считаем, что микрофон «молчит» (выключен / не то устройство).
const SILENT_PEAK: f32 = 0.002;

fn failed(rate: u32, msg: String) -> MicSelfTestResult {
  MicSelfTestResult {
    ok: false,
    device_name: None,
    sample_rate: rate,
    samples_count: 0,
    peak: 0.0,
    duration_sec: 0.0,
    wav_path: None,
    open_error: Some(msg.clone()),
    summary: msg,
  }
}

// START_FUNCTION_run
/// Записывает `record_for` с микрофона (в отдельном потоке, COM MTA). Не вызывать во время записи встречи.
pub fn run(config: &AudioConfig, out_dir: &Path, record_for: Duration) -> MicSelfTestResult {
  let cfg = config.clone();
  let dir = out_dir.to_path_buf();
  std::thread::spawn(move || run_inner(&cfg, &dir, record_for))
    .join()
    .unwrap_or_else(|_| failed(config.sample_rate, "сбой потока теста".into()))
}
// END_FUNCTION_run

#[cfg(windows)]
fn run_inner(cfg: &AudioConfig, out_dir: &Path, record_for: Duration) -> MicSelfTestResult {
  use crate::wasapi_stream::{CaptureStream, StreamKind};
  let rate = cfg.sample_rate;
  let mut stream = match CaptureStream::open(StreamKind::Microphone, cfg.devices.microphone_id.as_deref(), rate) {
    Ok(s) => s,
    Err(e) => return failed(rate, e.user_message_ru()),
  };
  let device = stream.device_name().to_string();
  let mut samples: Vec<f32> = Vec::new();
  let t0 = Instant::now();
  while t0.elapsed() < record_for {
    std::thread::sleep(Duration::from_millis(20));
    if let Err(e) = stream.read_available(&mut samples) {
      return failed(rate, e.user_message_ru());
    }
  }
  drop(stream);
  let peak = samples.iter().fold(0.0f32, |m, v| m.max(v.abs()));
  let pcm: Vec<i16> = samples.iter().map(|v| crate::pairing::to_i16(*v)).collect();
  let slug = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_secs())
    .unwrap_or(0);
  let path = out_dir.join(format!("mic-test-{slug}.wav"));
  let wav_path = crate::write_wav_i16(&path, &pcm, rate)
    .ok()
    .map(|_| path.display().to_string());
  let ok = peak >= SILENT_PEAK && !samples.is_empty();
  let summary = if samples.is_empty() {
    format!("{device}: данные не поступают")
  } else if ok {
    format!("{device}: сигнал есть (пик {:.0}%)", peak * 100.0)
  } else {
    format!("{device}: тишина — проверьте, не выключен ли микрофон")
  };
  tracing::info!(
    target: "Audio",
    device = %device,
    peak,
    samples = samples.len(),
    branch = if ok { "mic_self_test_ok" } else { "mic_self_test_silent" },
    "[Audio][micSelfTest][BLOCK_MIC_SELF_TEST] self-test finished"
  );
  MicSelfTestResult {
    ok,
    device_name: Some(device),
    sample_rate: rate,
    samples_count: samples.len(),
    peak,
    duration_sec: samples.len() as f64 / rate as f64,
    wav_path,
    open_error: None,
    summary,
  }
}

#[cfg(not(windows))]
fn run_inner(cfg: &AudioConfig, _out_dir: &Path, _record_for: Duration) -> MicSelfTestResult {
  failed(cfg.sample_rate, crate::AudioError::Unsupported.user_message_ru())
}

/// Воспроизведение WAV (Windows, System.Media.SoundPlayer).
#[cfg(windows)]
pub fn play_wav(path: &Path) -> Result<(), String> {
  if !path.is_file() {
    return Err(format!("файл не найден: {}", path.display()));
  }
  let escaped = path.display().to_string().replace('\'', "''");
  let script = format!("(New-Object System.Media.SoundPlayer '{escaped}').PlaySync()");
  let status = std::process::Command::new("powershell")
    .args(["-NoProfile", "-Command", &script])
    .status()
    .map_err(|e| format!("запуск воспроизведения: {e}"))?;
  if status.success() {
    Ok(())
  } else {
    Err("воспроизведение завершилось с ошибкой".into())
  }
}

#[cfg(not(windows))]
pub fn play_wav(_path: &Path) -> Result<(), String> {
  Err("воспроизведение теста доступно только в Windows".into())
}

pub fn default_test_dir(home: &Path) -> PathBuf {
  home.join("data").join("mic-test")
}
