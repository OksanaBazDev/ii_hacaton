//! START_MODULE_CONTRACT
//!   PURPOSE: Системный tray (меню на русском) и цикл статуса.
//!   SCOPE: меню, выбор устройств, иконка записи, прогресс обработки в подсказке, overlay.
//!   DEPENDS: M-CONFIG, M-AUDIO, M-API
//!   LINKS: M-UI, RW-401
//! END_MODULE_CONTRACT

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{
  image::Image,
  menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
  tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
  AppHandle, Manager,
};
use tauri_plugin_opener::OpenerExt;

use mr_audio::DeviceKind;
use mr_config::{load_config, save_config};

use mr_core::MeetingState;

use crate::api_client::ApiClient;
use crate::notify;
use crate::tray_menu::{menu_flags_from_state, parse_meeting_state_from_health, TrayMenuFlags};
use crate::AppState;

const ID_START: &str = "tray_start";
const ID_PAUSE: &str = "tray_pause";
const ID_RESUME: &str = "tray_resume";
const ID_STOP: &str = "tray_stop";
const ID_FOLDER: &str = "tray_folder";
const ID_RESUMMARY: &str = "tray_resummary";
const ID_RETRANSCRIBE: &str = "tray_retranscribe";
const ID_REPROMPT: &str = "tray_reprompt";
const ID_SETTINGS: &str = "tray_settings";
const ID_KTALK: &str = "tray_ktalk";
const ID_QUIT: &str = "tray_quit";
const ID_MIC_DEFAULT: &str = "tray_mic_default";
const ID_MIC_PREFIX: &str = "tray_mic_";
const ID_LOOPBACK_DEFAULT: &str = "tray_loopback_default";
const ID_LOOPBACK_PREFIX: &str = "tray_loopback_";
const ID_MIC_SUBMENU: &str = "tray_mic_submenu";
const ID_LOOPBACK_SUBMENU: &str = "tray_loopback_submenu";

static OVERLAY_VISIBLE: AtomicBool = AtomicBool::new(false);
static TRAY_RECORDING: AtomicBool = AtomicBool::new(false);
static SILENT_MIC_WARNED: AtomicBool = AtomicBool::new(false);

pub struct TrayState {
  pub icon: Mutex<Option<TrayIcon>>,
  idle_icon: Mutex<Option<Image<'static>>>,
  recording_icon: Mutex<Option<Image<'static>>>,
  /// id пункта меню → id устройства (config.devices.microphone_id)
  pub mic_menu: Mutex<Vec<(String, String)>>,
  /// id пункта меню → id устройства (config.devices.loopback_id)
  pub loopback_menu: Mutex<Vec<(String, String)>>,
  last_menu_state: Mutex<MeetingState>,
  cached_devices: Mutex<Vec<mr_audio::AudioDevice>>,
}

impl TrayState {
  fn new() -> Self {
    Self {
      icon: Mutex::new(None),
      idle_icon: Mutex::new(None),
      recording_icon: Mutex::new(None),
      mic_menu: Mutex::new(Vec::new()),
      loopback_menu: Mutex::new(Vec::new()),
      last_menu_state: Mutex::new(MeetingState::Idle),
      cached_devices: Mutex::new(Vec::new()),
    }
  }
}

fn health_sync(app: &AppHandle) -> (MeetingState, bool) {
  let Some(state) = app.try_state::<AppState>() else {
    return (MeetingState::Idle, false);
  };
  let client = ApiClient::from_config(&state.config());
  let has_meeting = client.latest_meeting_id().ok().flatten().is_some();
  let meeting_state = client
    .health()
    .ok()
    .and_then(|v| v.get("state").and_then(|s| s.as_str()).map(parse_meeting_state_from_health))
    .unwrap_or(MeetingState::Idle);
  (meeting_state, has_meeting)
}

