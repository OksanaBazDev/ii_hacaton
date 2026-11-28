//! START_MODULE_CONTRACT
//!   PURPOSE: Один поток захвата WASAPI (микрофон или loopback устройства вывода) → mono f32 16 kHz.
//!   SCOPE: CaptureStream::open / read_available / stop; разбор mix-формата; классификация ошибок.
//!   DEPENDS: M-CONFIG (нет прямой), resample
//!   LINKS: M-AUDIO, RW-103, docs/core-rework-plan.xml#D-1,D-2
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   StreamKind          — Microphone | Loopback
//!   CaptureStream       — shared-mode polling клиент на родном mix-формате
//!   SampleLayout        — описание формата пакета (float/int, контейнер, каналы)
//!   decode_mono         — пакет байт → mono f32 (среднее по каналам)
//!   classify_init_error — HRESULT Initialize → AudioError (CaptureBlocked для E_INVALIDARG/E_ACCESSDENIED)
//!   resolve_device      — default endpoint или подсказка (id / подстрока имени)
//! END_MODULE_MAP
//!
//! COM-объекты WASAPI не Send: поток, вызвавший `open`, должен же вызывать `read_available`.
//!
//! Почему так: родной mix-формат в shared-режиме без AUTOCONVERTPCM принимается любым исправным
//! аудиодвижком; конвертация, даунмикс и ресемплинг делаются у нас. Если Initialize всё равно
//! отвечает E_INVALIDARG/E_ACCESSDENIED, это не формат — это запрет захвата для процесса
//! (на машине разработки: Kaspersky Endpoint Security), и мы сообщаем об этом явно.

use crate::resample::Resampler;
use crate::AudioError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamKind {
  Microphone,
  Loopback,
}

impl StreamKind {
  pub fn label(self) -> &'static str {
    match self {
      StreamKind::Microphone => "mic",
      StreamKind::Loopback => "loopback",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleKind {
  Float,
  Int,
}

/// Формат одного кадра пакета WASAPI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SampleLayout {
  pub kind: SampleKind,
  /// Размер контейнера одного сэмпла в байтах (2, 3 или 4).
  pub container_bytes: usize,
  pub channels: usize,
}

impl SampleLayout {
  pub fn block_align(&self) -> usize {
    self.container_bytes * self.channels
  }
}

pub const E_INVALIDARG: u32 = 0x8007_0057;
pub const E_ACCESSDENIED: u32 = 0x8007_0005;
pub const AUDCLNT_E_DEVICE_INVALIDATED: u32 = 0x8889_0004;
pub const AUDCLNT_E_DEVICE_IN_USE: u32 = 0x8889_000A;

// START_FUNCTION_decode_mono
/// Декодирует целые кадры из `bytes` в mono f32 (среднее по каналам). Хвост неполного кадра игнорируется.
pub fn decode_mono(bytes: &[u8], layout: SampleLayout, out: &mut Vec<f32>) {
  let ba = layout.block_align();
  if ba == 0 {
    return;
  }
  let inv_ch = 1.0 / layout.channels as f32;
  for frame in bytes.chunks_exact(ba) {
    let mut acc = 0.0f32;
    for c in 0..layout.channels {
      let s = &frame[c * layout.container_bytes..(c + 1) * layout.container_bytes];
      acc += match (layout.kind, layout.container_bytes) {
        (SampleKind::Float, 4) => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
        (SampleKind::Float, 8) => {
          f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]) as f32
        }
        (SampleKind::Int, 2) => i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
        (SampleKind::Int, 3) => {
          let v = i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8;
          v as f32 / 8_388_608.0
        }
        (SampleKind::Int, 4) => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32 / 2_147_483_648.0,
        _ => 0.0,
      };
    }
    out.push(acc * inv_ch);
  }
}
// END_FUNCTION_decode_mono

