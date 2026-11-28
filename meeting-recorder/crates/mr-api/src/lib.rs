//! START_MODULE_CONTRACT
//!   PURPOSE: Localhost REST API :17340 (tech_task §13) поверх CoreOrchestrator и PostProcessQueue.
//!   SCOPE: health, config, meetings (list/get/import/transcribe/retranscribe/summarize), record/*.
//!   DEPENDS: M-CORE, M-CONFIG, M-STORAGE, M-IPC
//!   LINKS: M-API, docs/openapi.yaml, RW-304
//! END_MODULE_CONTRACT
//!
//! START_CHANGE_SUMMARY
//!   Phase-RW: обработчики больше не держат Mutex<CoreOrchestrator> во время STT — тяжёлое уходит
//!   в PostProcessQueue (202 Accepted). Конфиг — из ConfigCache (не читается на каждый запрос).
//!   Блокирующие операции ядра выполняются в spawn_blocking, а не на потоке tokio.
//! END_CHANGE_SUMMARY

mod audio_janitor;
mod cookie_vault;
mod health_cache;
mod ktalk;
mod worker_retry;

use std::sync::{Arc, Mutex};

use axum::{
  extract::{Path, State},
  http::StatusCode,
  response::{IntoResponse, Response},
  routing::{delete, get, post},
  Json, Router,
};
use mr_config::{apply_config_patch, mask_config_for_api, resolve_home, ConfigCache};
use mr_core::{
  recover_incomplete, scan_incomplete, CoreError, CoreOrchestrator, PostJob, PostProcessQueue, QueueOptions,
  RealWorker,
};
use mr_ipc::WorkerClient;
use mr_storage::{MeetingStatus, MeetingStorage};
use serde::Deserialize;
use uuid::Uuid;

use health_cache::SharedHealthCache;

#[derive(Clone)]
pub struct AppState {
  pub core: Arc<Mutex<CoreOrchestrator>>,
  pub home: std::path::PathBuf,
  pub config: Arc<ConfigCache>,
  pub queue: PostProcessQueue,
  pub health_cache: SharedHealthCache,
  pub ktalk_auth: Arc<mr_ktalk::TokenBroker>,
  pub ktalk_rooms: ktalk::RoomRegistry,
  pub ktalk_daemon: ktalk::DaemonHandle,
  /// Куки ВКС из браузера пользователя (для бота): DPAPI на Windows, Identity на Linux (гостевой вход их не использует).
  pub cookie_vault: Arc<cookie_vault::CookieVault>,
}

impl AppState {
  fn storage(&self) -> MeetingStorage {
    MeetingStorage::new(&self.config.get(), &self.home)
  }
}

pub fn router(state: AppState) -> Router {
  Router::new()
    .route("/health", get(health))
    .route("/config", get(get_config).put(put_config))
    .route("/meetings", get(list_meetings))
    .route("/meetings/import", post(import_meeting))
    .route("/meetings/:id", get(get_meeting))
    .route("/meetings/:id/transcribe", post(transcribe_meeting))
    .route("/meetings/:id/retranscribe", post(transcribe_meeting))
    .route("/meetings/:id/summarize", post(summarize_meeting))
    .route("/recovery/incomplete", get(recovery_incomplete))
    .route("/record/start", post(record_start))
    .route("/record/stop", post(record_stop))
    .route("/ktalk/ingest/ws", get(ktalk::ktalk_ingest_ws))
    .route("/ktalk/auth/token", get(ktalk::get_token).put(ktalk::put_token))
    .route("/ktalk/auth/refresh-hint", post(ktalk::refresh_hint))
    .route("/ktalk/bot", post(ktalk::spawn_bot))
    .route("/ktalk/bot/login", post(ktalk::bot_login))
    .route("/ktalk/bots", get(ktalk::list_bots))
    .route("/ktalk/bot/:id", delete(ktalk::stop_bot))
    .route("/auth/cookies/:platform", get(cookie_vault::get_cookies).put(cookie_vault::put_cookies))
    .route("/record/pause", post(record_pause))
    .route("/record/resume", post(record_resume))
    .with_state(state)
}

fn err(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
  (status, Json(serde_json::json!({ "error": code, "message": message.into() }))).into_response()
}