fn apply_tray_menu(
  app: &AppHandle,
  devices: &[mr_audio::AudioDevice],
  flags: TrayMenuFlags,
  app_state: MeetingState,
) {
  let cfg = app
    .try_state::<AppState>()
    .map(|s| s.config())
    .unwrap_or_default();
  let selected_mic = cfg.audio.devices.microphone_id.clone();
  let selected_loopback = cfg.audio.devices.loopback_id.clone();
  let app_apply = app.clone();
  let devices_owned = devices.to_vec();
  let _ = app.run_on_main_thread(move || {
    let Ok((menu, mic_choices, loop_choices)) = assemble_tray_menu(
      &app_apply,
      &devices_owned,
      selected_mic.as_deref(),
      selected_loopback.as_deref(),
      flags,
    ) else {
      return;
    };
    let Some(tray_state) = app_apply.try_state::<TrayState>() else {
      return;
    };
    let tray = tray_state.icon.lock().unwrap().clone();
    let Some(tray) = tray else {
      return;
    };
    if tray.set_menu(Some(menu)).is_ok() {
      *tray_state.mic_menu.lock().unwrap() = mic_choices;
      *tray_state.loopback_menu.lock().unwrap() = loop_choices;
      *tray_state.last_menu_state.lock().unwrap() = app_state;
      tracing::info!(
        target: "UI",
        state = app_state.as_api_str(),
        branch = "tray_menu_sync",
        start = flags.start,
        pause = flags.pause,
        resume = flags.resume,
        stop = flags.stop,
        "[UI][tray][BLOCK_TRAY_MENU_SYNC] tray menu flags updated"
      );
    }
  });
}

/// Обновить меню: state из /health; устройства — по флагу (дорогая операция).
pub fn refresh_tray_menu(app: &AppHandle, refresh_devices: bool) {
  let app = app.clone();
  std::thread::spawn(move || {
    let (meeting_state, has_meeting) = health_sync(&app);
    let flags = menu_flags_from_state(meeting_state, has_meeting);
    let devices = if refresh_devices {
      let list = mr_audio::list_devices_timed(std::time::Duration::from_secs(8));
      if let Some(tray_state) = app.try_state::<TrayState>() {
        *tray_state.cached_devices.lock().unwrap() = list.clone();
      }
      list
    } else if let Some(tray_state) = app.try_state::<TrayState>() {
      tray_state.cached_devices.lock().unwrap().clone()
    } else {
      Vec::new()
    };
    apply_tray_menu(&app, &devices, flags, meeting_state);
  });
}

fn show_in_mic_menu(dev: &mr_audio::AudioDevice) -> bool {
  dev.kind == DeviceKind::Microphone
}

fn truncate_device_label(name: &str, max: usize) -> String {
  if name.chars().count() <= max {
    name.to_string()
  } else {
    let short: String = name.chars().take(max.saturating_sub(1)).collect();
    format!("{short}…")
  }
}

fn build_mic_submenu(
  app: &AppHandle,
  devices: &[mr_audio::AudioDevice],
  selected_mic: Option<&str>,
  enabled: bool,
) -> tauri::Result<(Submenu<tauri::Wry>, Vec<(String, String)>)> {
  let mic_sub = Submenu::with_id(app, ID_MIC_SUBMENU, "Микрофон", enabled)?;
  let default_label = if selected_mic.is_none() {
    "✓ По умолчанию"
  } else {
    "По умолчанию"
  };
  let mic_default = MenuItem::with_id(app, ID_MIC_DEFAULT, default_label, enabled, None::<&str>)?;
  mic_sub.append(&mic_default)?;

  let mut mic_choices = Vec::new();
  let mut mic_count = 0usize;
  for dev in devices.iter().filter(|d| show_in_mic_menu(d)) {
    let menu_id = format!("{ID_MIC_PREFIX}{mic_count}");
    mic_count += 1;
    let checked = selected_mic == Some(dev.id.as_str());
    let mut label = truncate_device_label(&dev.name, 52);
    if checked {
      label = format!("✓ {label}");
    }
    if let Ok(item) = MenuItem::with_id(app, &menu_id, label, enabled, None::<&str>) {
      mic_choices.push((menu_id, dev.id.clone()));
      mic_sub.append(&item)?;
    }
  }
  if mic_count == 0 {
    let empty = MenuItem::with_id(
      app,
      "tray_mic_empty",
      "(устройства не найдены — перезапустите приложение)",
      false,
      None::<&str>,
    )?;
    mic_sub.append(&empty)?;
  }
  Ok((mic_sub, mic_choices))
}

