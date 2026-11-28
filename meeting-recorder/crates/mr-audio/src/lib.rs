//! START_MODULE_CONTRACT
//!   PURPOSE: Захват микрофона и системного звука (WASAPI loopback) в процессе приложения.
//!   SCOPE: LiveCapture (пары кадров 16 kHz для записи), список устройств, preflight, self-test mic,
//!          уровни сигнала, активные сессии захвата для детектора встреч.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-AUDIO, V-M-AUDIO, Phase-RW, docs/core-rework-plan.xml
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   resample        — band-limited ресемплер → 16 kHz
//!   pairing         — FramePairer: пары кадров mic/system
//!   wasapi_stream   — CaptureStream (один WASAPI-поток), классификация ошибок
//!   live            — LiveCapture + уровни + mock-источник
//!   devices         — list_devices, preflight
//!   sessions        — активные сессии захвата микрофона (детектор)
//!   mic_self_test   — запись 3 с с микрофона в WAV
//!   wav_io          — минимальное чтение/запись PCM WAV
//! END_MODULE_MAP
//!
//! START_CHANGE_SUMMARY
//!   Phase-RW: удалены portaudio-kit (Python helper), cpal/Handy, mic_hub, application loopback и
//!   legacy WASAPI-перебор форматов. Один путь: shared-mode WASAPI на mix-формате.
//! END_CHANGE_SUMMARY

pub mod devices;
mod live;
pub mod mic_self_test;
pub mod pairing;
pub mod resample;
pub mod sessions;
pub mod wasapi_stream;
mod wav_io;

pub use devices::{
  list_devices, list_devices_timed, preflight, preflight_loopback, AudioDevice, DeviceKind,
  PreflightLoopbackResult, PreflightResult,
};
pub use live::{
  capture_session_active, last_capture_peak_rms, last_mic_level, last_system_level, CaptureInfo,
  IngestFn, LiveCapture,
};
pub use sessions::{active_capture_sessions, CaptureSession};
pub use wav_io::{read_wav_mono_f32, write_wav_i16};

#[derive(Debug, thiserror::Error)]
pub enum AudioError {
  /// Initialize отклонён для процесса целиком (антивирус / политика приватности).
  #[error("захват звука заблокирован для {kind} ({device}), HRESULT 0x{hresult:08X}")]
  CaptureBlocked {
    kind: String,
    device: String,
    hresult: u32,
  },
  #[error("устройство не найдено: {0}")]
  DeviceNotFound(String),
  #[error("устройство отключено: {0}")]
  DeviceLost(String),
  #[error("{kind}: {message}")]
  Device { kind: String, message: String },
  #[error("захват звука поддерживается только на Windows")]
  Unsupported,
}

impl AudioError {
  /// Текст для пользователя (tray-уведомление, настройки).
  pub fn user_message_ru(&self) -> String {
    match self {
      AudioError::CaptureBlocked { kind, .. } => {
        let what = if kind == "loopback" { "системного звука" } else { "микрофона" };
        format!(
          "Windows отказал программе в захвате {what}. Обычно это делает антивирус \
           (например, «Защита аудиопотока» в Kaspersky Endpoint Security) или политика приватности. \
           Добавьте meeting-recorder.exe в доверенные программы антивируса и разрешите \
           классическим приложениям доступ к микрофону в «Параметры → Конфиденциальность»."
        )
      }
      AudioError::DeviceNotFound(kind) => {
        if kind == "loopback" {
          "Не найдено устройство вывода звука для записи собеседников.".into()
        } else {
          "Не найден микрофон. Подключите гарнитуру или выберите устройство в настройках.".into()
        }
      }
      AudioError::DeviceLost(_) => "Аудиоустройство отключилось во время записи.".into(),
      AudioError::Device { message, .. } => format!("Ошибка аудиоустройства: {message}"),
      AudioError::Unsupported => "Захват звука доступен только в Windows.".into(),
    }
  }
}

/// Порог RMS: идёт ли сейчас звук в активной записи (для tray-индикации).
pub fn mic_signal_active(threshold: f32) -> bool {
  capture_session_active() && last_capture_peak_rms() > threshold
}
