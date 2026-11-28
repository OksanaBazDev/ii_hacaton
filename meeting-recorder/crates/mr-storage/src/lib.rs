//! START_MODULE_CONTRACT
//!   PURPOSE: CRUD meeting folders, meeting.json, _index.json.
//!   SCOPE: create, update status, index rebuild.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-STORAGE, V-M-STORAGE
//! END_MODULE_CONTRACT

mod types;

pub use types::*;

use std::path::{Path, PathBuf};

use chrono::Local;
use mr_config::AppConfig;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum StorageError {
  #[error("meeting not found: {0}")]
  NotFound(Uuid),
  #[error("io: {0}")]
  Io(#[from] std::io::Error),
  #[error("json: {0}")]
  Json(#[from] serde_json::Error),
}

pub struct MeetingStorage {
  meetings_dir: PathBuf,
}

impl MeetingStorage {
  pub fn new(config: &AppConfig, home: &Path) -> Self {
    let meetings_dir = resolve_path(home, &config.storage.meetings_dir);
    Self { meetings_dir }
  }

  /// START_METHOD_create_meeting
  pub fn create_meeting(
    &self,
    title: Option<&str>,
    trigger: &str,
    config: &AppConfig,
  ) -> Result<MeetingRecord, StorageError> {
    std::fs::create_dir_all(&self.meetings_dir)?;
    let id = Uuid::new_v4();
    let short_id = &id.to_string()[..6];
    let now = Local::now();
    let folder = format!(
      "{}_{}",
      now.format("%Y-%m-%d_%H-%M-%S"),
      short_id
    );
    let folder_path = self.meetings_dir.join(&folder);
    std::fs::create_dir_all(folder_path.join("audio"))?;
    std::fs::create_dir_all(folder_path.join("chunks/mic"))?;
    std::fs::create_dir_all(folder_path.join("chunks/system"))?;
    std::fs::create_dir_all(folder_path.join("transcript"))?;

    let title = title
      .map(|s| s.to_string())
      .unwrap_or_else(|| format!("Новая встреча {}", now.format("%Y-%m-%d")));

    let iso = now.to_rfc3339();
    let record = MeetingRecord {
      schema_version: 1,
      id,
      folder: folder.clone(),
      title: title.clone(),
      status: MeetingStatus::Recording,
      created_at: iso.clone(),
      started_at: iso,
      ended_at: None,
      paused_total_sec: 0,
      source_hint: None,
      detection: DetectionInfo {
        trigger: trigger.into(),
        process_name: None,
        process_pid: None,
      },
      consent: ConsentInfo {
        mode: "disabled".into(),
      },
      audio: AudioInfo {
        sample_rate: config.audio.sample_rate,
        format: config.audio.sample_format.clone(),
        tracks: vec!["mic".into(), "system".into()],
        chunk_duration_sec: config.audio.chunk_duration_sec,
        last_chunk_index: 0,
      },
      stt: SttInfo {
        model_variant: config.stt.model_variant.clone(),
        language: config.stt.language_primary.clone(),
        progress_percent: 0,
        error: None,
      },
      llm: LlmInfo {
        enabled: config.llm.enabled,
        model: config.llm.model.clone(),
        template: config.summary.default_template.clone(),
        last_summary_at: None,
      },
      paths: MeetingPaths {
        md: "meeting.md".into(),
        mic: "audio/mic.wav".into(),
        system: "audio/system.wav".into(),
      },
      errors: vec![],
    };

    self.write_meeting(&folder_path, &record)?;
    self.append_index(&record)?;
    tracing::info!(
      target: "Storage",
      meeting_id = %id,
      folder = %folder,
      "[Storage][createMeeting][BLOCK_CREATE_MEETING] meeting created"
    );
    Ok(record)
  }
  /// END_METHOD_create_meeting

  /// Обновить ended_at на «сейчас» (для live-встреч ktalk: вызывается на каждом чекпоинте/финале,
  /// чтобы длительность отражала последнюю активность, а не первый чекпоинт).
  pub fn touch_ended_at(&self, id: Uuid) -> Result<(), StorageError> {
    let (folder_path, mut record) = self.load_meeting_by_id(id)?;
    record.ended_at = Some(Local::now().to_rfc3339());
    self.write_meeting(&folder_path, &record)?;
    self.update_index_entry(&record)?;
    Ok(())
  }

  pub fn update_status(
    &self,
    id: Uuid,
    status: MeetingStatus,
  ) -> Result<MeetingRecord, StorageError> {
    let (folder_path, mut record) = self.load_meeting_by_id(id)?;
    record.status = status;
    if matches!(status, MeetingStatus::Ready | MeetingStatus::Error) {
      if record.ended_at.is_none() {
        record.ended_at = Some(Local::now().to_rfc3339());
      }
    }
    self.write_meeting(&folder_path, &record)?;
    self.update_index_entry(&record)?;
    tracing::info!(
      target: "Storage",
      meeting_id = %id,
      ?status,
      "[Storage][updateStatus][BLOCK_UPDATE_STATUS] status updated"
    );
    Ok(record)
  }

  pub fn get_meeting(&self, id: Uuid) -> Result<(PathBuf, MeetingRecord), StorageError> {
    self.load_meeting_by_id(id)
  }

  pub fn save_meeting(
    &self,
    folder_path: &Path,
    record: &MeetingRecord,
  ) -> Result<(), StorageError> {
    self.write_meeting(folder_path, record)?;
    self.update_index_entry(record)?;
    Ok(())
  }

  pub fn list_index(&self) -> Result<MeetingIndex, StorageError> {
    let path = self.meetings_dir.join("_index.json");
    if !path.exists() {
      return Ok(MeetingIndex::default());
    }
    let raw = std::fs::read_to_string(path)?;
    Ok(serde_json::from_str(&raw)?)
  }

  pub fn rebuild_index(&self) -> Result<MeetingIndex, StorageError> {
    let mut index = MeetingIndex::default();
    if !self.meetings_dir.exists() {
      return Ok(index);
    }
    for entry in std::fs::read_dir(&self.meetings_dir)? {
      let entry = entry?;
      if !entry.file_type()?.is_dir() {
        continue;
      }
      let meeting_json = entry.path().join("meeting.json");
      if !meeting_json.exists() {
        continue;
      }
      let raw = std::fs::read_to_string(&meeting_json)?;
      let record: MeetingRecord = serde_json::from_str(&raw)?;
      index.meetings.push(MeetingIndexEntry {
        id: record.id,
        folder: record.folder,
        title: record.title,
        status: record.status,
        started_at: record.started_at,
        ended_at: record.ended_at,
      });
    }
    let path = self.meetings_dir.join("_index.json");
    write_atomic(&path, serde_json::to_string_pretty(&index)?.as_bytes())?;
    tracing::info!(
      target: "Storage",
      count = index.meetings.len(),
      "[Storage][rebuildIndex][BLOCK_REBUILD_INDEX] index rebuilt"
    );
    Ok(index)
  }

  fn write_meeting(&self, folder: &Path, record: &MeetingRecord) -> Result<(), StorageError> {
    write_atomic(&folder.join("meeting.json"), serde_json::to_string_pretty(record)?.as_bytes())?;
    Ok(())
  }

  fn load_meeting_by_id(&self, id: Uuid) -> Result<(PathBuf, MeetingRecord), StorageError> {
    let index = self.list_index()?;
    let entry = index
      .meetings
      .iter()
      .find(|m| m.id == id)
      .ok_or(StorageError::NotFound(id))?;
    let folder_path = self.meetings_dir.join(&entry.folder);
    let raw = std::fs::read_to_string(folder_path.join("meeting.json"))?;
    Ok((folder_path, serde_json::from_str(&raw)?))
  }

  fn append_index(&self, record: &MeetingRecord) -> Result<(), StorageError> {
    let _guard = INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut index = self.list_index()?;
    index.meetings.push(MeetingIndexEntry {
      id: record.id,
      folder: record.folder.clone(),
      title: record.title.clone(),
      status: record.status,
      started_at: record.started_at.clone(),
      ended_at: record.ended_at.clone(),
    });
    let path = self.meetings_dir.join("_index.json");
    write_atomic(&path, serde_json::to_string_pretty(&index)?.as_bytes())?;
    Ok(())
  }

  fn update_index_entry(&self, record: &MeetingRecord) -> Result<(), StorageError> {
    let _guard = INDEX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut index = self.list_index()?;
    if let Some(e) = index.meetings.iter_mut().find(|m| m.id == record.id) {
      e.status = record.status;
      e.ended_at = record.ended_at.clone();
      e.title = record.title.clone();
    }
    let path = self.meetings_dir.join("_index.json");
    write_atomic(&path, serde_json::to_string_pretty(&index)?.as_bytes())?;
    Ok(())
  }
}

/// Индекс обновляется из потока записи и из очереди обработки — read-modify-write только под замком.
static INDEX_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// tmp + rename: читатель никогда не увидит наполовину записанный JSON.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
  let tmp = path.with_extension("json.tmp");
  std::fs::write(&tmp, bytes)?;
  std::fs::rename(&tmp, path)
}

fn resolve_path(home: &Path, relative: &str) -> PathBuf {
  let p = PathBuf::from(relative);
  if p.is_absolute() {
    p
  } else {
    home.join(p)
  }
}