fn build_loopback_submenu(
  app: &AppHandle,
  devices: &[mr_audio::AudioDevice],
  selected_loopback: Option<&str>,
  enabled: bool,
) -> tauri::Result<(Submenu<tauri::Wry>, Vec<(String, String)>)> {
  let loop_sub = Submenu::with_id(
    app,
    ID_LOOPBACK_SUBMENU,
    "Системный звук (вывод)",
    enabled,
  )?;
  let default_label = if selected_loopback.is_none() {
    "✓ Автовыбор (default output)"
  } else {
    "Автовыбор (default output)"
  };
  let loop_default =
    MenuItem::with_id(app, ID_LOOPBACK_DEFAULT, default_label, enabled, None::<&str>)?;
  loop_sub.append(&loop_default)?;

  let mut loop_choices = Vec::new();
  let mut loop_count = 0usize;
  for dev in devices.iter().filter(|d| d.kind == DeviceKind::Loopback) {
    let menu_id = format!("{ID_LOOPBACK_PREFIX}{loop_count}");
    loop_count += 1;
    let checked = selected_loopback == Some(dev.id.as_str());
    let mut label = truncate_device_label(&dev.name, 52);
    if checked {
      label = format!("✓ {label}");
    }
    if let Ok(item) = MenuItem::with_id(app, &menu_id, label, enabled, None::<&str>) {
      loop_choices.push((menu_id, dev.id.clone()));
      loop_sub.append(&item)?;
    }
  }
  if loop_count == 0 {
    let empty = MenuItem::with_id(
      app,
      "tray_loopback_empty",
      "(loopback не найден — проверьте Stereo Mix / Realtek)",
      false,
      None::<&str>,
    )?;
    loop_sub.append(&empty)?;
  }
  Ok((loop_sub, loop_choices))
}

fn assemble_tray_menu(
  app: &AppHandle,
  devices: &[mr_audio::AudioDevice],
  selected_mic: Option<&str>,
  selected_loopback: Option<&str>,
  flags: TrayMenuFlags,
) -> tauri::Result<(Menu<tauri::Wry>, Vec<(String, String)>, Vec<(String, String)>)> {
  let start = MenuItem::with_id(app, ID_START, "Начать запись", flags.start, None::<&str>)?;
  let pause = MenuItem::with_id(app, ID_PAUSE, "Пауза", flags.pause, None::<&str>)?;
  let resume = MenuItem::with_id(app, ID_RESUME, "Продолжить", flags.resume, None::<&str>)?;
  let stop = MenuItem::with_id(app, ID_STOP, "Остановить", flags.stop, None::<&str>)?;
  let sep1 = PredefinedMenuItem::separator(app)?;
  let folder = MenuItem::with_id(app, ID_FOLDER, "Открыть папку встреч", true, None::<&str>)?;
  let resummary = MenuItem::with_id(
    app,
    ID_RESUMMARY,
    "Пересоздать summary",
    flags.resummary,
    None::<&str>,
  )?;
  let retranscribe = MenuItem::with_id(
    app,
    ID_RETRANSCRIBE,
    "Перетранскрибировать",
    flags.retranscribe,
    None::<&str>,
  )?;
  let reprompt = MenuItem::with_id(
    app,
    ID_REPROMPT,
    "Предложить запись снова",
    true,
    None::<&str>,
  )?;
  let sep_devices = PredefinedMenuItem::separator(app)?;
  let devices_enabled = flags.devices;
  let (mic_sub, mic_choices) = build_mic_submenu(app, devices, selected_mic, devices_enabled)?;
  let (loop_sub, loop_choices) =
    build_loopback_submenu(app, devices, selected_loopback, devices_enabled)?;
  let sep2 = PredefinedMenuItem::separator(app)?;
  let ktalk = MenuItem::with_id(app, ID_KTALK, "Боты на встречи…", true, None::<&str>)?;
  let settings = MenuItem::with_id(app, ID_SETTINGS, "Настройки…", true, None::<&str>)?;
  let quit = MenuItem::with_id(app, ID_QUIT, "Выход", true, None::<&str>)?;

  let menu = Menu::with_items(
    app,
    &[
      &start,
      &pause,
      &resume,
      &stop,
      &sep1,
      &folder,
      &resummary,
      &retranscribe,
      &reprompt,
      &sep_devices,
      &mic_sub,
      &loop_sub,
      &sep2,
      &ktalk,
      &settings,
      &quit,
    ],
  )?;
  Ok((menu, mic_choices, loop_choices))
}

