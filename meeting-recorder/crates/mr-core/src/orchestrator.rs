//! START_MODULE_CONTRACT
//!   PURPOSE: Жизненный цикл записи встречи: start → pause/resume → stop (быстро, без STT под замком).
//!   SCOPE: CoreOrchestrator (одна активная сессия), CoreError, llm_overrides_json.
//!   DEPENDS: M-CONFIG, M-STORAGE, M-RECORDER, M-AUDIO
//!   LINKS: M-CORE, V-M-CORE, RW-302, docs/core-rework-plan.xml#D-9
//! END_MODULE_CONTRACT
//!
//! START_CHANGE_SUMMARY
//!   Phase-RW: STT/merge/summary вынесены в PostProcessQueue (post_process.rs). stop_recording
//!   только останавливает захват и дописывает хвосты чанков; дальше — очередь. Если захват не
//!   стартовал (например, антивирус блокирует микрофон), запись не начинается: встреча → error.
//! END_CHANGE_SUMMARY

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mr_config::{load_config, resolve_home, AppConfig};
use mr_recorder::DualTrackRecorder;
use mr_storage::{MeetingRecord, MeetingStatus, MeetingStorage};
use uuid::Uuid;

use crate::capture::SessionCapture;
use crate::ingest_bridge::IngestBridge;
use crate::state::MeetingState;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
  #[error("already recording")]
  AlreadyRecording { active_meeting_id: Uuid },
  #[error("not recording")]
  NotRecording,
  /// Сообщение уже на русском для пользователя.
  #[error("{0}")]
  Capture(String),
  #[error("{0}")]
  Pipeline(String),
  #[error("storage: {0}")]
  Storage(#[from] mr_storage::StorageError),
  #[error("recorder: {0}")]
  Recorder(#[from] mr_recorder::RecorderError),
  #[error("config: {0}")]
  Config(#[from] mr_config::ConfigError),
  #[error("worker: {0}")]
  Worker(#[from] anyhow::Error),
}

pub struct ActiveSession {
  pub meeting: MeetingRecord,
  pub folder_path: PathBuf,
  pub recorder: DualTrackRecorder,
}

pub struct StopRecordingOutcome {
  pub meeting_id: Uuid,
  pub folder_path: PathBuf,
}

pub struct CoreOrchestrator {
  home: PathBuf,
  config: AppConfig,
  state: MeetingState,
  active: Arc<Mutex<Option<ActiveSession>>>,
  capture: SessionCapture,
  ingest_bridge: IngestBridge,
  loopback_warning: Option<String>,
}

impl CoreOrchestrator {
  pub fn new(home: Option<&Path>) -> Result<Self, CoreError> {
    let home = resolve_home(home);
    let config = load_config(&home)?;
    Ok(Self {
      home,
      config,
      state: MeetingState::Idle,
      active: Arc::new(Mutex::new(None)),
      capture: SessionCapture::new(),
      ingest_bridge: IngestBridge::new(),
      loopback_warning: None,
    })
  }

  pub fn home(&self) -> &Path {
    &self.home
  }

  pub fn state(&self) -> MeetingState {
    self.state
  }

  pub fn active_meeting_id(&self) -> Option<Uuid> {
    self
      .active
      .lock()
      .ok()
      .and_then(|g| g.as_ref().map(|s| s.meeting.id))
  }

  pub fn health_snapshot(&self) -> (MeetingState, Option<Uuid>) {
    (self.state, self.active_meeting_id())
  }

  pub fn config(&self) -> &AppConfig {
    &self.config
  }

  /// Предупреждение последнего старта: системный звук не пишется (mic-only).
  pub fn loopback_warning(&self) -> Option<&str> {
    self.loopback_warning.as_deref()
  }

  fn storage(&self) -> MeetingStorage {
    MeetingStorage::new(&self.config, &self.home)
  }

  // START_METHOD_start_recording
  pub fn start_recording(&mut self, title: Option<&str>, trigger: &str) -> Result<Uuid, CoreError> {
    if let Some(id) = self.active_meeting_id() {
      tracing::warn!(
        target: "Core",
        meeting_id = %id,
        branch = "reject_conflict",
        "[Core][startRecording][BLOCK_REJECT_CONFLICT] already recording"
      );
      return Err(CoreError::AlreadyRecording { active_meeting_id: id });
    }
    // Настройки, сохранённые после запуска приложения, применяются к новой записи.
    if let Ok(cfg) = load_config(&self.home) {
      self.config = cfg;
    }
    let storage = self.storage();
    let meeting = storage.create_meeting(title, trigger, &self.config)?;
    let (folder_path, _) = storage.get_meeting(meeting.id)?;
    let mut recorder = DualTrackRecorder::new(&folder_path.join("chunks"), &self.config.audio);
    recorder.start();
    *self.active.lock().unwrap() = Some(ActiveSession {
      meeting: meeting.clone(),
      folder_path: folder_path.clone(),
      recorder,
    });
    self.ingest_bridge.start(Arc::clone(&self.active));
    let tx = self
      .ingest_bridge
      .sender()
      .ok_or_else(|| CoreError::Capture("не удалось запустить поток записи".into()))?;
    // START_BLOCK_CAPTURE_START
    match self.capture.start(tx, &self.config.audio) {
      Ok(info) => {
        self.loopback_warning = info.loopback_error.clone();
        if let Some(dev) = &info.loopback_device {
          let mut rec = meeting.clone();
          rec.source_hint.get_or_insert_with(|| format!("loopback:{dev}"));
          let _ = storage.save_meeting(&folder_path, &rec);
        }
      }
      Err(e) => {
        let msg = e.user_message_ru();
        tracing::error!(
          target: "Core",
          meeting_id = %meeting.id,
          error = %e,
          branch = "capture_start_fail",
          "[Core][startRecording][BLOCK_CAPTURE_FAIL] audio capture not started, recording aborted"
        );
        self.ingest_bridge.stop();
        *self.active.lock().unwrap() = None;
        if let Ok((folder, mut rec)) = storage.get_meeting(meeting.id) {
          rec.errors.push(msg.clone());
          let _ = storage.save_meeting(&folder, &rec);
        }
        let _ = storage.update_status(meeting.id, MeetingStatus::Error);
        self.state = MeetingState::Idle;
        return Err(CoreError::Capture(msg));
      }
    }
    // END_BLOCK_CAPTURE_START
    self.state = MeetingState::Recording;
    tracing::info!(
      target: "Core",
      meeting_id = %meeting.id,
      trigger,
      branch = "recording",
      "[Core][transition][BLOCK_STATE_TRANSITION] -> recording"
    );
    self.apply_consent_on_start(meeting.id, &folder_path)?;
    Ok(meeting.id)
  }
  // END_METHOD_start_recording

  fn apply_consent_on_start(&mut self, meeting_id: Uuid, folder_path: &Path) -> Result<(), CoreError> {
    if !self.config.consent.enabled {
      return Ok(());
    }
    let text = self.config.consent.copy_to_clipboard_text.clone();
    if std::env::var("MR_CONSENT_DRY_RUN").ok().as_deref() == Some("1") {
      tracing::info!(target: "Core", meeting_id = %meeting_id, branch = "consent_dry",
        "[Core][applyConsent][BLOCK_CONSENT_DRY] clipboard dry-run");
    } else {
      match arboard::Clipboard::new().and_then(|mut c| c.set_text(text)) {
        Ok(()) => tracing::info!(target: "Core", meeting_id = %meeting_id, branch = "clipboard_ok",
          "[Core][applyConsent][BLOCK_CONSENT_CLIPBOARD] text copied"),
        Err(e) => tracing::warn!(target: "Core", meeting_id = %meeting_id, error = %e, branch = "clipboard_fail",
          "[Core][applyConsent][BLOCK_CONSENT_CLIPBOARD_FAIL] clipboard failed"),
      }
    }
    let storage = self.storage();
    let (_, mut record) = storage.get_meeting(meeting_id)?;
    record.consent.mode = "clipboard".into();
    storage.save_meeting(folder_path, &record)?;
    Ok(())
  }

  /// Прямая подача PCM (тесты без захвата).
  pub fn ingest_pcm(&mut self, mic: &[i16], system: &[i16]) -> Result<(), CoreError> {
    let mut guard = self.active.lock().unwrap();
    let session = guard.as_mut().ok_or(CoreError::NotRecording)?;
    session.recorder.mic.append_pcm(mic)?;
    session.recorder.system.append_pcm(system)?;
    Ok(())
  }

  pub fn pause_recording(&mut self) -> Result<(), CoreError> {
    let id = {
      let mut guard = self.active.lock().unwrap();
      let session = guard.as_mut().ok_or(CoreError::NotRecording)?;
      session.recorder.pause();
      session.meeting.id
    };
    self.storage().update_status(id, MeetingStatus::Paused)?;
    self.state = MeetingState::Paused;
    Ok(())
  }

  pub fn resume_recording(&mut self) -> Result<(), CoreError> {
    let id = {
      let mut guard = self.active.lock().unwrap();
      let session = guard.as_mut().ok_or(CoreError::NotRecording)?;
      session.recorder.resume();
      session.meeting.id
    };
    self.storage().update_status(id, MeetingStatus::Recording)?;
    self.state = MeetingState::Recording;
    Ok(())
  }

  // START_METHOD_stop_recording
  /// Останавливает захват, дописывает хвосты чанков, ставит status=finalizing.
  /// Склейку и транскрибацию вызывающий ставит в PostProcessQueue.
  pub fn stop_recording(&mut self) -> Result<StopRecordingOutcome, CoreError> {
    if self.active_meeting_id().is_none() {
      return Err(CoreError::NotRecording);
    }
    self.capture.stop();
    self.ingest_bridge.stop();
    let mut session = self
      .active
      .lock()
      .unwrap()
      .take()
      .ok_or(CoreError::NotRecording)?;
    let id = session.meeting.id;
    // Сессия уже снята: что бы ни случилось дальше, записи больше нет, а встреча должна уйти
    // в очередь (чанки на диске; очередь склеит их или переведёт встречу в error с причиной).
    self.state = MeetingState::Idle;
    session.recorder.resume();
    let chunks = session.recorder.mic.last_chunk_index();
    // START_BLOCK_STOP_PERSIST
    let persist = (|| -> Result<(), CoreError> {
      session.recorder.flush_pending()?;
      let storage = self.storage();
      let (folder, mut record) = storage.get_meeting(id)?;
      record.ended_at = Some(chrono::Local::now().to_rfc3339());
      record.audio.last_chunk_index = session.recorder.mic.last_chunk_index();
      storage.save_meeting(&folder, &record)?;
      storage.update_status(id, MeetingStatus::Finalizing)?;
      Ok(())
    })();
    match persist {
      Ok(()) => tracing::info!(
        target: "Core",
        meeting_id = %id,
        chunks,
        branch = "capture_stopped",
        "[Core][stopRecording][BLOCK_CAPTURE_STOPPED] recording stopped, post-processing next"
      ),
      Err(e) => tracing::error!(
        target: "Core",
        meeting_id = %id,
        error = %e,
        branch = "stop_persist_fail",
        "[Core][stopRecording][BLOCK_STOP_PERSIST_FAIL] stop metadata not saved, queueing anyway"
      ),
    }
    // END_BLOCK_STOP_PERSIST
    Ok(StopRecordingOutcome {
      meeting_id: id,
      folder_path: session.folder_path,
    })
  }
  // END_METHOD_stop_recording
}

pub fn llm_overrides_json(config: &AppConfig) -> serde_json::Value {
  serde_json::json!({
    "base_url": config.llm.base_url,
    "api_key": config.llm.api_key,
    "model": config.llm.model,
    "proxy_url": config.llm.proxy_url,
    "tls": {
      "ca_cert_path": config.llm.tls.ca_cert_path,
      "use_system_certs": config.llm.tls.use_system_certs,
      "insecure_skip_verify": config.llm.tls.insecure_skip_verify,
    },
    "streaming": config.llm.streaming,
    "max_tokens": config.llm.max_tokens,
    "temperature": config.llm.temperature,
    "timeout_sec": config.llm.timeout_sec,
  })
}
