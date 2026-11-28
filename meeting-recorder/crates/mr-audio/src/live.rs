//! START_MODULE_CONTRACT
//!   PURPOSE: Живой захват встречи: mic + loopback → пары кадров 100 мс (16 kHz s16) в IngestFn.
//!   SCOPE: LiveCapture::start / stop / info; уровни сигнала; mock-источник для тестов и E2E.
//!   DEPENDS: M-CONFIG, wasapi_stream, pairing
//!   LINKS: M-AUDIO, RW-104, docs/core-rework-plan.xml#DF-RW-CAPTURE
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   LiveCapture            — один поток захвата, опрос обоих потоков каждые 10 мс
//!   CaptureInfo            — какие устройства открыты (для UI/логов)
//!   capture_session_active — идёт ли захват сейчас
//!   last_*_level           — RMS последнего кадра (для tray и детектора)
//!   MockSource             — синтетика или WAV-файлы в реальном времени (MR_AUDIO_MOCK=1)
//! END_MODULE_MAP
//!
//! Поток захвата:
//! - mic обязателен: если он не открылся, start() возвращает ошибку (запись без голоса пользователя
//!   бессмысленна и раньше молча давала пустые файлы);
//! - loopback желателен: при ошибке запись идёт, system-дорожка — тишина, info.loopback_error заполнен;
//! - при смене устройства вывода по умолчанию loopback переоткрывается на новом устройстве;
//! - если mic пропал (выдернули гарнитуру), таймлайн добивается тишиной по настенным часам,
//!   а поток пытается переоткрыть устройство раз в секунду.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use mr_config::AudioConfig;

use crate::pairing::FramePairer;
use crate::AudioError;

pub type IngestFn = Arc<dyn Fn(&[i16], &[i16]) + Send + Sync>;

const FRAME_MS: u32 = 100;
const POLL: Duration = Duration::from_millis(10);
const START_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

static CAPTURE_ACTIVE: AtomicBool = AtomicBool::new(false);
static MIC_LEVEL: AtomicU32 = AtomicU32::new(0);
static SYS_LEVEL: AtomicU32 = AtomicU32::new(0);

pub fn capture_session_active() -> bool {
  CAPTURE_ACTIVE.load(Ordering::Relaxed)
}

pub fn last_mic_level() -> f32 {
  f32::from_bits(MIC_LEVEL.load(Ordering::Relaxed))
}

pub fn last_system_level() -> f32 {
  f32::from_bits(SYS_LEVEL.load(Ordering::Relaxed))
}

/// Максимум из уровней mic и system (0..1 RMS).
pub fn last_capture_peak_rms() -> f32 {
  last_mic_level().max(last_system_level())
}

fn frame_rms(samples: &[i16]) -> f32 {
  if samples.is_empty() {
    return 0.0;
  }
  let sum: f64 = samples.iter().map(|s| (*s as f64 / 32768.0).powi(2)).sum();
  (sum / samples.len() as f64).sqrt() as f32
}

#[derive(Debug, Clone, Default)]
pub struct CaptureInfo {
  pub mic_device: String,
  pub loopback_device: Option<String>,
  pub loopback_error: Option<String>,
  pub mock: bool,
}

// START_CLASS_LiveCapture
pub struct LiveCapture {
  stop: Arc<AtomicBool>,
  thread: Option<JoinHandle<()>>,
  info: CaptureInfo,
}