/// Повторное перечисление устройств в фоне (не блокировать ПКМ по трею).
pub fn refresh_tray_device_menu(app: &AppHandle) {
  refresh_tray_menu(app, true);
}

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
  app.manage(TrayState::new());

  let cfg = app
    .try_state::<AppState>()
    .map(|s| s.config())
    .unwrap_or_default();
  let flags = menu_flags_from_state(MeetingState::Idle, false);
  let devices: Vec<mr_audio::AudioDevice> = Vec::new();
  let (menu, mic_choices, loop_choices) = assemble_tray_menu(
    app,
    &devices,
    cfg.audio.devices.microphone_id.as_deref(),
    cfg.audio.devices.loopback_id.as_deref(),
    flags,
  )?;

  let base = app.default_window_icon().ok_or_else(|| {
    tauri::Error::from(std::io::Error::new(
      std::io::ErrorKind::NotFound,
      "window icon missing in bundle",
    ))
  })?;
  let idle = image_to_static(base);
  let recording = icon_with_recording_dot(&idle);

  if let Some(tray_state) = app.try_state::<TrayState>() {
    *tray_state.idle_icon.lock().unwrap() = Some(idle.clone());
    *tray_state.recording_icon.lock().unwrap() = Some(recording.clone());
  }

  let tray = TrayIconBuilder::new()
    .icon(idle.clone())
    .menu(&menu)
    .tooltip("Meeting Recorder")
    .on_menu_event(|app, event| handle_tray_menu(app, event.id.as_ref()))
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        let app = tray.app_handle();
        if let Some(state) = app.try_state::<AppState>() {
          state.show_settings(app);
        }
      }
    })
    .build(app)?;

  if let Some(tray_state) = app.try_state::<TrayState>() {
    *tray_state.icon.lock().unwrap() = Some(tray);
    *tray_state.mic_menu.lock().unwrap() = mic_choices;
    *tray_state.loopback_menu.lock().unwrap() = loop_choices;
  }

  tracing::info!(
    target: "UI",
    branch = "tray_ok",
    "[UI][tray][BLOCK_TRAY_OK] tray menu created"
  );
  let app_bg = app.clone();
  std::thread::spawn(move || {
    std::thread::sleep(std::time::Duration::from_millis(200));
    refresh_tray_device_menu(&app_bg);
  });
  Ok(())
}

/// Текст подсказки tray по ответу /health (обработка после записи с процентом).
fn processing_tooltip(health: &serde_json::Value) -> Option<String> {
  let p = health.get("processing")?.as_object()?;
  let stage = match p.get("stage")?.as_str()? {
    "finalizing" => "Сохранение аудио",
    "transcribing" => "Транскрибация",
    "summarizing" => "Создание summary",
    _ => return None,
  };
  let pct = p.get("progress").and_then(|v| v.as_u64()).unwrap_or(0);
  let queued = p.get("queued").and_then(|v| v.as_u64()).unwrap_or(0);
  let tail = if queued > 0 { format!(" (+{queued} в очереди)") } else { String::new() };
  Some(format!("{stage} {pct}%{tail} — Meeting Recorder"))
}

