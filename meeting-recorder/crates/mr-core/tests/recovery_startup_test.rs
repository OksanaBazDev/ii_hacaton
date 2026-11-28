use mr_config::AppConfig;
use mr_core::log_recovery_offers_on_startup;
use mr_storage::{MeetingStatus, MeetingStorage};
use tempfile::TempDir;

#[test]
fn startup_recovery_logs_incomplete() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let meeting = storage.create_meeting(None, "manual", &cfg).unwrap();
  storage
    .update_status(meeting.id, MeetingStatus::Transcribing)
    .unwrap();
  log_recovery_offers_on_startup(tmp.path());
}