impl LiveCapture {
  // START_METHOD_start
  pub fn start(config: &AudioConfig, ingest: IngestFn) -> Result<Self, AudioError> {
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<CaptureInfo, AudioError>>(1);
    let cfg = config.clone();
    let stop_flag = Arc::clone(&stop);
    let mock = std::env::var("MR_AUDIO_MOCK").ok().as_deref() == Some("1");
    let thread = std::thread::Builder::new()
      .name("mr-capture".into())
      .spawn(move || {
        if mock {
          mock::run(&cfg, ingest, stop_flag, ready_tx);
        } else {
          run_capture_thread(&cfg, ingest, stop_flag, ready_tx);
        }
      })
      .map_err(|e| AudioError::Device {
        kind: "capture".into(),
        message: format!("spawn: {e}"),
      })?;
    match ready_rx.recv_timeout(START_TIMEOUT) {
      Ok(Ok(info)) => {
        CAPTURE_ACTIVE.store(true, Ordering::Relaxed);
        tracing::info!(
          target: "Audio",
          mic = %info.mic_device,
          loopback = ?info.loopback_device,
          loopback_error = ?info.loopback_error,
          mock = info.mock,
          branch = if info.loopback_device.is_some() { "dual_track" } else { "mic_only" },
          "[Audio][liveCapture][BLOCK_CAPTURE_STARTED] capture running"
        );
        Ok(Self {
          stop,
          thread: Some(thread),
          info,
        })
      }
      Ok(Err(e)) => {
        let _ = thread.join();
        Err(e)
      }
      Err(_) => {
        stop.store(true, Ordering::Relaxed);
        tracing::error!(
          target: "Audio",
          branch = "start_timeout",
          "[Audio][liveCapture][BLOCK_CAPTURE_START_TIMEOUT] capture thread did not report readiness"
        );
        Err(AudioError::Device {
          kind: "capture".into(),
          message: "устройство не ответило за 5 с".into(),
        })
      }
    }
  }
  // END_METHOD_start

  pub fn info(&self) -> &CaptureInfo {
    &self.info
  }

  // START_METHOD_stop
  /// Останавливает захват; ждёт поток не дольше STOP_TIMEOUT (хвост кадров уходит в ingest).
  pub fn stop(mut self) {
    self.stop.store(true, Ordering::Relaxed);
    if let Some(handle) = self.thread.take() {
      let deadline = Instant::now() + STOP_TIMEOUT;
      while !handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
      }
      if handle.is_finished() {
        let _ = handle.join();
      } else {
        tracing::warn!(
          target: "Audio",
          branch = "stop_timeout",
          "[Audio][liveCapture][BLOCK_CAPTURE_STOP_TIMEOUT] capture thread detached after timeout"
        );
      }
    }
    CAPTURE_ACTIVE.store(false, Ordering::Relaxed);
    MIC_LEVEL.store(0, Ordering::Relaxed);
    SYS_LEVEL.store(0, Ordering::Relaxed);
    tracing::info!(
      target: "Audio",
      branch = "capture_stopped",
      "[Audio][liveCapture][BLOCK_CAPTURE_STOPPED] capture stopped"
    );
  }
  // END_METHOD_stop
}

impl Drop for LiveCapture {
  fn drop(&mut self) {
    self.stop.store(true, Ordering::Relaxed);
  }
}
// END_CLASS_LiveCapture

fn emit(pairer: &mut FramePairer, drain: bool, ingest: &IngestFn) {
  let pairs = if drain { pairer.drain_all() } else { pairer.pop_ready() };
  for (mic, sys) in pairs {
    MIC_LEVEL.store(frame_rms(&mic).to_bits(), Ordering::Relaxed);
    SYS_LEVEL.store(frame_rms(&sys).to_bits(), Ordering::Relaxed);
    ingest(&mic, &sys);
  }
}

fn frame_samples(cfg: &AudioConfig) -> usize {
  (cfg.sample_rate * FRAME_MS / 1000) as usize
}