/// START_FUNCTION_spawn_tray_status_loop
/// Раз в 2 с синхронизирует иконку/подсказку трея с /health (один HTTP-клиент на весь цикл).
pub fn spawn_tray_status_loop(app: AppHandle) {
  std::thread::spawn(move || {
    let mut silent_ticks: u32 = 0;
    let mut ticks: u64 = 0;
    let mut last_state = MeetingState::Idle;
    let mut last_tooltip: Option<String> = None;
    let mut client = app.try_state::<AppState>().map(|s| ApiClient::from_config(&s.config()));
    loop {
      std::thread::sleep(std::time::Duration::from_secs(2));
      ticks += 1;
      // Устройства — раз в 5 минут (меню также обновляется при смене устройства пользователем).
      if ticks.is_multiple_of(150) {
        refresh_tray_menu(&app, true);
        client = app.try_state::<AppState>().map(|s| ApiClient::from_config(&s.config()));
      }
      let Some(api) = client.as_ref() else { continue };
      let health = api.health().ok();
      let meeting_state = health
        .as_ref()
        .and_then(|v| v.get("state").and_then(|s| s.as_str()).map(parse_meeting_state_from_health))
        .unwrap_or(MeetingState::Idle);
      if meeting_state != last_state {
        last_state = meeting_state;
        refresh_tray_menu(&app, false);
      }
      let recording = matches!(meeting_state, MeetingState::Recording | MeetingState::Paused);
      set_tray_recording(&app, recording);
      // START_BLOCK_TRAY_PROGRESS_TOOLTIP
      if !recording {
        let tip = health.as_ref().and_then(processing_tooltip);
        if tip != last_tooltip {
          if let Some(tray_state) = app.try_state::<TrayState>() {
            if let Some(tray) = tray_state.icon.lock().unwrap().as_ref() {
              let _ = tray.set_tooltip(Some(tip.as_deref().unwrap_or("Meeting Recorder")));
            }
          }
          last_tooltip = tip;
        }
      } else {
        last_tooltip = None;
      }
      // END_BLOCK_TRAY_PROGRESS_TOOLTIP

      if recording && mr_audio::capture_session_active() {
        if mr_audio::last_mic_level() < 0.000_1 {
          silent_ticks = silent_ticks.saturating_add(1);
        } else {
          silent_ticks = 0;
        }
        // ~10 с цифровой тишины с микрофона — почти наверняка не то устройство или он выключен.
        if silent_ticks == 5 && !SILENT_MIC_WARNED.swap(true, Ordering::SeqCst) {
          notify::show_warning(
            "Запись идёт, но с микрофона не поступает звук.

             Проверьте, не выключен ли микрофон, или выберите другой в трее: ПКМ → «Микрофон».
             Остановите запись и начните снова после смены устройства.",
          );
          tracing::warn!(
            target: "UI",
            branch = "silent_mic_warn",
            "[UI][tray][BLOCK_SILENT_MIC_WARN] recording with no mic signal"
          );
        }
      } else {
        silent_ticks = 0;
        SILENT_MIC_WARNED.store(false, Ordering::SeqCst);
      }
    }
  });
}
/// END_FUNCTION_spawn_tray_status_loop

pub fn api_recording_active(app: &AppHandle) -> bool {
  if mr_audio::capture_session_active() {
    return true;
  }
  matches!(
    health_sync(app).0,
    MeetingState::Recording | MeetingState::Paused
  )
}

pub fn set_tray_recording(app: &AppHandle, recording: bool) {
  let prev = TRAY_RECORDING.swap(recording, Ordering::SeqCst);
  if prev == recording {
    return;
  }
  let Some(tray_state) = app.try_state::<TrayState>() else {
    return;
  };
  let tray = tray_state.icon.lock().unwrap().clone();
  let Some(tray) = tray else {
    return;
  };
  let idle = tray_state.idle_icon.lock().unwrap().clone();
  let rec = tray_state.recording_icon.lock().unwrap().clone();
  if recording {
    if let Some(icon) = rec {
      let _ = tray.set_icon(Some(icon));
    }
    let _ = tray.set_tooltip(Some("● Идёт запись — Meeting Recorder"));
    tracing::info!(
      target: "UI",
      branch = "tray_recording_on",
      "[UI][tray][BLOCK_TRAY_RECORDING_ON] tray shows recording state"
    );
  } else {
    if let Some(icon) = idle {
      let _ = tray.set_icon(Some(icon));
    }
    let _ = tray.set_tooltip(Some("Meeting Recorder"));
    tracing::info!(
      target: "UI",
      branch = "tray_recording_off",
      "[UI][tray][BLOCK_TRAY_RECORDING_OFF] tray idle state"
    );
  }
}