// START_FUNCTION_classify_init_error
pub fn classify_init_error(kind: StreamKind, device: &str, hresult: u32, message: String) -> AudioError {
  match hresult {
    E_INVALIDARG | E_ACCESSDENIED => AudioError::CaptureBlocked {
      kind: kind.label().into(),
      device: device.into(),
      hresult,
    },
    AUDCLNT_E_DEVICE_IN_USE => AudioError::Device {
      kind: kind.label().into(),
      message: format!("устройство занято в эксклюзивном режиме другой программой ({device})"),
    },
    _ => AudioError::Device {
      kind: kind.label().into(),
      message: format!("{device}: {message} (0x{hresult:08X})"),
    },
  }
}
// END_FUNCTION_classify_init_error

/// Подходит ли устройство под подсказку из config (точный id или подстрока имени без регистра).
pub fn device_matches_hint(id: &str, name: &str, hint: &str) -> bool {
  let h = hint.trim();
  if h.is_empty() {
    return false;
  }
  id.eq_ignore_ascii_case(h) || name.to_lowercase().contains(&h.to_lowercase())
}

#[cfg(windows)]
pub use win::CaptureStream;

#[cfg(windows)]
mod win {
  use super::*;
  use wasapi::{
    AudioCaptureClient, AudioClient, Device, DeviceEnumerator, Direction, SampleType, StreamMode,
    WasapiError,
  };

  /// 200 мс буфер движка: с запасом на опрос каждые 10 мс.
  const BUFFER_HNS: i64 = 2_000_000;

  pub(crate) fn hresult_of(e: &WasapiError) -> u32 {
    match e {
      WasapiError::Windows(w) => w.code().0 as u32,
      _ => 0,
    }
  }

  pub(crate) fn ensure_com() {
    // S_FALSE / RPC_E_CHANGED_MODE на уже инициализированном потоке — не ошибка для нас.
    let _ = wasapi::initialize_mta();
  }

  // START_FUNCTION_resolve_device
  pub(crate) fn resolve_device(kind: StreamKind, hint: Option<&str>) -> Result<Device, AudioError> {
    let en = DeviceEnumerator::new().map_err(|e| wasapi_err(kind, "enumerator", e))?;
    let direction = match kind {
      StreamKind::Microphone => Direction::Capture,
      StreamKind::Loopback => Direction::Render,
    };
    if let Some(h) = hint.filter(|h| !h.trim().is_empty()) {
      let col = en
        .get_device_collection(&direction)
        .map_err(|e| wasapi_err(kind, "collection", e))?;
      for dev in &col {
        let Ok(dev) = dev else { continue };
        let id = dev.get_id().unwrap_or_default();
        let name = dev.get_friendlyname().unwrap_or_default();
        if device_matches_hint(&id, &name, h) {
          tracing::info!(
            target: "Audio",
            kind = kind.label(),
            device = %name,
            branch = "device_hint",
            "[Audio][captureStream][BLOCK_DEVICE_HINT_MATCH] device chosen by config hint"
          );
          return Ok(dev);
        }
      }
      tracing::warn!(
        target: "Audio",
        kind = kind.label(),
        hint = h,
        branch = "device_hint_miss",
        "[Audio][captureStream][BLOCK_DEVICE_HINT_MISS] hint not found, using default device"
      );
    }
    en.get_default_device(&direction)
      .map_err(|_| AudioError::DeviceNotFound(kind.label().into()))
  }
  // END_FUNCTION_resolve_device

  fn wasapi_err(kind: StreamKind, what: &str, e: WasapiError) -> AudioError {
    AudioError::Device {
      kind: kind.label().into(),
      message: format!("{what}: {e}"),
    }
  }

  // START_CLASS_CaptureStream
  pub struct CaptureStream {
    kind: StreamKind,
    device_name: String,
    device_id: String,
    client: AudioClient,
    capture: AudioCaptureClient,
    layout: SampleLayout,
    device_rate: u32,
    resampler: Resampler,
    raw: Vec<u8>,
    decoded: Vec<f32>,
  }

