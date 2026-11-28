//! START_MODULE_CONTRACT
//!   PURPOSE: Tauri tray, overlay, settings (русский UI).
//!   LINKS: M-UI, V-M-UI
//! END_MODULE_CONTRACT

pub mod api_client;
mod backend;
mod commands;
mod detector_loop;
mod instance;
mod mic_permissions;
mod models_catalog;
mod notify;
mod shutdown;
mod tray;
mod tray_menu;

use std::path::PathBuf;
use std::sync::Mutex;

use mr_config::{load_config, resolve_home};
use mr_core::log_recovery_offers_on_startup;
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_opener::OpenerExt;

pub use api_client::ApiClient;
pub use detector_loop::set_mock_mic_active;

pub struct AppState {
  pub home: PathBuf,
  /// Конфиг перечитывается только при изменении файла (раньше — на каждый тик tray).
  pub config_cache: mr_config::ConfigCache,
  pub snooze_pending: Mutex<bool>,
  pub active_meeting_id: Mutex<Option<uuid::Uuid>>,
  pub app_handle: Mutex<Option<AppHandle>>,
}

impl AppState {
  pub fn new(home: PathBuf) -> Self {
    Self {
      config_cache: mr_config::ConfigCache::new(&home),
      home,
      snooze_pending: Mutex::new(false),
      active_meeting_id: Mutex::new(None),
      app_handle: Mutex::new(None),
    }
  }

  pub fn config(&self) -> mr_config::AppConfig {
    self.config_cache.get()
  }

  pub fn meetings_dir_path(&self) -> PathBuf {
    let cfg = self.config();
    let rel = cfg.storage.meetings_dir.trim_start_matches("./");
    if std::path::Path::new(rel).is_absolute() {
      PathBuf::from(rel)
    } else {
      self.home.join(rel)
    }
  }

  pub fn show_settings(&self, app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
      let _ = w.show();
      let _ = w.set_focus();
      let _ = w.unminimize();
    }
  }

  pub fn show_overlay(&self, app: &AppHandle) {
    tray::show_overlay_window(app);
  }
}

pub fn run() {
  let home = resolve_home(None);
  mr_config::init_logging_for_home(&home).ok();
  log_recovery_offers_on_startup(&home);
  let instance_guard = match instance::try_acquire_single_instance(&home) {
    Some(guard) => guard,
    None => {
      notify::show_warning(
        "Уже запущен другой экземпляр Meeting Recorder.\n\
         Закройте его в трее (Выход) или завершите процесс в диспетчере задач.\n\
         Если вы только что вышли — подождите пару секунд и запустите снова.",
      );
      return;
    }
  };
  instance::register_instance_guard(instance_guard);

  let home_for_app = home.clone();
  tauri::Builder::default()
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_shell::init())
    .manage(AppState::new(home.clone()))
    .setup(move |app| {
      let handle = app.handle().clone();
      if let Some(state) = app.try_state::<AppState>() {
        *state.app_handle.lock().unwrap() = Some(handle.clone());
      }

      let cfg = load_config(&home_for_app).unwrap_or_default();

      mr_ipc::cleanup_stale_workers(&home_for_app, &cfg.api);

      backend::spawn_api_server(handle.clone(), home_for_app.clone());

      // Трей не ждёт API/worker/перечисление устройств — иначе иконка не появляется минутами.
      tray::build_tray(app.handle())?;
      tray::install_overlay_close_guard(app.handle());
      tray::install_ktalk_close_guard(app.handle());
      tray::spawn_tray_status_loop(handle.clone());

      let home_api_wait = home_for_app.clone();
      std::thread::Builder::new()
        .name("mr-api-wait".into())
        .spawn(move || {
          backend::wait_for_api(&home_api_wait, 12_000);
          tracing::info!(
            target: "UI",
            branch = "api_wait_done",
            "[UI][startup][BLOCK_API_WAIT_DONE] localhost API wait finished"
          );
        })
        .ok();

      mic_permissions::warn_if_microphone_likely_denied();

      detector_loop::spawn_detector_loop(handle.clone(), cfg.detection);

      if let Ok(exe) = std::env::current_exe() {
        tracing::info!(
          exe = %exe.display(),
          branch = "app_exe_path",
          "[UI][startup][BLOCK_APP_EXE_PATH] process executable path"
        );
      }

      tracing::info!(
        target: "UI",
        "[UI][startup][BLOCK_APP_READY] Meeting Recorder UI ready"
      );

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      commands::get_config_cmd,
      commands::save_config_cmd,
      commands::get_services_status_cmd,
      commands::ensure_services_cmd,
      commands::get_download_progress_cmd,
      commands::list_models_status_cmd,
      commands::list_audio_devices_cmd,
      commands::test_microphone_cmd,
      commands::play_mic_test_wav_cmd,
      commands::open_mic_test_folder_cmd,
      commands::download_model_cmd,
      commands::cancel_download_model_cmd,
      commands::delete_model_cmd,
      commands::test_llm_cmd,
      commands::install_llm_ca_cert_cmd,
      commands::preflight_loopback_cmd,
      commands::overlay_start_recording,
      commands::overlay_snooze,
      commands::show_settings_cmd,
      commands::get_api_base,
      commands::open_templates_dir_cmd,
    ])
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|app, event| {
      if matches!(
        event,
        RunEvent::Exit | RunEvent::ExitRequested { .. }
      ) {
        shutdown::graceful_shutdown(app);
      }
    });
}