fn image_to_static(base: &Image<'_>) -> Image<'static> {
  let rgba = base.rgba().to_vec();
  Image::new_owned(rgba, base.width(), base.height())
}

fn icon_with_recording_dot(base: &Image<'_>) -> Image<'static> {
  let mut rgba = base.rgba().to_vec();
  let w = base.width() as usize;
  let h = base.height() as usize;
  if w > 0 && h > 0 {
    let cx = w * 3 / 4;
    let cy = h * 3 / 4;
    let r = (w.min(h) / 5).max(2);
    let r2 = (r * r) as i32;
    for y in 0..h {
      for x in 0..w {
        let dx = x as i32 - cx as i32;
        let dy = y as i32 - cy as i32;
        if dx * dx + dy * dy <= r2 {
          let i = (y * w + x) * 4;
          if i + 3 < rgba.len() {
            rgba[i] = 230;
            rgba[i + 1] = 40;
            rgba[i + 2] = 40;
            rgba[i + 3] = 255;
          }
        }
      }
    }
  }
  Image::new_owned(rgba, base.width(), base.height())
}

fn meeting_id_for_tray_action(state: &AppState, client: &ApiClient) -> Option<uuid::Uuid> {
  if let Some(id) = *state.active_meeting_id.lock().unwrap() {
    return Some(id);
  }
  client.latest_meeting_id().ok().flatten()
}

fn tray_action_start(app: &AppHandle) {
  let Some(state) = app.try_state::<AppState>() else {
    return;
  };
  let cfg = state.config();
  if let Err(msg) = crate::commands::require_loopback_preflight(&cfg.audio) {
    let app = app.clone();
    let _ = app.run_on_main_thread(move || notify::show_warning(&msg));
    tracing::warn!(
      branch = "preflight_blocked",
      "[UI][tray][BLOCK_PREFLIGHT_LOOPBACK_FAIL] recording blocked"
    );
    return;
  }
  let client = ApiClient::from_config(&cfg);
  match client.record_start(None) {
    Ok(id) => {
      *state.active_meeting_id.lock().unwrap() = Some(id);
      set_tray_recording(app, true);
      refresh_tray_menu(app, false);
      tracing::info!("[UI][tray][BLOCK_RECORD_START] recording started");
    }
    Err(e) => {
      tracing::warn!(error = %e, "[UI][tray][BLOCK_RECORD_START_FAIL] start failed");
    }
  }
}

fn tray_action_stop(app: &AppHandle) {
  let Some(state) = app.try_state::<AppState>() else {
    return;
  };
  let client = ApiClient::from_config(&state.config());
  set_tray_recording(app, false);
  refresh_tray_menu(app, false);
  match client.record_stop() {
    Ok(id) => {
      *state.active_meeting_id.lock().unwrap() = Some(id);
      tracing::info!(meeting_id = %id, "[UI][tray][BLOCK_RECORD_STOP] recording stop accepted");
    }
    Err(e) => {
      tracing::warn!(error = %e, "[UI][tray][BLOCK_RECORD_STOP_FAIL] stop failed");
    }
  }
  refresh_tray_menu(app, false);
}

fn handle_tray_menu(app: &AppHandle, id: &str) {
  let Some(state) = app.try_state::<AppState>() else {
    return;
  };
  match id {
    ID_START => {
      let (ms, has) = health_sync(app);
      if !menu_flags_from_state(ms, has).start {
        tracing::warn!(
          state = ms.as_api_str(),
          branch = "action_disabled",
          "[UI][tray][BLOCK_TRAY_ACTION_DISABLED] start disabled"
        );
        return;
      }
      tracing::info!(branch = "action_queued", "[UI][tray][BLOCK_TRAY_ACTION_QUEUED] action=start");
      let app = app.clone();
      std::thread::spawn(move || tray_action_start(&app));
    }
    ID_PAUSE => {
      tracing::info!(branch = "action_queued", "[UI][tray][BLOCK_TRAY_ACTION_QUEUED] action=pause");
      let app = app.clone();
      std::thread::spawn(move || {
        let client = ApiClient::from_config(
          &app.try_state::<AppState>().map(|s| s.config()).unwrap_or_default(),
        );
        let _ = client.record_pause();
        refresh_tray_menu(&app, false);
      });
    }
    ID_RESUME => {
      tracing::info!(branch = "action_queued", "[UI][tray][BLOCK_TRAY_ACTION_QUEUED] action=resume");
      let app = app.clone();
      std::thread::spawn(move || {
        let client = ApiClient::from_config(
          &app.try_state::<AppState>().map(|s| s.config()).unwrap_or_default(),
        );
        let _ = client.record_resume();
        refresh_tray_menu(&app, false);
      });
    }
    ID_STOP => {
      tracing::info!(branch = "action_queued", "[UI][tray][BLOCK_TRAY_ACTION_QUEUED] action=stop");
      let app = app.clone();
      std::thread::spawn(move || tray_action_stop(&app));
    }
    ID_FOLDER => {
      let path = state.meetings_dir_path();
      let _ = std::fs::create_dir_all(&path);
      let _ = app
        .opener()
        .open_path(path.display().to_string(), None::<&str>);
    }
    ID_RESUMMARY => {
      let app = app.clone();
      std::thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
          return;
        };
        let client = ApiClient::from_config(&state.config());
        if let Some(id) = meeting_id_for_tray_action(state.inner(), &client) {
          match client.summarize_meeting(id) {
            Ok(()) => tracing::info!(
              meeting_id = %id,
              "[UI][tray][BLOCK_SUMMARIZE] summarize accepted"
            ),
            Err(e) => tracing::warn!(error = %e, "[UI][tray][BLOCK_SUMMARIZE_FAIL] summarize failed"),
          }
        } else {
          tracing::warn!("[UI][tray][BLOCK_SUMMARIZE_FAIL] no meeting for summary");
        }
      });
    }
    ID_RETRANSCRIBE => {
      let app = app.clone();
      std::thread::spawn(move || {
        let Some(state) = app.try_state::<AppState>() else {
          return;
        };
        let client = ApiClient::from_config(&state.config());
        if let Some(id) = meeting_id_for_tray_action(state.inner(), &client) {
          match client.retranscribe_meeting(id) {
            Ok(()) => tracing::info!(
              meeting_id = %id,
              "[UI][tray][BLOCK_RETRANSCRIBE] retranscribe accepted"
            ),
            Err(e) => tracing::warn!(error = %e, "[UI][tray][BLOCK_RETRANSCRIBE_FAIL] failed"),
          }
        } else {
          tracing::warn!("[UI][tray][BLOCK_RETRANSCRIBE_FAIL] no meeting selected");
        }
        refresh_tray_menu(&app, false);
      });
    }
    ID_REPROMPT => {
      state.show_overlay(app);
      *state.snooze_pending.lock().unwrap() = false;
      tracing::info!("[UI][tray][BLOCK_REPROMPT] overlay shown after snooze");
    }
    ID_MIC_DEFAULT => set_tray_microphone(app, None),
    ID_LOOPBACK_DEFAULT => set_tray_loopback(app, None),
    ID_KTALK => {
      if let Some(w) = app.get_webview_window("ktalk") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        tracing::info!(target: "UI", branch = "ktalk_panel_show", "[UI][tray][BLOCK_KTALK_PANEL] bot panel shown");
      }
    }
    ID_SETTINGS => state.show_settings(app),
    ID_QUIT => {
      tracing::info!("[UI][tray][BLOCK_QUIT] exit requested");
      crate::shutdown::graceful_shutdown(app);
      app.exit(0);
    }
    _ if id.starts_with(ID_MIC_PREFIX) => {
      if let Some(tray_state) = app.try_state::<TrayState>() {
        let choices = tray_state.mic_menu.lock().unwrap();
        if let Some((_, device_id)) = choices.iter().find(|(menu_id, _)| menu_id == id) {
          set_tray_microphone(app, Some(device_id.clone()));
        }
      }
    }
    _ if id.starts_with(ID_LOOPBACK_PREFIX) => {
      if let Some(tray_state) = app.try_state::<TrayState>() {
        let choices = tray_state.loopback_menu.lock().unwrap();
        if let Some((_, device_id)) = choices.iter().find(|(menu_id, _)| menu_id == id) {
          set_tray_loopback(app, Some(device_id.clone()));
        }
      }
    }
    _ => {}
  }
}

