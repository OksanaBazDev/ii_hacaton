//! START_MODULE_CONTRACT
//!   PURPOSE: Корректный выход из tray.
//!   SCOPE: снять lock, остановить детектор и активную запись, API, воркер; обработка продолжится при следующем запуске.
//!   DEPENDS: M-API, M-IPC
//!   LINKS: M-UI, RW-303
//! END_MODULE_CONTRACT

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager};

static SHUTDOWN_RAN: AtomicBool = AtomicBool::new(false);

use crate::api_client::ApiClient;
use crate::backend::{self, api_ready};
use crate::detector_loop;
use crate::instance;
use crate::AppState;

/// Останавливает запись, API, worker и фоновые циклы.
pub fn graceful_shutdown(app: &AppHandle) {
  if SHUTDOWN_RAN.swap(true, Ordering::SeqCst) {
    return;
  }
  tracing::info!(
    target: "App",
    branch = "shutdown_start",
    "[App][shutdown][BLOCK_SHUTDOWN_START] graceful shutdown"
  );

  instance::release_instance_lock();

  detector_loop::stop_detector_loop();

  let (home, cfg) = if let Some(state) = app.try_state::<AppState>() {
    let cfg = state.config();
    let home = state.home.clone();
    stop_active_recording(&home, &cfg, state.inner());
    (home, cfg)
  } else {
    return;
  };

  backend::request_api_shutdown();
  std::thread::sleep(Duration::from_millis(800));

  mr_ipc::stop_worker(&home, &cfg.api);

  tracing::info!(
    target: "App",
    home = %home.display(),
    branch = "shutdown_done",
    "[App][shutdown][BLOCK_SHUTDOWN_DONE] graceful shutdown complete"
  );
}

fn stop_active_recording(home: &std::path::Path, cfg: &mr_config::AppConfig, state: &AppState) {
  if !api_ready(home) {
    tracing::warn!(
      target: "App",
      branch = "api_offline",
      "[App][shutdown][BLOCK_RECORD_SKIP] API offline, skip record stop"
    );
    return;
  }

  let client = ApiClient::from_config(cfg);
  let mut should_stop = state.active_meeting_id.lock().unwrap().is_some();

  if let Ok(health) = client.health() {
    if let Some(s) = health.get("state").and_then(|v| v.as_str()) {
      if s == "recording" || s == "paused" {
        should_stop = true;
      }
    }
  }

  if !should_stop {
    return;
  }

  tracing::info!(
    target: "App",
    branch = "record_stop",
    "[App][shutdown][BLOCK_RECORD_STOP] stopping active recording before exit"
  );

  match client.record_stop() {
    Ok(id) => {
      *state.active_meeting_id.lock().unwrap() = None;
      tracing::info!(
        target: "App",
        meeting_id = %id,
        branch = "record_stop_ok",
        "[App][shutdown][BLOCK_RECORD_STOP_OK] recording stopped"
      );
      std::thread::sleep(Duration::from_secs(2));
    }
    Err(e) => {
      tracing::warn!(
        error = %e,
        branch = "record_stop_fail",
        "[App][shutdown][BLOCK_RECORD_STOP_FAIL] could not stop recording"
      );
    }
  }
}
