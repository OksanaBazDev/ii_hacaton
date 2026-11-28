//! START_MODULE_CONTRACT
//!   PURPOSE: Запуск localhost API внутри процесса tray.
//!   SCOPE: start/shutdown axum-сервера на отдельном tokio runtime.
//!   DEPENDS: M-API
//!   LINKS: M-UI
//! END_MODULE_CONTRACT

use std::sync::OnceLock;
use std::time::Duration;

use mr_api::{build_state, router};
use mr_config::load_config;
use mr_ipc::ensure_worker;
use tauri::AppHandle;
use tokio::sync::watch;

static API_SHUTDOWN_TX: OnceLock<watch::Sender<bool>> = OnceLock::new();

pub fn spawn_api_server(app: AppHandle, home: std::path::PathBuf) {
  let (shutdown_tx, shutdown_rx) = watch::channel(false);
  let _ = API_SHUTDOWN_TX.set(shutdown_tx);

  std::thread::spawn(move || {
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    rt.block_on(async move {
      let state = build_state(Some(&home));
      let cfg = load_config(&state.home).unwrap_or_default();
      if cfg.stt.enabled {
        if let Err(e) = ensure_worker(&home, &cfg.api) {
          tracing::warn!(
            error = %e,
            "[App][backend][BLOCK_WORKER_SPAWN_FAIL] worker not started"
          );
        }
      } else {
        tracing::info!(
          branch = "stt_disabled",
          "[App][backend][BLOCK_WORKER_SKIP] STT disabled, Python worker not started"
        );
      }
      let addr = format!("{}:{}", cfg.api.host, cfg.api.port);
      let router = router(state);
      tracing::info!(%addr, "[App][backend][BLOCK_API_START] API listening");
      let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind API");
      let mut shutdown_rx = shutdown_rx;
      let _ = app;
      let shutdown = async move {
        loop {
          if *shutdown_rx.borrow() {
            break;
          }
          if shutdown_rx.changed().await.is_err() {
            break;
          }
        }
        tracing::info!(
          target: "App",
          "[App][backend][BLOCK_API_SHUTDOWN] API graceful shutdown signalled"
        );
      };
      if let Err(e) = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown)
        .await
      {
        tracing::error!(error = %e, "[App][backend][BLOCK_API_FAIL] API stopped");
      }
    });
  });
}

/// Сигнал потоку API завершиться (graceful).
pub fn request_api_shutdown() {
  if let Some(tx) = API_SHUTDOWN_TX.get() {
    let _ = tx.send(true);
    tracing::info!(
      target: "App",
      branch = "shutdown_sent",
      "[App][backend][BLOCK_API_SHUTDOWN_REQ] API shutdown requested"
    );
  }
}

pub fn api_ready(home: &std::path::Path) -> bool {
  let cfg = load_config(home).unwrap_or_default();
  let url = format!("http://{}:{}/health", cfg.api.host, cfg.api.port);
  reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(2))
    .build()
    .ok()
    .and_then(|c| c.get(&url).send().ok())
    .map(|r| r.status().is_success())
    .unwrap_or(false)
}

pub fn wait_for_api(home: &std::path::Path, max_ms: u64) {
  let step = 100u64;
  let mut waited = 0u64;
  while waited < max_ms {
    if api_ready(home) {
      return;
    }
    std::thread::sleep(Duration::from_millis(step));
    waited += step;
  }
}
