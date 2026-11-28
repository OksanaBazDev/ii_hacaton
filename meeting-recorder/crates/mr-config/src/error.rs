//! START_MODULE_CONTRACT
//!   PURPOSE: Ошибки загрузки/сохранения config.yaml.
//!   SCOPE: ConfigError.
//!   DEPENDS: нет
//!   LINKS: M-CONFIG
//! END_MODULE_CONTRACT

use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
  #[error("config file not found: {0}")]
  NotFound(String),
  #[error("invalid config: {0}")]
  Invalid(String),
  #[error("io error: {0}")]
  Io(#[from] std::io::Error),
  #[error("yaml error: {0}")]
  Yaml(#[from] serde_yaml::Error),
  #[error("json error: {0}")]
  Json(#[from] serde_json::Error),
}