  impl CaptureStream {
    // START_METHOD_open
    pub fn open(kind: StreamKind, hint: Option<&str>, out_rate: u32) -> Result<Self, AudioError> {
      ensure_com();
      let device = resolve_device(kind, hint)?;
      let device_name = device.get_friendlyname().unwrap_or_else(|_| "?".into());
      let device_id = device.get_id().unwrap_or_default();
      let mut client = device
        .get_iaudioclient()
        .map_err(|e| wasapi_err(kind, "activate", e))?;
      let fmt = client.get_mixformat().map_err(|e| wasapi_err(kind, "mixformat", e))?;
      let layout = SampleLayout {
        kind: match fmt.get_subformat() {
          Ok(SampleType::Float) => SampleKind::Float,
          _ => SampleKind::Int,
        },
        container_bytes: (fmt.get_bitspersample() / 8) as usize,
        channels: fmt.get_nchannels().max(1) as usize,
      };
      let device_rate = fmt.get_samplespersec();
      // START_BLOCK_INITIALIZE
      if let Err(e) = client.initialize_client(
        &fmt,
        &Direction::Capture,
        &StreamMode::PollingShared {
          autoconvert: false,
          buffer_duration_hns: BUFFER_HNS,
        },
      ) {
        let hr = hresult_of(&e);
        let err = classify_init_error(kind, &device_name, hr, e.to_string());
        match &err {
          AudioError::CaptureBlocked { .. } => tracing::error!(
            target: "Audio",
            kind = kind.label(),
            device = %device_name,
            hresult = format!("0x{hr:08X}"),
            branch = "capture_blocked",
            "[Audio][captureStream][BLOCK_CAPTURE_BLOCKED] Initialize rejected for this process (antivirus / privacy)"
          ),
          _ => tracing::error!(
            target: "Audio",
            kind = kind.label(),
            device = %device_name,
            hresult = format!("0x{hr:08X}"),
            error = %e,
            branch = "capture_init_fail",
            "[Audio][captureStream][BLOCK_CAPTURE_INIT_FAIL] Initialize failed"
          ),
        }
        return Err(err);
      }
      // END_BLOCK_INITIALIZE
      let capture = client
        .get_audiocaptureclient()
        .map_err(|e| wasapi_err(kind, "capture client", e))?;
      let buffer_frames = client.get_buffer_size().unwrap_or(device_rate) as usize;
      client.start_stream().map_err(|e| wasapi_err(kind, "start", e))?;
      tracing::info!(
        target: "Audio",
        kind = kind.label(),
        device = %device_name,
        rate = device_rate,
        channels = layout.channels,
        bits = fmt.get_bitspersample(),
        float = layout.kind == SampleKind::Float,
        branch = "capture_open_ok",
        "[Audio][captureStream][BLOCK_CAPTURE_OPEN_OK] stream started"
      );
      Ok(Self {
        kind,
        device_name,
        device_id,
        client,
        capture,
        layout,
        device_rate,
        resampler: Resampler::new(device_rate, out_rate),
        raw: vec![0u8; buffer_frames.max(1) * layout.block_align()],
        decoded: Vec::new(),
      })
    }
    // END_METHOD_open

    pub fn kind(&self) -> StreamKind {
      self.kind
    }

    pub fn device_name(&self) -> &str {
      &self.device_name
    }

    pub fn device_id(&self) -> &str {
      &self.device_id
    }

    pub fn device_rate(&self) -> u32 {
      self.device_rate
    }

    // START_METHOD_read_available
    /// Забирает все готовые пакеты; дописывает в `out` mono f32 на выходной частоте.
    pub fn read_available(&mut self, out: &mut Vec<f32>) -> Result<(), AudioError> {
      self.decoded.clear();
      loop {
        let pending = match self.capture.get_next_packet_size() {
          Ok(Some(n)) => n,
          Ok(None) => 0,
          Err(e) => return Err(self.read_error(e)),
        };
        if pending == 0 {
          break;
        }
        let need = pending as usize * self.layout.block_align();
        if self.raw.len() < need {
          self.raw.resize(need, 0);
        }
        let (frames, info) = self
          .capture
          .read_from_device(&mut self.raw)
          .map_err(|e| self.read_error(e))?;
        let n = frames as usize;
        if n == 0 {
          break;
        }
        if info.flags.silent {
          // START_BLOCK_SILENT_PACKET
          self.decoded.extend(std::iter::repeat(0.0).take(n));
          // END_BLOCK_SILENT_PACKET
        } else {
          let bytes = n * self.layout.block_align();
          decode_mono(&self.raw[..bytes], self.layout, &mut self.decoded);
        }
      }
      if !self.decoded.is_empty() {
        self.resampler.process(&self.decoded, out);
      }
      Ok(())
    }
    // END_METHOD_read_available

