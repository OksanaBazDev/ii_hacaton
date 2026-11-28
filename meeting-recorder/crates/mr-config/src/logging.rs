//! START_MODULE_CONTRACT
//!   PURPOSE: Логирование tracing в {logs_dir} с ротацией.
//!   SCOPE: init_logging, init_logging_for_home.
//!   DEPENDS: нет
//!   LINKS: M-CONFIG, tech_task §16
//!   Docker/Linux: MR_LOG_STDOUT=1 — те же JSON-строки идут ещё и в stdout (docker logs),
//!   файл с ротацией остаётся.
//! END_MODULE_CONTRACT

use std::path::Path;
use std::sync::OnceLock;

use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::fmt::writer::MakeWriterExt;
use tracing_subscriber::EnvFilter;

static LOG_GUARD: OnceLock<WorkerGuard> = OnceLock::new();

/// Максимум файлов в logs_dir (tech_task §16: × 5).
const MAX_LOG_FILES: usize = 5;

fn env_flag(name: &str) -> bool {
  matches!(
    std::env::var(name).ok().map(|v| v.trim().to_ascii_lowercase()).as_deref(),
    Some("1") | Some("true") | Some("yes") | Some("on")
  )
}

/// Инициализирует tracing: JSON в файл с ротацией и лимитом файлов, или stdout.
/// `MR_LOG_STDOUT=1` — дублировать в stdout (контейнер: `docker logs`).
pub fn init_logging(log_dir: Option<&Path>) -> anyhow::Result<()> {
  let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
  let to_stdout = env_flag("MR_LOG_STDOUT");

  if let Some(dir) = log_dir {
    std::fs::create_dir_all(dir)?;
    // tracing-appender 0.2: size-based Rotation::max_bytes ещё нет в stable — daily + max_log_files(5).
    let file_appender = RollingFileAppender::builder()
      .rotation(Rotation::DAILY)
      .max_log_files(MAX_LOG_FILES)
      .filename_prefix("meeting-recorder")
      .build(dir)
      .map_err(|e| anyhow::anyhow!("rolling log appender: {e}"))?;
    let (writer, guard) = tracing_appender::non_blocking(file_appender);
    let _ = LOG_GUARD.set(guard);
    if to_stdout {
      tracing_subscriber::fmt()
        .with_env_filter(filter)
        .json()
        .with_writer(writer.and(std::io::stdout))
        .try_init()
        .map_err(|e| anyhow::anyhow!("tracing init: {e}"))?;
    } else {
      tracing_subscriber::fmt()
        .with_env_filter(filter)
        .json()
        .with_writer(writer)
        .try_init()
        .map_err(|e| anyhow::anyhow!("tracing init: {e}"))?;
    }
    tracing::info!(
      target: "Config",
      path = %dir.display(),
      max_log_files = MAX_LOG_FILES,
      stdout = to_stdout,
      branch = "file_rotation",
      "[Config][init_logging][BLOCK_INIT_FILE] logging to rotating file"
    );
  } else {
    tracing_subscriber::fmt()
      .with_env_filter(filter)
      .json()
      .try_init()
      .map_err(|e| anyhow::anyhow!("tracing init: {e}"))?;
    tracing::info!(
      target: "Config",
      branch = "stdout",
      "[Config][init_logging][BLOCK_INIT_STDOUT] logging to stdout"
    );
  }

  Ok(())
}
