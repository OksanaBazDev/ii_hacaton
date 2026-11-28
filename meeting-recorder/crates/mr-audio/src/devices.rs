//! START_MODULE_CONTRACT
//!   PURPOSE: Список аудиоустройств и preflight захвата — в процессе, без внешних помощников.
//!   SCOPE: list_devices, list_devices_timed, preflight, preflight_loopback (совместимость UI).
//!   DEPENDS: M-CONFIG, wasapi_stream
//!   LINKS: M-AUDIO, RW-105
//! END_MODULE_CONTRACT

use std::time::Duration;

use mr_config::AudioConfig;

use crate::AudioError;

#[derive(Debug, Clone)]
pub struct AudioDevice {
  pub id: String,
  pub name: String,
  pub kind: DeviceKind,
  pub is_default: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKind {
  Microphone,
  Loopback,
}

// START_FUNCTION_list_devices
/// Активные устройства записи (Microphone) и вывода (Loopback = их системный звук).
pub fn list_devices() -> Vec<AudioDevice> {
  #[cfg(windows)]
  {
    use wasapi::{DeviceEnumerator, Direction};
    crate::wasapi_stream::ensure_com();
    let Ok(en) = DeviceEnumerator::new() else {
      return Vec::new();
    };
    let mut out = Vec::new();
    for (direction, kind) in [
      (Direction::Capture, DeviceKind::Microphone),
      (Direction::Render, DeviceKind::Loopback),
    ] {
      let default_id = en
        .get_default_device(&direction)
        .ok()
        .and_then(|d| d.get_id().ok());
      let Ok(col) = en.get_device_collection(&direction) else {
        continue;
      };
      for dev in &col {
        let Ok(dev) = dev else { continue };
        let id = dev.get_id().unwrap_or_default();
        out.push(AudioDevice {
          name: dev.get_friendlyname().unwrap_or_else(|_| id.clone()),
          is_default: default_id.as_deref() == Some(id.as_str()),
          id,
          kind,
        });
      }
    }
    tracing::debug!(
      target: "Audio",
      count = out.len(),
      branch = "list_devices",
      "[Audio][listDevices][BLOCK_LIST_DEVICES] devices enumerated"
    );
    out
  }
  #[cfg(not(windows))]
  {
    Vec::new()
  }
}
// END_FUNCTION_list_devices

/// Перечисление в отдельном потоке с таймаутом (защита UI от зависшего драйвера).
pub fn list_devices_timed(timeout: Duration) -> Vec<AudioDevice> {
  let (tx, rx) = std::sync::mpsc::sync_channel(1);
  std::thread::spawn(move || {
    let _ = tx.send(list_devices());
  });
  rx.recv_timeout(timeout).unwrap_or_else(|_| {
    tracing::warn!(
      target: "Audio",
      branch = "list_devices_timeout",
      "[Audio][listDevices][BLOCK_LIST_DEVICES_TIMEOUT] device enumeration timed out"
    );
    Vec::new()
  })
}

#[derive(Debug, Clone)]
pub struct PreflightResult {
  pub mic: Result<String, String>,
  pub loopback: Result<String, String>,
  /// true, если хоть один поток отклонён как CaptureBlocked.
  pub blocked: bool,
}

impl PreflightResult {
  pub fn can_record(&self) -> bool {
    self.mic.is_ok()
  }
}

// START_FUNCTION_preflight
/// Открывает mic и loopback на короткое время в отдельном потоке (COM MTA).
pub fn preflight(config: &AudioConfig) -> PreflightResult {
  if std::env::var("MR_AUDIO_MOCK").ok().as_deref() == Some("1") {
    return PreflightResult {
      mic: Ok("mock-mic".into()),
      loopback: Ok("mock-loopback".into()),
      blocked: false,
    };
  }
  let cfg = config.clone();
  let handle = std::thread::spawn(move || preflight_inner(&cfg));
  let result = handle.join().unwrap_or_else(|_| PreflightResult {
    mic: Err("preflight panic".into()),
    loopback: Err("preflight panic".into()),
    blocked: false,
  });
  tracing::info!(
    target: "Audio",
    mic = ?result.mic,
    loopback = ?result.loopback,
    blocked = result.blocked,
    branch = if result.can_record() { "preflight_ok" } else { "preflight_fail" },
    "[Audio][preflight][BLOCK_PREFLIGHT] capture preflight finished"
  );
  result
}
// END_FUNCTION_preflight

#[cfg(windows)]
fn preflight_inner(cfg: &AudioConfig) -> PreflightResult {
  use crate::wasapi_stream::{CaptureStream, StreamKind};
  let mut blocked = false;
  let mut probe = |kind: StreamKind, hint: Option<&str>| -> Result<String, String> {
    match CaptureStream::open(kind, hint, cfg.sample_rate) {
      Ok(s) => Ok(s.device_name().to_string()),
      Err(e) => {
        blocked |= matches!(e, AudioError::CaptureBlocked { .. });
        Err(e.user_message_ru())
      }
    }
  };
  let mic = probe(StreamKind::Microphone, cfg.devices.microphone_id.as_deref());
  let loopback = probe(StreamKind::Loopback, cfg.devices.loopback_id.as_deref());
  PreflightResult { mic, loopback, blocked }
}

#[cfg(not(windows))]
fn preflight_inner(_cfg: &AudioConfig) -> PreflightResult {
  let msg = AudioError::Unsupported.user_message_ru();
  PreflightResult {
    mic: Err(msg.clone()),
    loopback: Err(msg),
    blocked: false,
  }
}

/// Совместимость с UI настроек: результат по loopback (+ причина, если не пишет и mic).
#[derive(Debug, Clone)]
pub struct PreflightLoopbackResult {
  pub ok: bool,
  pub device_name: Option<String>,
  pub reason_code: Option<String>,
  pub message_ru: String,
}

pub fn preflight_loopback(config: &AudioConfig) -> PreflightLoopbackResult {
  let r = preflight(config);
  match (&r.mic, &r.loopback) {
    (Ok(_), Ok(dev)) => PreflightLoopbackResult {
      ok: true,
      device_name: Some(dev.clone()),
      reason_code: None,
      message_ru: format!("Системный звук: {dev}"),
    },
    (Err(e), _) => PreflightLoopbackResult {
      ok: false,
      device_name: None,
      reason_code: Some(if r.blocked { "capture_blocked" } else { "mic_unavailable" }.into()),
      message_ru: e.clone(),
    },
    (Ok(_), Err(e)) => PreflightLoopbackResult {
      ok: false,
      device_name: None,
      reason_code: Some(if r.blocked { "capture_blocked" } else { "loopback_unavailable" }.into()),
      message_ru: e.clone(),
    },
  }
}