    fn read_error(&self, e: WasapiError) -> AudioError {
      let hr = hresult_of(&e);
      if hr == AUDCLNT_E_DEVICE_INVALIDATED {
        tracing::warn!(
          target: "Audio",
          kind = self.kind.label(),
          device = %self.device_name,
          branch = "device_lost",
          "[Audio][captureStream][BLOCK_DEVICE_LOST] device invalidated"
        );
        return AudioError::DeviceLost(self.kind.label().into());
      }
      AudioError::Device {
        kind: self.kind.label().into(),
        message: format!("read: {e}"),
      }
    }

    pub fn stop(&self) {
      let _ = self.client.stop_stream();
    }
  }

  impl Drop for CaptureStream {
    fn drop(&mut self) {
      self.stop();
    }
  }
  // END_CLASS_CaptureStream

  /// Текущий default render endpoint id (для перехода loopback на новое устройство вывода).
  pub(crate) fn default_render_id() -> Option<String> {
    ensure_com();
    DeviceEnumerator::new()
      .ok()?
      .get_default_device(&Direction::Render)
      .ok()?
      .get_id()
      .ok()
  }
}

#[cfg(windows)]
pub(crate) use win::{default_render_id, ensure_com};

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn decode_float_stereo_downmix() {
    let layout = SampleLayout { kind: SampleKind::Float, container_bytes: 4, channels: 2 };
    let mut bytes = Vec::new();
    for (l, r) in [(0.5f32, -0.5f32), (1.0, 0.0)] {
      bytes.extend(l.to_le_bytes());
      bytes.extend(r.to_le_bytes());
    }
    let mut out = Vec::new();
    decode_mono(&bytes, layout, &mut out);
    assert_eq!(out, vec![0.0, 0.5]);
  }

  #[test]
  fn decode_int16_and_int24() {
    let l16 = SampleLayout { kind: SampleKind::Int, container_bytes: 2, channels: 1 };
    let mut out = Vec::new();
    decode_mono(&(-16384i16).to_le_bytes(), l16, &mut out);
    assert_eq!(out, vec![-0.5]);
    let l24 = SampleLayout { kind: SampleKind::Int, container_bytes: 3, channels: 1 };
    let v: i32 = 4_194_304; // 0.5 * 2^23
    let b = v.to_le_bytes();
    out.clear();
    decode_mono(&[b[0], b[1], b[2]], l24, &mut out);
    assert!((out[0] - 0.5).abs() < 1e-6);
    let neg: i32 = -4_194_304;
    let b = neg.to_le_bytes();
    out.clear();
    decode_mono(&[b[0], b[1], b[2]], l24, &mut out);
    assert!((out[0] + 0.5).abs() < 1e-6);
  }

  #[test]
  fn decode_ignores_partial_frame() {
    let layout = SampleLayout { kind: SampleKind::Float, container_bytes: 4, channels: 2 };
    let mut out = Vec::new();
    decode_mono(&[0u8; 12], layout, &mut out);
    assert_eq!(out.len(), 1);
  }

  #[test]
  fn init_error_invalidarg_is_capture_blocked() {
    let e = classify_init_error(StreamKind::Microphone, "Mic", E_INVALIDARG, "x".into());
    assert!(matches!(e, AudioError::CaptureBlocked { hresult: E_INVALIDARG, .. }));
    let e = classify_init_error(StreamKind::Loopback, "Spk", 0x8889_0008, "x".into());
    assert!(matches!(e, AudioError::Device { .. }));
  }

  #[test]
  fn device_hint_matching() {
    assert!(device_matches_hint("{0.0.1}.{abc}", "Микрофон (Jabra Evolve)", "jabra"));
    assert!(device_matches_hint("{0.0.1}.{ABC}", "x", "{0.0.1}.{abc}"));
    assert!(!device_matches_hint("id", "Realtek", ""));
    assert!(!device_matches_hint("id", "Realtek", "Jabra"));
  }
}
