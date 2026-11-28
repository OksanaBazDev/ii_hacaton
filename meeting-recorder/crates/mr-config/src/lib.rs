//! START_MODULE_CONTRACT
//!   PURPOSE: Загрузка и сохранение config.yaml в portable data directory.
//!   SCOPE: resolve_home, load, save, defaults, logging init.
//!   DEPENDS: нет
//!   LINKS: M-CONFIG, V-M-CONFIG
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   AppConfig - структура конфигурации
//!   resolve_home - MEETING_RECORDER_HOME или portable root
//!   load_config - чтение yaml
//!   save_config - запись yaml
//!   init_logging - tracing JSON
//! END_MODULE_MAP
//!
//! START_CHANGE_SUMMARY
//!   LAST_CHANGE: v0.1.0 - Phase-0/1 scaffold P0-001 P0-002 P1-101..103
//! END_CHANGE_SUMMARY

mod error;
mod logging;
mod types;

pub use error::ConfigError;
pub use logging::init_logging;
pub use types::*;

use std::path::{Path, PathBuf};

const ENV_HOME: &str = "MEETING_RECORDER_HOME";

/// START_METHOD_resolve_home
/// START_CONTRACT: resolve_home
///   PURPOSE: Определяет portable root для data и config.yaml.
///   INPUTS: optional explicit override
///   OUTPUTS: PathBuf absolute home
///   SIDE_EFFECTS: читает env MEETING_RECORDER_HOME
///   LINKS: M-CONFIG
/// END_CONTRACT: resolve_home
pub fn resolve_home(explicit: Option<&Path>) -> PathBuf {
  if let Some(p) = explicit {
    return p.to_path_buf();
  }
  if let Ok(env) = std::env::var(ENV_HOME) {
    tracing::info!(
      target: "Config",
      path = %env,
      branch = "env_override",
      "[Config][resolve_home][BLOCK_ENV_HOME] using MEETING_RECORDER_HOME"
    );
    return PathBuf::from(env);
  }
  if let Some(dir) = portable_root_near_exe() {
    tracing::info!(
      target: "Config",
      path = %dir.display(),
      branch = "exe_dir",
      "[Config][resolve_home][BLOCK_EXE_DIR] portable root next to executable"
    );
    return dir;
  }
  let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
  tracing::info!(
    target: "Config",
    path = %cwd.display(),
    branch = "cwd",
    "[Config][resolve_home][BLOCK_CWD] using current directory"
  );
  cwd
}

/// Каталог portable-раскладки рядом с .exe (двойной клик из Проводника).
pub fn portable_root_near_exe() -> Option<PathBuf> {
  let exe = std::env::current_exe().ok()?;
  let dir = exe.parent()?.to_path_buf();
  let has_config = dir.join("config.yaml").is_file() || dir.join("config.yaml.example").is_file();
  let has_worker = dir.join("python-worker").is_dir();
  if has_config || has_worker {
    Some(dir)
  } else {
    None
  }
}
/// END_METHOD_resolve_home

/// START_METHOD_load_config
/// START_CONTRACT: load_config
///   PURPOSE: Загружает config.yaml или возвращает defaults.
///   INPUTS: home directory
///   OUTPUTS: AppConfig
///   SIDE_EFFECTS: читает файл
///   LINKS: V-M-CONFIG scenario-1
/// END_CONTRACT: load_config
pub fn load_config(home: &Path) -> Result<AppConfig, ConfigError> {
  let path = home.join("config.yaml");
  if !path.exists() {
    tracing::info!(
      target: "Config",
      path = %path.display(),
      branch = "use_defaults",
      "[Config][loadConfig][BLOCK_USE_DEFAULTS] config missing, defaults applied"
    );
    return Ok(AppConfig::default());
  }

  let raw = std::fs::read_to_string(&path)?;
  let mut config: AppConfig = serde_yaml::from_str(&raw).map_err(|e| {
    tracing::warn!(
      target: "Config",
      error = %e,
      branch = "validate_fail",
      "[Config][loadConfig][BLOCK_VALIDATE_FAIL] invalid yaml"
    );
    ConfigError::Invalid(e.to_string())
  })?;

  migrate_legacy(&mut config);
  validate_config(&config)?;
  tracing::debug!(
    target: "Config",
    path = %path.display(),
    branch = "load_ok",
    "[Config][loadConfig][BLOCK_LOAD_FILE] config loaded"
  );
  Ok(config)
}