#[cfg(windows)]
fn run_capture_thread(
  cfg: &AudioConfig,
  ingest: IngestFn,
  stop: Arc<AtomicBool>,
  ready: mpsc::SyncSender<Result<CaptureInfo, AudioError>>,
) {
  use crate::wasapi_stream::{default_render_id, CaptureStream, StreamKind};

  let rate = cfg.sample_rate;
  let mic_hint = cfg.devices.microphone_id.clone();
  let loop_hint = cfg.devices.loopback_id.clone();
  // START_BLOCK_OPEN_STREAMS
  let mut mic = match CaptureStream::open(StreamKind::Microphone, mic_hint.as_deref(), rate) {
    Ok(s) => s,
    Err(e) => {
      let _ = ready.send(Err(e));
      return;
    }
  };
  let (mut lb, loopback_error) =
    match CaptureStream::open(StreamKind::Loopback, loop_hint.as_deref(), rate) {
      Ok(s) => (Some(s), None),
      Err(e) => {
        tracing::warn!(
          target: "Audio",
          error = %e,
          branch = "loopback_unavailable",
          "[Audio][liveCapture][BLOCK_LOOPBACK_UNAVAILABLE] recording mic only"
        );
        (None, Some(e.user_message_ru()))
      }
    };
  // END_BLOCK_OPEN_STREAMS
  let info = CaptureInfo {
    mic_device: mic.device_name().to_string(),
    loopback_device: lb.as_ref().map(|s| s.device_name().to_string()),
    loopback_error,
    mock: false,
  };
  if ready.send(Ok(info)).is_err() {
    return;
  }

  let follow_default = loop_hint.as_deref().map(str::trim).unwrap_or("").is_empty();
  let mut loop_id = lb.as_ref().map(|s| s.device_id().to_string());
  let mut pairer = FramePairer::new(frame_samples(cfg));
  let mut mic_buf = Vec::with_capacity(4096);
  let mut sys_buf = Vec::with_capacity(4096);
  let mut mic_ok = true;
  let mut mic_lost_at = Instant::now();
  let mut mic_last_retry = Instant::now();
  let mut last_default_check = Instant::now();

  // START_BLOCK_CAPTURE_LOOP
  while !stop.load(Ordering::Relaxed) {
    std::thread::sleep(POLL);
    if mic_ok {
      if let Err(e) = mic.read_available(&mut mic_buf) {
        tracing::warn!(target: "Audio", error = %e, branch = "mic_read_fail",
          "[Audio][liveCapture][BLOCK_MIC_READ_FAIL] mic stream lost, filling silence");
        mic_ok = false;
        mic_lost_at = Instant::now();
      }
    }
    if !mic_ok {
      // START_BLOCK_MIC_OUTAGE
      let elapsed = mic_lost_at.elapsed();
      let n = (elapsed.as_secs_f64() * rate as f64) as usize;
      mic_buf.extend(std::iter::repeat(0.0).take(n));
      mic_lost_at = Instant::now();
      if mic_last_retry.elapsed() >= Duration::from_secs(1) {
        mic_last_retry = Instant::now();
        if let Ok(s) = CaptureStream::open(StreamKind::Microphone, mic_hint.as_deref(), rate) {
          tracing::info!(target: "Audio", device = %s.device_name(), branch = "mic_reopen",
            "[Audio][liveCapture][BLOCK_MIC_REOPEN] mic reopened");
          mic = s;
          mic_ok = true;
        }
      }
      // END_BLOCK_MIC_OUTAGE
    }
    if let Some(stream) = lb.as_mut() {
      if let Err(e) = stream.read_available(&mut sys_buf) {
        tracing::warn!(target: "Audio", error = %e, branch = "loopback_read_fail",
          "[Audio][liveCapture][BLOCK_LOOPBACK_READ_FAIL] loopback lost, will reopen");
        lb = None;
        loop_id = None;
      }
    }
    if last_default_check.elapsed() >= Duration::from_secs(2) {
      // START_BLOCK_LOOPBACK_MAINTAIN
      // Раз в 2 с: loopback пропал → переоткрыть; вывод по умолчанию сменился → перейти на него.
      // loop_id меняется только при успешном открытии, иначе неудачная попытка повторится.
      last_default_check = Instant::now();
      let (want_reopen, hint) = if follow_default {
        let current = default_render_id();
        (current.is_some() && (lb.is_none() || current != loop_id), None)
      } else {
        (lb.is_none(), loop_hint.as_deref())
      };
      if want_reopen {
        match CaptureStream::open(StreamKind::Loopback, hint, rate) {
          Ok(s) => {
            tracing::info!(target: "Audio", device = %s.device_name(), branch = "loopback_reopen",
              "[Audio][liveCapture][BLOCK_LOOPBACK_SWITCH] loopback (re)opened");
            loop_id = Some(s.device_id().to_string());
            lb = Some(s);
          }
          Err(e) => tracing::debug!(target: "Audio", error = %e, branch = "loopback_reopen_fail",
            "[Audio][liveCapture][BLOCK_LOOPBACK_REOPEN_FAIL] loopback reopen failed, will retry"),
        }
      }
      // END_BLOCK_LOOPBACK_MAINTAIN
    }
    pairer.push_mic(&mic_buf);
    pairer.push_system(&sys_buf);
    mic_buf.clear();
    sys_buf.clear();
    emit(&mut pairer, false, &ingest);
  }
  // END_BLOCK_CAPTURE_LOOP
  if mic_ok {
    let _ = mic.read_available(&mut mic_buf);
  }
  if let Some(stream) = lb.as_mut() {
    let _ = stream.read_available(&mut sys_buf);
  }
  pairer.push_mic(&mic_buf);
  pairer.push_system(&sys_buf);
  emit(&mut pairer, true, &ingest);
  let st = pairer.stats();
  tracing::info!(
    target: "Audio",
    frames = st.frames,
    sys_padded = st.sys_padded_samples,
    sys_dropped = st.sys_dropped_samples,
    branch = "capture_thread_exit",
    "[Audio][liveCapture][BLOCK_CAPTURE_THREAD_EXIT] capture thread finished"
  );
}

