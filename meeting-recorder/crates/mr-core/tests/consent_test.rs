use mr_config::AppConfig;
use mr_core::CoreOrchestrator;
use mr_storage::MeetingStorage;
use tempfile::TempDir;

#[test]
fn consent_enabled_sets_clipboard_mode() {
  std::env::set_var("MR_CONSENT_DRY_RUN", "1");
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  std::env::set_var("MR_AUDIO_MOCK", "1");
  cfg.consent.enabled = true;
  cfg.consent.copy_to_clipboard_text = "Тест согласия".into();
  mr_config::save_config(tmp.path(), &cfg).unwrap();

  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(Some("Согласие"), "manual").unwrap();
  let cfg = mr_config::load_config(tmp.path()).unwrap();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let (_, meeting) = storage.get_meeting(id).unwrap();
  assert_eq!(meeting.consent.mode, "clipboard");
  std::env::remove_var("MR_CONSENT_DRY_RUN");
}

#[test]
fn consent_disabled_keeps_default_mode() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  std::env::set_var("MR_AUDIO_MOCK", "1");
  cfg.consent.enabled = false;
  mr_config::save_config(tmp.path(), &cfg).unwrap();

  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(None, "manual").unwrap();
  let cfg = mr_config::load_config(tmp.path()).unwrap();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let (_, meeting) = storage.get_meeting(id).unwrap();
  assert_eq!(meeting.consent.mode, "disabled");
}