/// START_METHOD_migrate_legacy
/// START_CONTRACT: migrate_legacy
///   PURPOSE: Приводит настройки до Phase-RW к текущей модели (в памяти; файл не переписывается).
///   INPUTS: AppConfig из yaml
///   OUTPUTS: () — overlap=0, live STT off, capture_backend=wasapi, id модели нормализован
///   LINKS: RW-106, docs/core-rework-plan.xml#D-5,D-6
/// END_CONTRACT: migrate_legacy
pub fn migrate_legacy(config: &mut AppConfig) {
  let mut changed: Vec<&'static str> = Vec::new();
  if config.audio.chunk_overlap_sec != 0 {
    config.audio.chunk_overlap_sec = 0;
    changed.push("audio.chunk_overlap_sec");
  }
  if config.audio.capture_backend != CAPTURE_BACKEND_WASAPI {
    config.audio.capture_backend = CAPTURE_BACKEND_WASAPI.into();
    changed.push("audio.capture_backend");
  }
  if config.stt.live_transcribe_enabled {
    config.stt.live_transcribe_enabled = false;
    changed.push("stt.live_transcribe_enabled");
  }
  let variant = normalize_model_variant(&config.stt.model_variant);
  if variant != config.stt.model_variant {
    config.stt.model_variant = variant.into();
    changed.push("stt.model_variant");
  }
  if !changed.is_empty() {
    tracing::debug!(
      target: "Config",
      fields = ?changed,
      branch = "legacy_migrated",
      "[Config][migrateLegacy][BLOCK_LEGACY_MIGRATED] legacy settings normalized"
    );
  }
}
/// END_METHOD_migrate_legacy

/// Варианты STT (onnx-asr). Старые id (gigaam-v3-onnx, *-pytorch, *-long-*) → e2e-rnnt.
pub const MODEL_VARIANTS: &[&str] = &["gigaam-v3-e2e-rnnt", "gigaam-v3-e2e-ctc"];

pub fn normalize_model_variant(id: &str) -> &'static str {
  MODEL_VARIANTS
    .iter()
    .copied()
    .find(|v| *v == id)
    .unwrap_or(MODEL_VARIANTS[0])
}
/// END_METHOD_load_config

/// START_METHOD_save_config
/// START_CONTRACT: save_config
///   PURPOSE: Сохраняет полный config.yaml.
///   INPUTS: home, AppConfig
///   OUTPUTS: ()
///   SIDE_EFFECTS: запись файла
///   LINKS: P1-103
/// END_CONTRACT: save_config
pub fn save_config(home: &Path, config: &AppConfig) -> Result<(), ConfigError> {
  validate_config(config)?;
  let path = home.join("config.yaml");
  let yaml = serde_yaml::to_string(config)?;
  std::fs::write(&path, yaml)?;
  tracing::info!(
    target: "Config",
    path = %path.display(),
    "[Config][saveConfig][BLOCK_SAVE_FILE] config saved"
  );
  Ok(())
}
/// END_METHOD_save_config

fn validate_config(config: &AppConfig) -> Result<(), ConfigError> {
  if config.api.port == 0 || config.api.open_worker_port == 0 {
    return Err(ConfigError::Invalid("api ports must be non-zero".into()));
  }
  if config.audio.sample_rate == 0 {
    return Err(ConfigError::Invalid("audio.sample_rate must be > 0".into()));
  }
  let duration = config.audio.chunk_duration_sec.max(1);
  if config.audio.chunk_overlap_sec >= duration {
    tracing::warn!(
      target: "Config",
      overlap = config.audio.chunk_overlap_sec,
      duration,
      branch = "overlap_invalid",
      "[Config][validate][BLOCK_OVERLAP_INVALID] chunk_overlap_sec must be < chunk_duration_sec"
    );
    return Err(ConfigError::Invalid(
      "audio.chunk_overlap_sec must be less than audio.chunk_duration_sec".into(),
    ));
  }
  Ok(())
}