#[cfg(not(windows))]
fn run_capture_thread(
  _cfg: &AudioConfig,
  _ingest: IngestFn,
  _stop: Arc<AtomicBool>,
  ready: mpsc::SyncSender<Result<CaptureInfo, AudioError>>,
) {
  let _ = ready.send(Err(AudioError::Unsupported));
}

mod mock {
  //! Mock: MR_AUDIO_MOCK=1. Источники: MR_AUDIO_MOCK_MIC_WAV / MR_AUDIO_MOCK_SYS_WAV (16 kHz mono s16)
  //! или синтетика (mic — тон 440 Гц, system — тишина). Отдаёт кадры в реальном времени.
  use super::*;

  fn load(var: &str, rate: u32) -> Option<Vec<f32>> {
    let path = std::env::var(var).ok()?;
    match crate::read_wav_mono_f32(std::path::Path::new(&path), rate) {
      Ok(v) => Some(v),
      Err(e) => {
        tracing::warn!(target: "Audio", var, path, error = %e, branch = "mock_wav_fail",
          "[Audio][mock][BLOCK_MOCK_WAV_FAIL] mock wav not loaded");
        None
      }
    }
  }

  pub fn run(
    cfg: &AudioConfig,
    ingest: IngestFn,
    stop: Arc<AtomicBool>,
    ready: mpsc::SyncSender<Result<CaptureInfo, AudioError>>,
  ) {
    let rate = cfg.sample_rate;
    let mic_src = load("MR_AUDIO_MOCK_MIC_WAV", rate);
    let sys_src = load("MR_AUDIO_MOCK_SYS_WAV", rate);
    let _ = ready.send(Ok(CaptureInfo {
      mic_device: "mock-mic".into(),
      loopback_device: Some("mock-loopback".into()),
      loopback_error: None,
      mock: true,
    }));
    let mut pairer = FramePairer::new(frame_samples(cfg));
    let t0 = Instant::now();
    let mut produced = 0usize;
    while !stop.load(Ordering::Relaxed) {
      std::thread::sleep(POLL);
      let due = (t0.elapsed().as_secs_f64() * rate as f64) as usize;
      let n = due.saturating_sub(produced);
      let mic: Vec<f32> = (produced..produced + n)
        .map(|i| match &mic_src {
          Some(v) => v.get(i).copied().unwrap_or(0.0),
          None => 0.1 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / rate as f32).sin(),
        })
        .collect();
      let sys: Vec<f32> = (produced..produced + n)
        .map(|i| sys_src.as_ref().and_then(|v| v.get(i).copied()).unwrap_or(0.0))
        .collect();
      produced += n;
      pairer.push_mic(&mic);
      pairer.push_system(&sys);
      emit(&mut pairer, false, &ingest);
    }
    emit(&mut pairer, true, &ingest);
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::Mutex;

  #[test]
  fn live_mock_delivers_paired_frames_and_stops_fast() {
    std::env::set_var("MR_AUDIO_MOCK", "1");
    let cfg = mr_config::AppConfig::default().audio;
    let got: Arc<Mutex<Vec<(usize, usize)>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&got);
    let ingest: IngestFn = Arc::new(move |m: &[i16], s: &[i16]| {
      sink.lock().unwrap().push((m.len(), s.len()));
    });
    let cap = LiveCapture::start(&cfg, ingest).expect("mock start");
    assert!(capture_session_active());
    assert!(cap.info().mock);
    std::thread::sleep(Duration::from_millis(600));
    let t = Instant::now();
    cap.stop();
    assert!(t.elapsed() < Duration::from_millis(500));
    assert!(!capture_session_active());
    let frames = got.lock().unwrap().clone();
    assert!(frames.len() >= 3, "frames: {}", frames.len());
    let frame = frame_samples(&cfg);
    assert!(frames.iter().all(|(m, s)| *m == frame && *s == frame));
  }
}
