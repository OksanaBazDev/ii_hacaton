//! START_MODULE_CONTRACT
//!   PURPOSE: Цикл детекции звонков (1 Гц) → overlay / авто-старт.
//!   SCOPE: spawn_detector_loop, snooze из overlay, auto_start через API.
//!   DEPENDS: M-DETECTOR, M-AUDIO
//!   LINKS: M-UI, RW-501
//! END_MODULE_CONTRACT
//!
//! Источник — активные сессии захвата Windows (`mr_audio::active_capture_sessions`), т.е. любой
//! процесс, открывший микрофон (Телемост, браузер, KTalk…), без whitelist (tech_task §7.1).
//! Раньше детектор смотрел на уровень нашего же захвата, которого до старта записи нет, —
//! и не срабатывал никогда.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use mr_config::DetectionConfig;
use mr_detector::{DetectorAction, MeetingDetector, MicUser};
use tauri::{AppHandle, Manager};

use crate::api_client::ApiClient;
use crate::tray::{api_recording_active, hide_overlay_window, set_tray_recording, show_overlay_window};
use crate::AppState;

static MOCK_MIC: AtomicBool = AtomicBool::new(false);
static DETECTOR_STOP: AtomicBool = AtomicBool::new(false);

pub fn stop_detector_loop() {
  DETECTOR_STOP.store(true, Ordering::SeqCst);
  tracing::info!(target: "UI", branch = "detector_stop",
    "[UI][detector][BLOCK_DETECTOR_STOP] detector loop stop requested");
}

pub fn set_mock_mic_active(active: bool) {
  MOCK_MIC.store(active, Ordering::SeqCst);
}

fn mic_users() -> Vec<MicUser> {
  if MOCK_MIC.load(Ordering::SeqCst) || std::env::var("MR_MOCK_MIC_ACTIVE").ok().as_deref() == Some("1") {
    return vec![MicUser { pid: u32::MAX, process_name: "mock.exe".into() }];
  }
  mr_audio::active_capture_sessions()
    .into_iter()
    .map(|s| MicUser { pid: s.pid, process_name: s.process_name })
    .collect()
}

fn alive(pid: u32) -> bool {
  pid == u32::MAX || mr_audio::sessions::process_alive(pid)
}

// START_FUNCTION_spawn_detector_loop
pub fn spawn_detector_loop(app: AppHandle, config: DetectionConfig) {
  if !config.enabled {
    tracing::info!(target: "UI", branch = "detector_disabled",
      "[UI][detector][BLOCK_DETECTOR_DISABLED] detection off in config");
    return;
  }
  tracing::info!(target: "UI", threshold_sec = config.mic_active_threshold_sec, auto_start = config.auto_start,
    branch = "detector_spawn", "[UI][detector][BLOCK_DETECTOR_SPAWN] detector loop starting");
  DETECTOR_STOP.store(false, Ordering::SeqCst);
  std::thread::Builder::new()
    .name("mr-detector".into())
    .spawn(move || {
      let mut detector = MeetingDetector::new(config);
      let mut last_offer: Option<MicUser> = None;
      while !DETECTOR_STOP.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_secs(1));
        // START_BLOCK_OVERLAY_SNOOZE
        if let Some(state) = app.try_state::<AppState>() {
          let mut pending = state.snooze_pending.lock().unwrap();
          if *pending {
            *pending = false;
            if let Some(user) = last_offer.take() {
              detector.snooze(&user);
            }
          }
        }
        // END_BLOCK_OVERLAY_SNOOZE
        let recording = api_recording_active(&app);
        if recording {
          hide_overlay_window(&app);
          last_offer = None;
        }
        match detector.tick(&mic_users(), recording, alive) {
          Some(DetectorAction::Offer(user)) => {
            tracing::info!(target: "UI", process = %user.process_name, pid = user.pid,
              branch = "overlay_prompt", "[UI][detector][BLOCK_OVERLAY_PROMPT] call detected, overlay shown");
            last_offer = Some(user);
            show_overlay_window(&app);
          }
          Some(DetectorAction::AutoStart(user)) => {
            auto_start(&app, &user);
            last_offer = None;
          }
          None => {}
        }
      }
    })
    .ok();
}
// END_FUNCTION_spawn_detector_loop

fn auto_start(app: &AppHandle, user: &MicUser) {
  let Some(state) = app.try_state::<AppState>() else { return };
  let client = ApiClient::from_config(&state.config());
  match client.record_start(Some("Авто-старт")) {
    Ok(id) => {
      *state.active_meeting_id.lock().unwrap() = Some(id);
      set_tray_recording(app, true);
      hide_overlay_window(app);
      tracing::info!(target: "UI", meeting_id = %id, process = %user.process_name, branch = "auto_start_ok",
        "[UI][detector][BLOCK_AUTO_START] recording started");
    }
    Err(e) => {
      tracing::warn!(target: "UI", error = %e, branch = "auto_start_fail",
        "[UI][detector][BLOCK_AUTO_START_FAIL] auto start failed");
      crate::notify::show_warning(&format!("Не удалось начать запись автоматически: {e}"));
    }
  }
}
