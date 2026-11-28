use mr_config::{load_config, resolve_home, save_config, AppConfig};
use std::path::PathBuf;
use tempfile::TempDir;

#[test]
fn config_types_default_roundtrip() {
  let cfg = AppConfig::default();
  let yaml = serde_yaml::to_string(&cfg).unwrap();
  let parsed: AppConfig = serde_yaml::from_str(&yaml).unwrap();
  assert_eq!(parsed.version, 1);
  assert_eq!(parsed.api.port, 17340);
}

#[test]
fn load_config_uses_defaults_when_missing() {
  let tmp = TempDir::new().unwrap();
  let cfg = load_config(tmp.path()).unwrap();
  assert_eq!(cfg.stt.model_variant, "gigaam-v3-e2e-rnnt");
  assert_eq!(cfg.audio.chunk_duration_sec, 30);
  assert_eq!(cfg.audio.chunk_overlap_sec, 0);
  assert!(!cfg.stt.live_transcribe_enabled);
}

#[test]
fn load_config_migrates_legacy_rt_profile() {
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 5;
  cfg.audio.chunk_overlap_sec = 2;
  cfg.audio.capture_backend = "portaudio-kit".into();
  cfg.stt.live_transcribe_enabled = true;
  cfg.stt.model_variant = "gigaam-v3-long-pytorch".into();
  let tmp = TempDir::new().unwrap();
  std::fs::write(tmp.path().join("config.yaml"), serde_yaml::to_string(&cfg).unwrap()).unwrap();
  let loaded = load_config(tmp.path()).unwrap();
  assert_eq!(loaded.audio.chunk_overlap_sec, 0);
  assert_eq!(loaded.audio.chunk_duration_sec, 5);
  assert_eq!(loaded.audio.capture_backend, "wasapi");
  assert!(!loaded.stt.live_transcribe_enabled);
  assert_eq!(loaded.stt.model_variant, "gigaam-v3-e2e-rnnt");
}

#[test]
fn normalize_model_variant_keeps_known_ids() {
  assert_eq!(mr_config::normalize_model_variant("gigaam-v3-e2e-ctc"), "gigaam-v3-e2e-ctc");
  assert_eq!(mr_config::normalize_model_variant("gigaam-v3-onnx"), "gigaam-v3-e2e-rnnt");
}

#[test]
fn load_config_reads_valid_file() {
  let tmp = TempDir::new().unwrap();
  let example = include_str!("../../../config.yaml.example");
  std::fs::write(tmp.path().join("config.yaml"), example).unwrap();
  let cfg = load_config(tmp.path()).unwrap();
  assert_eq!(cfg.audio.sample_rate, 16000);
}

#[test]
fn home_override_env() {
  let tmp = TempDir::new().unwrap();
  let path = tmp.path().to_string_lossy().to_string();
  std::env::set_var("MEETING_RECORDER_HOME", &path);
  let home = resolve_home(None);
  assert_eq!(home, PathBuf::from(path));
  std::env::remove_var("MEETING_RECORDER_HOME");
}

#[test]
fn save_and_reload() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.detection.auto_start = true;
  save_config(tmp.path(), &cfg).unwrap();
  let loaded = load_config(tmp.path()).unwrap();
  assert!(loaded.detection.auto_start);
}

#[test]
fn resolve_logs_dir_relative() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  let path = mr_config::resolve_logs_dir(tmp.path(), &cfg);
  assert!(path.starts_with(tmp.path()));
  assert!(path.ends_with("logs"));
}

#[test]
fn logging_smoke() {
  let tmp = TempDir::new().unwrap();
  mr_config::init_logging(Some(tmp.path().join("logs").as_path())).unwrap();
}

#[test]
fn apply_config_patch_detection() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  save_config(tmp.path(), &cfg).unwrap();
  let patch = serde_json::json!({ "detection": { "auto_start": true } });
  let updated = mr_config::apply_config_patch(&cfg, &patch).unwrap();
  assert!(updated.detection.auto_start);
}

#[test]
fn overlap_validation_rejects_overlap_ge_duration() {
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 5;
  cfg.audio.chunk_overlap_sec = 5;
  let tmp = TempDir::new().unwrap();
  let err = save_config(tmp.path(), &cfg).unwrap_err();
  assert!(matches!(err, mr_config::ConfigError::Invalid(_)));
}


#[test]
fn load_config_invalid_yaml() {
  let tmp = TempDir::new().unwrap();
  std::fs::write(tmp.path().join("config.yaml"), "not: valid: yaml: [").unwrap();
  let err = load_config(tmp.path()).unwrap_err();
  assert!(matches!(err, mr_config::ConfigError::Invalid(_)));
}

#[test]
fn config_cache_reloads_only_on_change() {
  let tmp = TempDir::new().unwrap();
  let cache = mr_config::ConfigCache::new(tmp.path());
  assert!(!cache.get().detection.auto_start);
  let mut cfg = AppConfig::default();
  cfg.detection.auto_start = true;
  std::thread::sleep(std::time::Duration::from_millis(20));
  save_config(tmp.path(), &cfg).unwrap();
  assert!(cache.get().detection.auto_start);
  cfg.detection.auto_start = false;
  cache.save(&cfg).unwrap();
  assert!(!cache.get().detection.auto_start);
}

#[test]
fn external_worker_defaults_false_for_old_configs() {
  let mut v = serde_yaml::to_value(AppConfig::default()).unwrap();
  v["api"].as_mapping_mut().unwrap().remove("external_worker");
  let cfg: AppConfig = serde_yaml::from_value(v).unwrap();
  assert!(!cfg.api.external_worker);
}