/// Блокирующие вызовы ядра (захват открывает устройства, stop ждёт потоки) — вне потоков tokio.
async fn with_core<T: Send + 'static>(
  state: &AppState,
  f: impl FnOnce(&mut CoreOrchestrator) -> T + Send + 'static,
) -> T {
  let core = Arc::clone(&state.core);
  let cache = Arc::clone(&state.health_cache);
  tokio::task::spawn_blocking(move || {
    let mut guard = core.lock().unwrap_or_else(|e| e.into_inner());
    let out = f(&mut guard);
    health_cache::sync_core(&cache, &guard);
    out
  })
  .await
  .expect("core task panicked")
}

// START_FUNCTION_health
async fn health(State(state): State<AppState>) -> impl IntoResponse {
  if let Ok(core) = state.core.try_lock() {
    health_cache::sync_core(&state.health_cache, &core);
  }
  let snap = state.health_cache.lock().unwrap().snapshot();
  let cfg = state.config.get();
  let processing = state.queue.snapshot();
  let worker = if !cfg.stt.enabled {
    serde_json::json!({ "status": "disabled", "model_loaded": false })
  } else if state.health_cache.lock().unwrap().should_refresh_worker() {
    let api = cfg.api.clone();
    let w = tokio::task::spawn_blocking(move || match WorkerClient::new(&api).health() {
      Ok(h) => serde_json::json!({ "status": h.status, "model_loaded": h.model_loaded.unwrap_or(false) }),
      Err(_) => serde_json::json!({ "status": "unreachable", "model_loaded": false }),
    })
    .await
    .unwrap_or_else(|_| serde_json::json!({ "status": "unreachable", "model_loaded": false }));
    state.health_cache.lock().unwrap().set_worker(w.clone());
    w
  } else {
    snap.worker.clone()
  };
  // Пока запись не идёт, «состояние» — это стадия обработки последней встречи.
  let state_str = match (&snap.active_meeting_id, &processing) {
    (None, Some(p)) => status_str(p.stage).to_string(),
    _ => snap.state_str.clone(),
  };
  Json(serde_json::json!({
    "status": "ok",
    "app": "meeting-recorder",
    "state": state_str,
    "active_meeting_id": snap.active_meeting_id,
    "processing": processing.map(|p| serde_json::json!({
      "meeting_id": p.meeting_id,
      "stage": status_str(p.stage),
      "progress": p.progress,
      "queued": p.queued,
    })),
    "loopback_warning": snap.loopback_warning,
    "worker": worker,
  }))
}
// END_FUNCTION_health

fn status_str(s: MeetingStatus) -> &'static str {
  match s {
    MeetingStatus::Recording => "recording",
    MeetingStatus::Paused => "paused",
    MeetingStatus::Finalizing => "finalizing",
    MeetingStatus::Transcribing => "transcribing",
    MeetingStatus::Summarizing => "summarizing",
    MeetingStatus::Ready => "ready",
    MeetingStatus::Error => "error",
  }
}

async fn get_config(State(state): State<AppState>) -> impl IntoResponse {
  Json(mask_config_for_api(&state.config.get()))
}

async fn put_config(State(state): State<AppState>, Json(patch): Json<serde_json::Value>) -> Response {
  let current = state.config.get();
  match apply_config_patch(&current, &patch).and_then(|updated| state.config.save(&updated)) {
    Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response(),
    Err(e) => err(StatusCode::BAD_REQUEST, "invalid_config", e.to_string()),
  }
}

async fn list_meetings(State(state): State<AppState>) -> impl IntoResponse {
  let index = state.storage().list_index().unwrap_or_default();
  Json(serde_json::json!({ "meetings": index.meetings }))
}

async fn get_meeting(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
  match state.storage().get_meeting(id) {
    Ok((path, meeting)) => (
      StatusCode::OK,
      Json(serde_json::json!({ "meeting": meeting, "paths": { "folder": path } })),
    )
      .into_response(),
    Err(_) => StatusCode::NOT_FOUND.into_response(),
  }
}

async fn recovery_incomplete(State(state): State<AppState>) -> Response {
  match scan_incomplete(&state.storage()) {
    Ok(list) => Json(serde_json::json!({
      "incomplete": list.iter().map(|m| serde_json::json!({
        "id": m.id, "status": status_str(m.status), "folder": m.folder,
      })).collect::<Vec<_>>()
    }))
    .into_response(),
    Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "storage", e.to_string()),
  }
}

#[derive(Deserialize, Default)]
struct StartBody {
  title: Option<String>,
}

