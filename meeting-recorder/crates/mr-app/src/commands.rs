//! START_MODULE_CONTRACT
//!   PURPOSE: Tauri-команды окна настроек и overlay.
//!   SCOPE: конфиг, сервисы, модели, тест микрофона/LLM, preflight; тяжёлые — #[tauri::command(async)].
//!   DEPENDS: M-CONFIG, M-AUDIO, M-IPC
//!   LINKS: M-UI, RW-401
//! END_MODULE_CONTRACT

use std::path::PathBuf;
use std::time::Duration;

use mr_config::{apply_config_patch, load_config, mask_config_for_api, save_config, AppConfig};
use mr_ipc::ensure_worker;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::api_client::ApiClient;
use crate::backend::{self, api_ready};
use crate::models_catalog;
use crate::tray::{hide_overlay_window, set_tray_recording};
use crate::AppState;

#[derive(Serialize)]
pub struct PreflightLoopbackResponse {
  pub ok: bool,
  pub device_name: Option<String>,
  pub reason_code: Option<String>,
  pub message_ru: String,
}

pub(crate) fn require_loopback_preflight(audio: &mr_config::AudioConfig) -> Result<(), String> {
  if std::env::var("MR_SKIP_LOOPBACK_PREFLIGHT").ok().as_deref() == Some("1") {
    return Ok(());
  }
  if std::env::var("MR_AUDIO_MOCK").ok().as_deref() == Some("1")
    || std::env::var("MR_SKIP_AUDIO_CAPTURE").ok().as_deref() == Some("1")
  {
    return Ok(());
  }
  #[cfg(windows)]
  {
    // Микрофон обязателен; без loopback пишем только голос пользователя (с предупреждением).
    let r = mr_audio::preflight(audio);
    match (&r.mic, &r.loopback) {
      (Err(e), _) => {
        tracing::warn!(
          blocked = r.blocked,
          branch = "preflight_fail",
          "[UI][record][BLOCK_PREFLIGHT_MIC_FAIL] microphone preflight blocked start"
        );
        Err(e.clone())
      }
      (Ok(mic), Err(e)) => {
        tracing::warn!(
          mic = %mic,
          branch = "preflight_mic_only",
          "[UI][record][BLOCK_PREFLIGHT_LOOPBACK_FAIL] loopback unavailable, mic only"
        );
        crate::notify::show_warning(&format!("Собеседники не будут записаны: {e}"));
        Ok(())
      }
      (Ok(mic), Ok(sys)) => {
        tracing::info!(
          mic = %mic,
          loopback = %sys,
          branch = "preflight_ok",
          "[UI][record][BLOCK_PREFLIGHT_LOOPBACK_OK] mic and loopback ready before recording"
        );
        Ok(())
      }
    }
  }
  #[cfg(not(windows))]
  {
    let _ = audio;
    Ok(())
  }
}

#[derive(Serialize)]
pub struct ServicesStatus {
  pub api_online: bool,
  pub worker_online: bool,
  pub api_url: String,
  pub worker_url: String,
  pub model_ready: bool,
  pub model_variant: String,
  pub api_error: Option<String>,
  pub worker_error: Option<String>,
}

fn resolve_models_dir(state: &AppState, cfg: &AppConfig) -> PathBuf {
  if std::path::Path::new(&cfg.storage.models_dir).is_absolute() {
    PathBuf::from(&cfg.storage.models_dir)
  } else {
    state
      .home
      .join(cfg.storage.models_dir.trim_start_matches("./"))
  }
}

#[tauri::command]
pub fn get_config_cmd(state: State<'_, AppState>) -> Result<Value, String> {
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let has_api_key = !cfg.llm.api_key.is_empty();
  let masked = mask_config_for_api(&cfg);
  let mut val = serde_json::to_value(masked).map_err(|e| e.to_string())?;
  if let Some(llm) = val.get_mut("llm").and_then(|v| v.as_object_mut()) {
    llm.insert("has_api_key".into(), serde_json::json!(has_api_key));
  }
  Ok(val)
}

