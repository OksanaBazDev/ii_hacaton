//! START_MODULE_CONTRACT
//!   PURPOSE: Схема meeting.json и _index.json.
//!   SCOPE: MeetingRecord, MeetingStatus, MeetingIndex.
//!   DEPENDS: нет
//!   LINKS: M-STORAGE, tech_task §5.2
//! END_MODULE_CONTRACT

use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingStatus {
  Recording,
  Paused,
  Finalizing,
  Transcribing,
  Summarizing,
  Ready,
  Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectionInfo {
  pub trigger: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub process_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub process_pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsentInfo {
  pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioInfo {
  pub sample_rate: u32,
  pub format: String,
  pub tracks: Vec<String>,
  pub chunk_duration_sec: u32,
  pub last_chunk_index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SttInfo {
  pub model_variant: String,
  pub language: String,
  pub progress_percent: u8,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmInfo {
  pub enabled: bool,
  pub model: String,
  pub template: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub last_summary_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingPaths {
  pub md: String,
  pub mic: String,
  pub system: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingRecord {
  pub schema_version: u32,
  pub id: Uuid,
  pub folder: String,
  pub title: String,
  pub status: MeetingStatus,
  pub created_at: String,
  pub started_at: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub ended_at: Option<String>,
  pub paused_total_sec: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub source_hint: Option<String>,
  pub detection: DetectionInfo,
  pub consent: ConsentInfo,
  pub audio: AudioInfo,
  pub stt: SttInfo,
  pub llm: LlmInfo,
  pub paths: MeetingPaths,
  #[serde(default)]
  pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingIndexEntry {
  pub id: Uuid,
  pub folder: String,
  pub title: String,
  pub status: MeetingStatus,
  pub started_at: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub ended_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct MeetingIndex {
  pub meetings: Vec<MeetingIndexEntry>,
}