// START_FUNCTION_record_start
async fn record_start(State(state): State<AppState>, body: Option<Json<StartBody>>) -> Response {
  let title = body.and_then(|b| b.0.title);
  let result = with_core(&state, move |core| {
    core
      .start_recording(title.as_deref(), "api")
      .map(|id| (id, core.loopback_warning().map(String::from)))
  })
  .await;
  match result {
    Ok((id, warning)) => {
      tracing::info!(target: "API", meeting_id = %id, branch = "record_start_ok",
        "[API][recordStart][BLOCK_RECORD_START_OK] recording started");
      (StatusCode::CREATED, Json(serde_json::json!({ "id": id, "loopback_warning": warning }))).into_response()
    }
    Err(CoreError::AlreadyRecording { active_meeting_id }) => (
      StatusCode::CONFLICT,
      Json(serde_json::json!({ "error": "already_recording", "active_meeting_id": active_meeting_id })),
    )
      .into_response(),
    Err(CoreError::Capture(msg)) => {
      tracing::warn!(target: "API", branch = "record_start_capture_fail",
        "[API][recordStart][BLOCK_RECORD_START_CAPTURE_FAIL] capture failed");
      err(StatusCode::UNPROCESSABLE_ENTITY, "capture_failed", msg)
    }
    Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "start_failed", e.to_string()),
  }
}
// END_FUNCTION_record_start

// START_FUNCTION_record_stop
async fn record_stop(State(state): State<AppState>) -> Response {
  match with_core(&state, |core| core.stop_recording()).await {
    Ok(outcome) => {
      let id = outcome.meeting_id;
      state.queue.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
      tracing::info!(target: "API", meeting_id = %id, branch = "stop_accepted",
        "[API][recordStop][BLOCK_STOP_ACCEPTED] stop accepted, post-processing queued");
      (StatusCode::ACCEPTED, Json(serde_json::json!({ "id": id, "status": "finalizing" }))).into_response()
    }
    Err(e) => err(StatusCode::CONFLICT, "not_recording", e.to_string()),
  }
}
// END_FUNCTION_record_stop

async fn record_pause(State(state): State<AppState>) -> Response {
  match with_core(&state, |core| core.pause_recording()).await {
    Ok(()) => StatusCode::OK.into_response(),
    Err(e) => err(StatusCode::CONFLICT, "not_recording", e.to_string()),
  }
}

async fn record_resume(State(state): State<AppState>) -> Response {
  match with_core(&state, |core| core.resume_recording()).await {
    Ok(()) => StatusCode::OK.into_response(),
    Err(e) => err(StatusCode::CONFLICT, "not_recording", e.to_string()),
  }
}

fn reject_if_recording(state: &AppState, id: Uuid) -> Option<Response> {
  let active = state.health_cache.lock().unwrap().snapshot().active_meeting_id;
  (active == Some(id)).then(|| err(StatusCode::CONFLICT, "recording", "встреча ещё записывается"))
}

async fn transcribe_meeting(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
  if state.storage().get_meeting(id).is_err() {
    return StatusCode::NOT_FOUND.into_response();
  }
  if let Some(r) = reject_if_recording(&state, id) {
    return r;
  }
  state.queue.enqueue(PostJob::Process { meeting_id: id, finalize: false, transcribe: true });
  (StatusCode::ACCEPTED, Json(serde_json::json!({ "id": id, "status": "transcribing" }))).into_response()
}

#[derive(Deserialize, Default)]
struct SummarizeBody {
  template: Option<String>,
}

async fn summarize_meeting(
  State(state): State<AppState>,
  Path(id): Path<Uuid>,
  body: Option<Json<SummarizeBody>>,
) -> Response {
  let (folder, _) = match state.storage().get_meeting(id) {
    Ok(m) => m,
    Err(_) => return StatusCode::NOT_FOUND.into_response(),
  };
  if !state.config.get().llm.enabled {
    return err(StatusCode::BAD_REQUEST, "llm_disabled", "LLM выключен в настройках");
  }
  if !folder.join("transcript/merged.json").is_file() {
    return err(StatusCode::CONFLICT, "no_transcript", "сначала нужна транскрипция");
  }
  let template = body.and_then(|b| b.0.template);
  state.queue.enqueue(PostJob::Summarize { meeting_id: id, template });
  (StatusCode::ACCEPTED, Json(serde_json::json!({ "id": id, "status": "summarizing" }))).into_response()
}