/// Убирает пустой api_key из patch, чтобы не затирать сохранённый ключ.
fn strip_empty_api_key_patch(patch: &mut Value) {
  if let Some(llm) = patch.get_mut("llm").and_then(|v| v.as_object_mut()) {
    if let Some(key) = llm.get("api_key").and_then(|v| v.as_str()) {
      if key.trim().is_empty() || key == "***" {
        llm.remove("api_key");
      }
    }
  }
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn save_config_cmd(state: State<'_, AppState>, mut patch: Value) -> Result<(), String> {
  strip_empty_api_key_patch(&mut patch);
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let updated = apply_config_patch(&cfg, &patch).map_err(|e| e.to_string())?;
  save_config(&state.home, &updated).map_err(|e| e.to_string())?;
  if api_ready(&state.home) {
    let client = ApiClient::from_config(&updated);
    if let Err(e) = client.put_config(&patch) {
      tracing::warn!(
        error = %e,
        "[UI][saveConfig][BLOCK_API_SYNC_FAIL] API sync skipped"
      );
    }
  }
  Ok(())
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn get_services_status_cmd(state: State<'_, AppState>) -> Result<ServicesStatus, String> {
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let api_url = format!("http://{}:{}", cfg.api.host, cfg.api.port);
  let worker_url = format!("http://127.0.0.1:{}/health", cfg.api.open_worker_port);

  let mut api_online = false;
  let mut api_error = None;
  match reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(3))
    .build()
  {
    Ok(client) => match client.get(format!("{api_url}/health")).send() {
      Ok(r) if r.status().is_success() => api_online = true,
      Ok(r) => api_error = Some(format!("API ответил {}", r.status())),
      Err(e) => api_error = Some(e.to_string()),
    },
    Err(e) => api_error = Some(e.to_string()),
  }

  let mut worker_online = false;
  let mut worker_error = None;
  let mut model_ready = false;
  match reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(3))
    .build()
  {
    Ok(client) => match client.get(&worker_url).send() {
      Ok(r) if r.status().is_success() => {
        worker_online = true;
        if let Ok(body) = r.json::<serde_json::Value>() {
          model_ready = body.get("model_loaded").and_then(|v| v.as_bool()).unwrap_or(false);
        }
      }
      Ok(r) => worker_error = Some(format!("Worker ответил {}", r.status())),
      Err(e) => worker_error = Some(e.to_string()),
    },
    Err(e) => worker_error = Some(e.to_string()),
  }

  Ok(ServicesStatus {
    api_online,
    worker_online,
    api_url,
    worker_url: format!("http://127.0.0.1:{}", cfg.api.open_worker_port),
    model_ready,
    model_variant: cfg.stt.model_variant.clone(),
    api_error,
    worker_error,
  })
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn ensure_services_cmd(state: State<'_, AppState>) -> Result<ServicesStatus, String> {
  backend::wait_for_api(&state.home, 15_000);
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  ensure_worker(&state.home, &cfg.api).map_err(|e| {
    format!(
      "Не удалось запустить Python worker на порту {}. \
       Убедитесь, что установлен Python и зависимости: pip install -r python-worker/requirements.txt. \
       Детали: {e}",
      cfg.api.open_worker_port
    )
  })?;
  get_services_status_cmd(state)
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn get_download_progress_cmd(
  state: State<'_, AppState>,
  variant: String,
) -> Result<Value, String> {
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let models_dir = resolve_models_dir(&state, &cfg);
  let url = format!(
    "http://127.0.0.1:{}/download_model/progress?variant={}&models_dir={}",
    cfg.api.open_worker_port,
    urlencoding::encode(&variant),
    urlencoding::encode(&models_dir.to_string_lossy())
  );
  let client = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(5))
    .build()
    .map_err(|e| e.to_string())?;
  match client.get(&url).send() {
    Ok(r) if r.status().is_success() => r.json().map_err(|e| e.to_string()),
    Ok(r) => Err(format!("progress status {}", r.status())),
    Err(e) => Err(format!(
      "Worker недоступен ({}). Нажмите «Проверить службы».",
      e
    )),
  }
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn test_microphone_cmd(
  state: State<'_, AppState>,
) -> Result<mr_audio::mic_self_test::MicSelfTestResult, String> {
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let dir = mr_audio::mic_self_test::default_test_dir(&state.home);
  Ok(mr_audio::mic_self_test::run(
    &cfg.audio,
    &dir,
    Duration::from_secs(4),
  ))
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn play_mic_test_wav_cmd(path: String) -> Result<(), String> {
  mr_audio::mic_self_test::play_wav(std::path::Path::new(&path))
}

#[tauri::command]
pub fn open_mic_test_folder_cmd(state: State<'_, AppState>, app: AppHandle) -> Result<(), String> {
  let dir = mr_audio::mic_self_test::default_test_dir(&state.home);
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  app
    .opener()
    .open_path(dir.display().to_string(), None::<&str>)
    .map_err(|e| e.to_string())
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn list_audio_devices_cmd() -> Vec<String> {
  mr_audio::list_devices()
    .iter()
    .map(|d| {
      let kind = match d.kind {
        mr_audio::DeviceKind::Microphone => "микрофон",
        mr_audio::DeviceKind::Loopback => "система",
      };
      format!("{} ({kind})", d.name)
    })
    .collect()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LlmTestParams {
  pub base_url: Option<String>,
  pub api_key: Option<String>,
  pub model: Option<String>,
  pub proxy_url: Option<String>,
  pub tls: Option<Value>,
}

fn merge_llm_overrides(cfg: &AppConfig, params: &LlmTestParams) -> Value {
  let mut api_key = cfg.llm.api_key.clone();
  if let Some(k) = &params.api_key {
    let t = k.trim();
    if !t.is_empty() && t != "***" {
      api_key = t.to_string();
    }
  }
  let base_url = params
    .base_url
    .as_deref()
    .filter(|s| !s.trim().is_empty())
    .unwrap_or(cfg.llm.base_url.as_str())
    .to_string();
  let model = params
    .model
    .as_deref()
    .filter(|s| !s.trim().is_empty())
    .unwrap_or(cfg.llm.model.as_str())
    .to_string();
  let proxy_url = params.proxy_url.clone().or(cfg.llm.proxy_url.clone());
  let tls = params.tls.clone().unwrap_or_else(|| {
    serde_json::to_value(&cfg.llm.tls).unwrap_or(serde_json::json!({}))
  });
  serde_json::json!({
    "base_url": base_url,
    "api_key": api_key,
    "model": model,
    "proxy_url": proxy_url,
    "tls": tls,
    "streaming": false,
    "max_tokens": 64,
    "timeout_sec": cfg.llm.timeout_sec,
  })
}

fn worker_error_detail(resp: reqwest::blocking::Response) -> String {
  let status = resp.status();
  let text = resp.text().unwrap_or_default();
  if let Ok(v) = serde_json::from_str::<Value>(&text) {
    if let Some(d) = v.get("detail").and_then(|x| x.as_str()) {
      return d.to_string();
    }
  }
  if text.is_empty() {
    format!("HTTP {status}")
  } else {
    format!("HTTP {status}: {}", text.chars().take(400).collect::<String>())
  }
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn test_llm_cmd(
  state: State<'_, AppState>,
  params: Option<LlmTestParams>,
) -> Result<String, String> {
  let cfg = state.config();
  let p = params.unwrap_or_default();
  let overrides = merge_llm_overrides(&cfg, &p);
  if overrides
    .get("api_key")
    .and_then(|v| v.as_str())
    .map(|s| s.trim().is_empty())
    .unwrap_or(true)
  {
    return Err(
      "Укажите API-ключ (токен) в настройках LLM и нажмите «Сохранить», либо введите ключ перед проверкой."
        .into(),
    );
  }
  if overrides
    .get("base_url")
    .and_then(|v| v.as_str())
    .map(|s| s.trim().is_empty())
    .unwrap_or(true)
  {
    return Err("Укажите Base URL провайдера LLM.".into());
  }
  ensure_worker(&state.home, &cfg.api).map_err(|e| e.to_string())?;
  let url = format!("http://127.0.0.1:{}/llm/test", cfg.api.open_worker_port);
  let body = serde_json::json!({ "llm_overrides": overrides });
  let resp = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(120))
    .build()
    .map_err(|e| e.to_string())?
    .post(&url)
    .json(&body)
    .send()
    .map_err(|e| format!("Worker ({url}): {e}"))?;
  if !resp.status().is_success() {
    return Err(worker_error_detail(resp));
  }
  let data: serde_json::Value = resp.json().map_err(|e| e.to_string())?;
  let sample = data
    .get("sample")
    .and_then(|v| v.as_str())
    .unwrap_or("ok");
  Ok(format!(
    "Соединение установлено. Ответ модели: {}",
    &sample[..sample.len().min(120)]
  ))
}

#[tauri::command]
pub fn install_llm_ca_cert_cmd(state: State<'_, AppState>, pem_content: String) -> Result<String, String> {
  let trimmed = pem_content.trim();
  if trimmed.is_empty() {
    return Err("Файл сертификата пуст.".into());
  }
  if !trimmed.contains("BEGIN CERTIFICATE") {
    return Err("Ожидается PEM (-----BEGIN CERTIFICATE-----).".into());
  }
  let dir = state.home.join("data").join("certs");
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  let path = dir.join("llm-ca.pem");
  std::fs::write(&path, trimmed.as_bytes()).map_err(|e| e.to_string())?;
  Ok(path.to_string_lossy().into_owned())
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn list_models_status_cmd(state: State<'_, AppState>) -> Result<Value, String> {
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let models_dir = resolve_models_dir(&state, &cfg);
  let _ = std::fs::create_dir_all(&models_dir);
  Ok(models_catalog::list_variants_status(&models_dir))
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn download_model_cmd(state: State<'_, AppState>, variant: String) -> Result<String, String> {
  if !models_catalog::valid_variant(&variant) {
    return Err(format!("неизвестный вариант модели: {variant}"));
  }
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let models_dir = resolve_models_dir(&state, &cfg);
  std::fs::create_dir_all(&models_dir).map_err(|e| e.to_string())?;

  if models_catalog::is_variant_ready_on_disk(&models_dir, &variant) {
    return Ok(format!(
      "Модель «{variant}» уже скачана и готова. Выберите её в «Модель для распознавания» выше и нажмите «Сохранить»."
    ));
  }

  backend::wait_for_api(&state.home, 15_000);
  if !api_ready(&state.home) {
    return Err(
      "Локальный API (порт 17340) не запущен. Перезапустите Meeting Recorder из трея."
        .into(),
    );
  }
  ensure_worker(&state.home, &cfg.api).map_err(|e| {
    format!(
      "Не удалось запустить Python worker (порт {}): {e}\n\
       Проверьте: Python установлен, выполнено pip install -r python-worker/requirements.txt",
      cfg.api.open_worker_port
    )
  })?;
  mr_ipc::wait_for_worker_healthy(&cfg.api, 20_000).map_err(|e| e.to_string())?;
  let url = format!(
    "http://127.0.0.1:{}/download_model",
    cfg.api.open_worker_port
  );
  let body = serde_json::json!({
    "variant": variant,
    "models_dir": models_dir.to_string_lossy(),
  });

  let client = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(30))
    .connect_timeout(Duration::from_secs(10))
    .build()
    .map_err(|e| e.to_string())?;
  let resp = client
    .post(&url)
    .json(&body)
    .send()
    .map_err(|e| format!("Не удалось связаться с worker ({url}): {e}"))?;

  if resp.status().is_success() {
    let data: serde_json::Value = resp.json().map_err(|e| e.to_string())?;
    let msg = data
      .get("message")
      .and_then(|v| v.as_str())
      .unwrap_or("Загрузка запущена.");
    let status = data.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if status == "ready" {
      Ok("Модель уже скачана и готова к использованию.".into())
    } else {
      Ok(msg.to_string())
    }
  } else {
    Err(worker_error_detail(resp))
  }
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn cancel_download_model_cmd(state: State<'_, AppState>, variant: String) -> Result<String, String> {
  if !models_catalog::valid_variant(&variant) {
    return Err(format!("неизвестный вариант модели: {variant}"));
  }
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let models_dir = resolve_models_dir(&state, &cfg);
  models_catalog::write_progress_cancelled(&models_dir, &variant);

  let url = format!(
    "http://127.0.0.1:{}/download_model/cancel?variant={}&models_dir={}",
    cfg.api.open_worker_port,
    urlencoding::encode(&variant),
    urlencoding::encode(&models_dir.to_string_lossy())
  );
  let client = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(10))
    .build()
    .map_err(|e| e.to_string())?;

  let worker_ok = if let Ok(resp) = client.post(&url).send() {
    if resp.status().is_success() {
      true
    } else if resp.status() == reqwest::StatusCode::NOT_FOUND {
      tracing::info!(
        target: "UI",
        branch = "cancel_restart_worker",
        "[UI][cancelDownload][BLOCK_CANCEL_LEGACY] old worker, restarting"
      );
      mr_ipc::stop_worker(&state.home, &cfg.api);
      ensure_worker(&state.home, &cfg.api).map_err(|e| e.to_string())?;
      false
    } else {
      return Err(worker_error_detail(resp));
    }
  } else {
    mr_ipc::stop_worker(&state.home, &cfg.api);
    ensure_worker(&state.home, &cfg.api).ok();
    false
  };

  Ok(if worker_ok {
    "Загрузка отменяется…".into()
  } else {
    "Загрузка прервана (перезапущен worker).".into()
  })
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn delete_model_cmd(state: State<'_, AppState>, variant: String) -> Result<String, String> {
  if !models_catalog::valid_variant(&variant) {
    return Err(format!("неизвестный вариант модели: {variant}"));
  }
  let cfg = load_config(&state.home).map_err(|e| e.to_string())?;
  let models_dir = resolve_models_dir(&state, &cfg);

  models_catalog::delete_variant_dir(&models_dir, &variant)?;

  let url = format!(
    "http://127.0.0.1:{}/download_model?variant={}&models_dir={}",
    cfg.api.open_worker_port,
    urlencoding::encode(&variant),
    urlencoding::encode(&models_dir.to_string_lossy())
  );
  if let Ok(client) = reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(30))
    .build()
  {
    if let Ok(resp) = client.delete(&url).send() {
      if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
        tracing::warn!(
          status = %resp.status(),
          "[UI][deleteModel][BLOCK_WORKER_DELETE_WARN] worker delete failed, disk already cleared"
        );
      }
    }
  }

  Ok("Модель удалена с диска.".into())
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn preflight_loopback_cmd(state: State<'_, AppState>) -> PreflightLoopbackResponse {
  let cfg = state.config();
  #[cfg(windows)]
  {
    let r = mr_audio::preflight_loopback(&cfg.audio);
    PreflightLoopbackResponse {
      ok: r.ok,
      device_name: r.device_name,
      reason_code: r.reason_code,
      message_ru: r.message_ru,
    }
  }
  #[cfg(not(windows))]
  {
    PreflightLoopbackResponse {
      ok: true,
      device_name: None,
      reason_code: None,
      message_ru: "Loopback не требуется на этой платформе.".into(),
    }
  }
}

// Сеть/устройства: не на UI-потоке (раньше блокировал окно до 120 с).
#[tauri::command(async)]
pub fn overlay_start_recording(state: State<'_, AppState>) -> Result<(), String> {
  let cfg = state.config();
  require_loopback_preflight(&cfg.audio)?;
  let client = ApiClient::from_config(&cfg);
  let id = client.record_start(Some("Авто-детекция"))?;
  *state.active_meeting_id.lock().unwrap() = Some(id);
  if let Some(app) = state.app_handle.lock().unwrap().clone() {
    hide_overlay_window(&app);
    set_tray_recording(&app, true);
  }
  Ok(())
}

#[tauri::command]
pub fn open_templates_dir_cmd(state: State<'_, AppState>, app: AppHandle) -> Result<(), String> {
  let cfg = state.config();
  let rel = cfg.storage.templates_dir.trim_start_matches("./");
  let path = if std::path::Path::new(rel).is_absolute() {
    std::path::PathBuf::from(rel)
  } else {
    state.home.join(rel)
  };
  std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
  app
    .opener()
    .open_path(path.display().to_string(), None::<&str>)
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn overlay_snooze(state: State<'_, AppState>) -> Result<(), String> {
  *state.snooze_pending.lock().unwrap() = true;
  if let Some(app) = state.app_handle.lock().unwrap().clone() {
    hide_overlay_window(&app);
  }
  tracing::info!(
    target: "UI",
    branch = "snooze",
    "[UI][overlay][BLOCK_SNOOZE] user chose not now"
  );
  Ok(())
}

#[tauri::command]
pub fn show_settings_cmd(app: AppHandle) -> Result<(), String> {
  if let Some(state) = app.try_state::<AppState>() {
    state.show_settings(&app);
  }
  Ok(())
}

#[tauri::command]
pub fn get_api_base(state: State<'_, AppState>) -> Result<String, String> {
  let cfg = state.config();
  Ok(format!("http://{}:{}", cfg.api.host, cfg.api.port))
}
