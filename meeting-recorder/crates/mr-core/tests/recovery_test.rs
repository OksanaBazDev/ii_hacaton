use mr_config::AppConfig;
use mr_core::{mark_abandoned, scan_incomplete};
use mr_storage::{MeetingStatus, MeetingStorage};
use tempfile::TempDir;

#[test]
fn recovery_finds_transcribing_meeting() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let meeting = storage.create_meeting(Some("R"), "manual", &cfg).unwrap();
  storage
    .update_status(meeting.id, MeetingStatus::Transcribing)
    .unwrap();
  let incomplete = scan_incomplete(&storage).unwrap();
  assert_eq!(incomplete.len(), 1);
  assert_eq!(incomplete[0].id, meeting.id);
}

#[test]
fn recovery_mark_abandoned() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let meeting = storage.create_meeting(None, "manual", &cfg).unwrap();
  storage
    .update_status(meeting.id, MeetingStatus::Recording)
    .unwrap();
  let updated = mark_abandoned(&storage, meeting.id).unwrap();
  assert!(matches!(updated.status, MeetingStatus::Error));
}
