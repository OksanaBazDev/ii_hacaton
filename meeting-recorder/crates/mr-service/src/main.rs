//! START_MODULE_CONTRACT
//!   PURPOSE: meeting-recorder-service.exe: API + детектор без tray.
//!   SCOPE: запуск воркера, детектор с авто-стартом, REST :17340.
//!   DEPENDS: M-API, M-DETECTOR, M-AUDIO, M-IPC
//!   LINKS: M-SERVICE, RW-501
//! END_MODULE_CONTRACT

use std::path::PathBuf;
use std::time::Duration;

use mr_config::{load_config, resolve_home};
use mr_detector::{DetectorAction, MeetingDetector, MicUser};
use mr_ipc::ensure_worker;

#[tokio::main]
async fn main() {
  let home = resolve_home(None);
  mr_config::init_logging_for_home(&home).ok();
  // Незавершённые встречи ставит в очередь build_state (recover_incomplete).

  let cfg = load_config(&home).expect("config");
  let home_spawn = home.clone();
  let api_cfg = cfg.api.clone();
  tokio::task::spawn_blocking(move || {
    if let Err(e) = ensure_worker(&home_spawn, &api_cfg) {
      tracing::warn!(
        error = %e,
        "[Service][start][BLOCK_WORKER_SPAWN_FAIL] worker not started"
      );
    }
  })
  .await
  .ok();

  if cfg.detection.enabled {
    let det_cfg = cfg.detection.clone();
    let home_det = home.clone();
    tokio::task::spawn_blocking(move || run_detector_loop(home_det, det_cfg));
    tracing::info!(
      target: "Service",
      "[Service][start][BLOCK_DETECTOR_LOOP] detector poll started"
    );
  }

  let state = mr_api::build_state(Some(&home));
  let state_sd = state.clone();
  let addr = format!("{}:{}", cfg.api.host, cfg.api.port);
  tracing::info!(%addr, "meeting-recorder-service started");
  let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
  axum::serve(listener, mr_api::router(state))
    .with_graceful_shutdown(async move {
      let _ = tokio::signal::ctrl_c().await;
      mr_api::shutdown_ktalk(&state_sd); // не оставлять bot-демон/Chrome после выхода
    })
    .await
    .expect("serve");
}

/// Сервис без UI: при детекции звонка запись стартует, только если включён detection.auto_start.
fn run_detector_loop(home: PathBuf, config: mr_config::DetectionConfig) {
  let mut detector = MeetingDetector::new(config);
  loop {
    std::thread::sleep(Duration::from_secs(1));
    let users: Vec<MicUser> = if std::env::var("MR_MOCK_MIC_ACTIVE").ok().as_deref() == Some("1") {
      vec![MicUser { pid: u32::MAX, process_name: "mock.exe".into() }]
    } else {
      mr_audio::active_capture_sessions()
        .into_iter()
        .map(|s| MicUser { pid: s.pid, process_name: s.process_name })
        .collect()
    };
    let recording = api_recording(&home);
    let alive = |pid: u32| pid == u32::MAX || mr_audio::sessions::process_alive(pid);
    if let Some(DetectorAction::AutoStart(user)) = detector.tick(&users, recording, alive) {
      match api_record_start(&home, Some("Авто-старт (сервис)")) {
        Ok(()) => tracing::info!(target: "Service", process = %user.process_name, branch = "auto_start_ok",
          "[Service][detector][BLOCK_AUTO_START] recording started via API"),
        Err(e) => tracing::warn!(target: "Service", error = %e, branch = "auto_start_fail",
          "[Service][detector][BLOCK_AUTO_START_FAIL] record start failed"),
      }
    }
  }
}

fn api_recording(home: &std::path::Path) -> bool {
  let Ok(cfg) = load_config(home) else { return false };
  reqwest::blocking::Client::new()
    .get(format!("http://{}:{}/health", cfg.api.host, cfg.api.port))
    .timeout(Duration::from_secs(2))
    .send()
    .ok()
    .and_then(|r| r.json::<serde_json::Value>().ok())
    .and_then(|v| v["state"].as_str().map(|s| s == "recording" || s == "paused"))
    .unwrap_or(false)
}

fn api_record_start(home: &std::path::Path, title: Option<&str>) -> Result<(), String> {
  let cfg = load_config(home).map_err(|e| e.to_string())?;
  let url = format!(
    "http://{}:{}/record/start",
    cfg.api.host, cfg.api.port
  );
  let body = serde_json::json!({ "title": title });
  let client = reqwest::blocking::Client::new();
  let resp = client
    .post(&url)
    .json(&body)
    .send()
    .map_err(|e| e.to_string())?;
  if resp.status().is_success() || resp.status().as_u16() == 409 {
    Ok(())
  } else {
    Err(format!("record/start status {}", resp.status()))
  }
}