/// Частичное обновление config из JSON (PUT /config).
pub fn apply_config_patch(
  config: &AppConfig,
  patch: &serde_json::Value,
) -> Result<AppConfig, ConfigError> {
  let mut value = serde_json::to_value(config).map_err(ConfigError::from)?;
  merge_json_values(&mut value, patch);
  serde_json::from_value(value).map_err(|e| {
    tracing::warn!(
      target: "Config",
      error = %e,
      branch = "patch_fail",
      "[Config][applyPatch][BLOCK_VALIDATE_FAIL] patch invalid"
    );
    ConfigError::Invalid(e.to_string())
  })
  .and_then(|c| {
    validate_config(&c)?;
    Ok(c)
  })
}

fn merge_json_values(base: &mut serde_json::Value, patch: &serde_json::Value) {
  match (base, patch) {
    (serde_json::Value::Object(b), serde_json::Value::Object(p)) => {
      for (k, v) in p {
        if v.is_null() {
          b.remove(k);
        } else if let Some(existing) = b.get_mut(k) {
          merge_json_values(existing, v);
        } else {
          b.insert(k.clone(), v.clone());
        }
      }
    }
    (b, p) => *b = p.clone(),
  }
}

/// Маскирует api_key для GET /config.
/// Абсолютный путь к logs_dir относительно portable home.
pub fn resolve_logs_dir(home: &Path, config: &AppConfig) -> PathBuf {
  let p = PathBuf::from(&config.storage.logs_dir);
  if p.is_absolute() {
    p
  } else {
    home.join(p)
  }
}

/// Инициализация логов из config.yaml (ротация 10 MB × 5).
pub fn init_logging_for_home(home: &Path) -> anyhow::Result<()> {
  let cfg = load_config(home).unwrap_or_default();
  init_logging(Some(&resolve_logs_dir(home, &cfg)))
}

pub fn mask_config_for_api(config: &AppConfig) -> AppConfig {
  let mut masked = config.clone();
  if !masked.llm.api_key.is_empty() {
    masked.llm.api_key = "***".into();
  }
  masked
}

/// START_CLASS_ConfigCache
/// START_CONTRACT: ConfigCache
///   PURPOSE: Дешёвый доступ к config.yaml: перечитывание только при смене mtime (раньше ~2 чтения/с).
///   LINKS: RW-401, docs/core-rework-plan.xml#D-10
/// END_CONTRACT: ConfigCache
pub struct ConfigCache {
  home: PathBuf,
  inner: std::sync::Mutex<(AppConfig, Option<std::time::SystemTime>)>,
}

impl ConfigCache {
  pub fn new(home: &Path) -> Self {
    let mtime = config_mtime(home);
    let cfg = load_config(home).unwrap_or_default();
    Self {
      home: home.to_path_buf(),
      inner: std::sync::Mutex::new((cfg, mtime)),
    }
  }

  pub fn home(&self) -> &Path {
    &self.home
  }

  /// Актуальный конфиг; при ошибке разбора нового файла остаётся прежний.
  pub fn get(&self) -> AppConfig {
    let mtime = config_mtime(&self.home);
    let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
    if mtime != g.1 {
      match load_config(&self.home) {
        Ok(cfg) => {
          tracing::info!(
            target: "Config",
            branch = "cache_reload",
            "[Config][configCache][BLOCK_CACHE_RELOAD] config.yaml changed, reloaded"
          );
          *g = (cfg, mtime);
        }
        Err(e) => {
          tracing::warn!(
            target: "Config",
            error = %e,
            branch = "cache_reload_fail",
            "[Config][configCache][BLOCK_CACHE_RELOAD_FAIL] keeping previous config"
          );
          g.1 = mtime;
        }
      }
    }
    g.0.clone()
  }

  pub fn save(&self, cfg: &AppConfig) -> Result<(), ConfigError> {
    save_config(&self.home, cfg)?;
    *self.inner.lock().unwrap_or_else(|e| e.into_inner()) = (cfg.clone(), config_mtime(&self.home));
    Ok(())
  }
}
/// END_CLASS_ConfigCache

fn config_mtime(home: &Path) -> Option<std::time::SystemTime> {
  std::fs::metadata(home.join("config.yaml")).and_then(|m| m.modified()).ok()
}
