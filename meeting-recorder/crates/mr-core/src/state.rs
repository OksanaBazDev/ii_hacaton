//! START_MODULE_CONTRACT
//!   PURPOSE: Состояния встречи и их строковые имена для API.
//!   SCOPE: MeetingState, as_api_str, преобразование в MeetingStatus.
//!   DEPENDS: M-STORAGE
//!   LINKS: M-CORE, tech_task приложение A
//! END_MODULE_CONTRACT

use mr_storage::MeetingStatus;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeetingState {
  Idle,
  Recording,
  Paused,
  Finalizing,
  Transcribing,
  Summarizing,
  Ready,
  Error,
}

impl From<MeetingStatus> for MeetingState {
  fn from(s: MeetingStatus) -> Self {
    match s {
      MeetingStatus::Recording => Self::Recording,
      MeetingStatus::Paused => Self::Paused,
      MeetingStatus::Finalizing => Self::Finalizing,
      MeetingStatus::Transcribing => Self::Transcribing,
      MeetingStatus::Summarizing => Self::Summarizing,
      MeetingStatus::Ready => Self::Ready,
      MeetingStatus::Error => Self::Error,
    }
  }
}

impl MeetingState {
  /// Стабильная строка для /health и tray (не Debug).
  pub fn as_api_str(self) -> &'static str {
    match self {
      Self::Idle => "idle",
      Self::Recording => "recording",
      Self::Paused => "paused",
      Self::Finalizing => "finalizing",
      Self::Transcribing => "transcribing",
      Self::Summarizing => "summarizing",
      Self::Ready => "ready",
      Self::Error => "error",
    }
  }

  pub fn can_start(self) -> bool {
    matches!(self, Self::Idle | Self::Ready | Self::Error)
  }

  pub fn to_storage_status(self) -> Option<MeetingStatus> {
    match self {
      Self::Recording => Some(MeetingStatus::Recording),
      Self::Paused => Some(MeetingStatus::Paused),
      Self::Finalizing => Some(MeetingStatus::Finalizing),
      Self::Transcribing => Some(MeetingStatus::Transcribing),
      Self::Summarizing => Some(MeetingStatus::Summarizing),
      Self::Ready => Some(MeetingStatus::Ready),
      Self::Error => Some(MeetingStatus::Error),
      Self::Idle => None,
    }
  }
}
