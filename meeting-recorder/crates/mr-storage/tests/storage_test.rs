use mr_config::AppConfig;
use mr_storage::{MeetingStatus, MeetingStorage};
use tempfile::TempDir;
use uuid::Uuid;

fn storage(tmp: &TempDir) -> MeetingStorage {
  let home = tmp.path();
  let mut cfg = AppConfig::default();
  cfg.storage.meetings_dir = "./meetings".into();
  MeetingStorage::new(&cfg, home)
}

#[test]
fn meeting_json_roundtrip() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let cfg = AppConfig::default();
  let m = store.create_meeting(Some("Test"), "manual", &cfg).unwrap();
  let (path, loaded) = store.get_meeting(m.id).unwrap();
  assert!(path.join("meeting.json").exists());
  assert_eq!(loaded.title, "Test");
}

#[test]
fn create_meeting_layout() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let cfg = AppConfig::default();
  let m = store.create_meeting(None, "manual", &cfg).unwrap();
  let (path, _) = store.get_meeting(m.id).unwrap();
  assert!(path.join("chunks/mic").is_dir());
  assert!(path.join("audio").is_dir());
}

#[test]
fn update_status() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let cfg = AppConfig::default();
  let m = store.create_meeting(None, "manual", &cfg).unwrap();
  let updated = store
    .update_status(m.id, MeetingStatus::Transcribing)
    .unwrap();
  assert_eq!(updated.status, MeetingStatus::Transcribing);
}

#[test]
fn index_append_and_list() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let cfg = AppConfig::default();
  let m = store.create_meeting(None, "manual", &cfg).unwrap();
  let index = store.list_index().unwrap();
  assert_eq!(index.meetings.len(), 1);
  assert_eq!(index.meetings[0].id, m.id);
}

#[test]
fn rebuild_index() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let cfg = AppConfig::default();
  store.create_meeting(None, "manual", &cfg).unwrap();
  let index = store.rebuild_index().unwrap();
  assert_eq!(index.meetings.len(), 1);
}

#[test]
fn not_found() {
  let tmp = TempDir::new().unwrap();
  let store = storage(&tmp);
  let err = store.get_meeting(Uuid::new_v4());
  assert!(err.is_err());
}