fn set_tray_microphone(app: &AppHandle, device_name: Option<String>) {
  let Some(state) = app.try_state::<AppState>() else {
    return;
  };
  let mut cfg = load_config(&state.home).unwrap_or_default();
  cfg.audio.devices.microphone_id = device_name.clone();
  if let Err(e) = save_config(&state.home, &cfg) {
    tracing::warn!(error = %e, "[UI][tray][BLOCK_MIC_SAVE_FAIL] config save failed");
    return;
  }
  let client = ApiClient::from_config(&cfg);
  let mic_value = device_name
    .as_ref()
    .map(|s| serde_json::Value::String(s.clone()))
    .unwrap_or(serde_json::Value::Null);
  let patch = serde_json::json!({
    "audio": { "devices": { "microphone_id": mic_value } }
  });
  if let Err(e) = client.put_config(&patch) {
    tracing::warn!(error = %e, "[UI][tray][BLOCK_MIC_API_FAIL] API config patch failed");
  }
  tracing::info!(
    device = device_name.as_deref().unwrap_or("default"),
    branch = "tray_mic_selected",
    "[UI][tray][BLOCK_MIC_SELECTED] microphone changed from tray"
  );
  refresh_tray_device_menu(app);
}

fn set_tray_loopback(app: &AppHandle, device_id: Option<String>) {
  let Some(state) = app.try_state::<AppState>() else {
    return;
  };
  let mut cfg = load_config(&state.home).unwrap_or_default();
  cfg.audio.devices.loopback_id = device_id.clone();
  if let Err(e) = save_config(&state.home, &cfg) {
    tracing::warn!(error = %e, "[UI][tray][BLOCK_LOOPBACK_SAVE_FAIL] config save failed");
    return;
  }
  let client = ApiClient::from_config(&cfg);
  let loop_value = device_id
    .as_ref()
    .map(|s| serde_json::Value::String(s.clone()))
    .unwrap_or(serde_json::Value::Null);
  let patch = serde_json::json!({
    "audio": { "devices": { "loopback_id": loop_value } }
  });
  if let Err(e) = client.put_config(&patch) {
    tracing::warn!(error = %e, "[UI][tray][BLOCK_LOOPBACK_API_FAIL] API config patch failed");
  }
  tracing::info!(
    device = device_id.as_deref().unwrap_or("auto"),
    branch = "tray_loopback_selected",
    "[UI][tray][BLOCK_LOOPBACK_SELECTED] loopback changed from tray"
  );
  refresh_tray_device_menu(app);
}