#[derive(Deserialize)]
struct ImportBody {
  path: String,
  title: Option<String>,
}

// START_FUNCTION_import_meeting
/// CLI `transcribe <wav>`: файл становится новой встречей (audio/mic.wav) и уходит в очередь.
async fn import_meeting(State(state): State<AppState>, Json(body): Json<ImportBody>) -> Response {
  let src = std::path::PathBuf::from(&body.path);
  if !src.is_file() {
    return err(StatusCode::BAD_REQUEST, "file_not_found", body.path);
  }
  let cfg = state.config.get();
  match import_audio_file(&state.storage(), &cfg, &src, body.title.as_deref()) {
    Ok(id) => {
      state.queue.enqueue(PostJob::Process { meeting_id: id, finalize: false, transcribe: true });
      (StatusCode::ACCEPTED, Json(serde_json::json!({ "id": id, "status": "transcribing" }))).into_response()
    }
    Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "import_failed", e),
  }
}
// END_FUNCTION_import_meeting

pub fn import_audio_file(
  storage: &MeetingStorage,
  cfg: &mr_config::AppConfig,
  src: &std::path::Path,
  title: Option<&str>,
) -> Result<Uuid, String> {
  let meeting = storage.create_meeting(title, "offline", cfg).map_err(|e| e.to_string())?;
  let (folder, _) = storage.get_meeting(meeting.id).map_err(|e| e.to_string())?;
  let dest = folder.join("audio/mic.wav");
  std::fs::create_dir_all(folder.join("audio")).map_err(|e| e.to_string())?;
  std::fs::copy(src, &dest).map_err(|e| e.to_string())?;
  storage
    .update_status(meeting.id, MeetingStatus::Transcribing)
    .map_err(|e| e.to_string())?;
  Ok(meeting.id)
}

/// Завершение сервиса: убить bot-демон, чтобы не осталось висящего headless Chrome.
pub fn shutdown_ktalk(state: &AppState) {
  ktalk::kill_daemon(&state.ktalk_daemon);
}

// START_FUNCTION_build_state
/// Ядро + очередь обработки; незавершённые встречи прошлых запусков сразу ставятся в очередь.
pub fn build_state(home: Option<&std::path::Path>) -> AppState {
  let home = resolve_home(home);
  let core = CoreOrchestrator::new(Some(&home)).expect("core");
  let config = Arc::new(ConfigCache::new(&home));
  let provider_cfg = Arc::clone(&config);
  let queue = PostProcessQueue::start(
    home.clone(),
    Arc::new(move || provider_cfg.get()),
    Arc::new(RealWorker::new(&home, &config.get())),
    QueueOptions::default(),
  );
  let storage = MeetingStorage::new(&config.get(), &home);
  let recovered = recover_incomplete(&storage, &queue, None);
  if recovered > 0 {
    tracing::info!(target: "API", recovered, branch = "startup_recovery",
      "[API][buildState][BLOCK_STARTUP_RECOVERY] incomplete meetings queued");
  }
  let health_cache = Arc::new(Mutex::new(health_cache::HealthCache::new()));
  health_cache::sync_core(&health_cache, &core);
  audio_janitor::spawn(home.clone(), Arc::clone(&config)); // WAV — только до готовой расшифровки
  // переподключение после перезапуска recorder → та же встреча
  let ktalk_rooms = ktalk::new_room_registry();
  ktalk::restore_rooms(&ktalk_rooms, &home.join(&config.get().storage.meetings_dir), std::time::SystemTime::now());
  worker_retry::spawn(home.clone(), Arc::clone(&config), queue.clone()); // воркер вернулся → перерасшифровать
  let ktalk_auth = Arc::new(mr_ktalk::TokenBroker::new(
    home.join("data").join("ktalk").join("token.enc"),
    mr_ktalk::default_cipher(),
  ));
  let cookie_vault = Arc::new(cookie_vault::CookieVault::new(
    home.join("data").join("auth"),
    mr_ktalk::default_cipher(),
  ));
  AppState {
    core: Arc::new(Mutex::new(core)),
    home,
    config,
    queue,
    health_cache,
    ktalk_auth,
    ktalk_rooms,
    ktalk_daemon: ktalk::new_daemon(),
    cookie_vault,
  }
}
// END_FUNCTION_build_state
