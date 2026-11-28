//! START_MODULE_CONTRACT
//!   PURPOSE: Доступность пунктов tray по состоянию встречи.
//!   SCOPE: menu_flags_from_state, parse_meeting_state_from_health.
//!   DEPENDS: M-CORE
//!   LINKS: M-UI
//! END_MODULE_CONTRACT

use mr_core::MeetingState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayMenuFlags {
  pub start: bool,
  pub pause: bool,
  pub resume: bool,
  pub stop: bool,
  pub resummary: bool,
  pub retranscribe: bool,
  pub devices: bool,
}

pub fn menu_flags_from_state(state: MeetingState, has_last_meeting: bool) -> TrayMenuFlags {
  match state {
    MeetingState::Idle => TrayMenuFlags {
      start: true,
      pause: false,
      resume: false,
      stop: false,
      resummary: has_last_meeting,
      retranscribe: has_last_meeting,
      devices: true,
    },
    MeetingState::Recording => TrayMenuFlags {
      start: false,
      pause: true,
      resume: false,
      stop: true,
      resummary: false,
      retranscribe: false,
      devices: false,
    },
    MeetingState::Paused => TrayMenuFlags {
      start: false,
      pause: false,
      resume: true,
      stop: true,
      resummary: false,
      retranscribe: false,
      devices: false,
    },
    MeetingState::Finalizing => TrayMenuFlags {
      start: false,
      pause: false,
      resume: false,
      stop: false,
      resummary: false,
      retranscribe: false,
      devices: false,
    },
    MeetingState::Transcribing | MeetingState::Summarizing => TrayMenuFlags {
      start: false,
      pause: false,
      resume: false,
      stop: false,
      resummary: false,
      retranscribe: false,
      devices: true,
    },
    MeetingState::Ready => TrayMenuFlags {
      start: true,
      pause: false,
      resume: false,
      stop: false,
      resummary: true,
      retranscribe: true,
      devices: true,
    },
    MeetingState::Error => TrayMenuFlags {
      start: true,
      pause: false,
      resume: false,
      stop: false,
      resummary: false,
      retranscribe: has_last_meeting,
      devices: true,
    },
  }
}

pub fn parse_meeting_state_from_health(s: &str) -> MeetingState {
  match s.trim().to_ascii_lowercase().as_str() {
    "recording" => MeetingState::Recording,
    "paused" => MeetingState::Paused,
    "finalizing" => MeetingState::Finalizing,
    "transcribing" => MeetingState::Transcribing,
    "summarizing" => MeetingState::Summarizing,
    "ready" => MeetingState::Ready,
    "error" => MeetingState::Error,
    _ => MeetingState::Idle,
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn recording_disables_start() {
    let f = menu_flags_from_state(MeetingState::Recording, false);
    assert!(!f.start);
    assert!(f.pause);
    assert!(f.stop);
  }

  #[test]
  fn idle_enables_start_only() {
    let f = menu_flags_from_state(MeetingState::Idle, false);
    assert!(f.start);
    assert!(!f.stop);
  }
}