/// Показать overlay один раз за сессию детекции; без повторного center/focus.
pub fn show_overlay_window(app: &AppHandle) {
  if let Some(w) = app.get_webview_window("overlay") {
    let already = OVERLAY_VISIBLE.load(Ordering::SeqCst);
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_always_on_top(true);
    if !already {
      let _ = w.center();
      let _ = w.set_focus();
      OVERLAY_VISIBLE.store(true, Ordering::SeqCst);
      tracing::info!(
        target: "UI",
        branch = "overlay_show",
        "[UI][overlay][BLOCK_OVERLAY_SHOW] overlay shown"
      );
    } else {
      tracing::debug!(
        target: "UI",
        branch = "overlay_already_visible",
        "[UI][overlay][BLOCK_OVERLAY_ALREADY] overlay already visible, skip refocus"
      );
    }
  } else {
    tracing::warn!(
      target: "UI",
      branch = "overlay_missing",
      "[UI][overlay][BLOCK_OVERLAY_MISSING] overlay webview window not found"
    );
  }
}

pub fn hide_overlay_window(app: &AppHandle) {
  OVERLAY_VISIBLE.store(false, Ordering::SeqCst);
  if let Some(w) = app.get_webview_window("overlay") {
    let _ = w.hide();
  }
}

/// Закрытие окна «Толк: боты» (крестик) — прячем, не уничтожаем, чтобы можно было открыть снова.
pub fn install_ktalk_close_guard(app: &AppHandle) {
  let Some(w) = app.get_webview_window("ktalk") else {
    return;
  };
  let window = w.clone();
  w.on_window_event(move |event| {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
      api.prevent_close();
      let _ = window.hide();
    }
  });
}

/// Закрытие overlay (крестик) не завершает приложение — только скрывает окно.
pub fn install_overlay_close_guard(app: &AppHandle) {
  let Some(w) = app.get_webview_window("overlay") else {
    tracing::warn!(
      target: "UI",
      branch = "overlay_close_guard_skip",
      "[UI][overlay][BLOCK_OVERLAY_CLOSE_GUARD_SKIP] overlay window missing"
    );
    return;
  };
  let window = w.clone();
  w.on_window_event(move |event| {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
      api.prevent_close();
      OVERLAY_VISIBLE.store(false, Ordering::SeqCst);
      let _ = window.hide();
      tracing::info!(
        target: "UI",
        branch = "overlay_close_hide",
        "[UI][overlay][BLOCK_OVERLAY_CLOSE_HIDE] overlay close → hide only"
      );
    }
  });
}
