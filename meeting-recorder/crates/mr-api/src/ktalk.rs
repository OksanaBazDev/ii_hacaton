//! START_MODULE_CONTRACT
//!   PURPOSE: Проводка ingest (mr-ktalk) в ядро: создать встречу, записать sidecar участников, enqueue (P9-902).
//!   SCOPE: KtalkHost (IngestHost), построение из AppState, WS-хендлер /ktalk/ingest/ws.
//!   DEPENDS: M-KT-INGEST, M-STORAGE, M-CORE (PostProcessQueue), M-CONFIG
//!   LINKS: M-KT-INGEST, V-M-KT-INGEST, docs/ktalk-design-detail.xml#PROTO-INGEST
//! END_MODULE_CONTRACT
//!
//! START_CHANGE_SUMMARY
//!   Linux/Docker: bot-демон может быть внешним (MR_KTALK_DAEMON_EXTERNAL=1, MR_KTALK_DAEMON_URL) —
//!   recorder его не спавнит, а проксирует control-HTTP в контейнер bot. Дочернему демону
//!   пробрасываются MR_/KTALK_/CHROME_/AVATAR_ env (гостевой код Dion, адрес ingest, профиль).
//! END_CHANGE_SUMMARY

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use mr_config::ConfigCache;
use mr_core::PostJob;
use mr_ktalk::ingest::{HelloMeta, IngestHost, IngestTarget};
use mr_ktalk::{CaptureBundle, Event, Participant, Track, TokenRecord};
use mr_storage::{MeetingStatus, MeetingStorage};
use uuid::Uuid;

use crate::AppState;

/// Окно, в течение которого повторный hello того же room → ТА ЖЕ встреча (переподключение, не новая).
/// Считается от последней активности (hello/закрытие соединения).
const ROOM_TTL: Duration = Duration::from_secs(20 * 60);
/// После ЯВНОГО завершения (bye: вышел/сменил комнату) продолжение возможно только сразу —
/// перезагрузка страницы. Новая встреча в той же постоянной комнате (Dion /event/<логин>) — новая папка.
const ROOM_AFTER_BYE: Duration = Duration::from_secs(60);

/// Комната (room_id) → её встреча и кто её сейчас пишет. Общий на все ws-соединения (в AppState).
pub struct RoomEntry {
    pub meeting: Uuid,
    pub dir: PathBuf,
    /// «Последняя активность» — сдвинута так, что TTL истекает когда надо (см. closed).
    pub last: Instant,
    /// Живые сессии ingest этой комнаты по источнику: расширение главнее бота (бот приглушается).
    pub ext: usize,
    pub bot: usize,
}
pub type RoomRegistry = Arc<Mutex<HashMap<String, RoomEntry>>>;

pub fn new_room_registry() -> RoomRegistry {
    Arc::new(Mutex::new(HashMap::new()))
}

/// Метка в audio/: встреча завершена явным выходом (bye), продолжать её после перезапуска нельзя.
const ENDED_MARK: &str = ".ended";

// START_FUNCTION_restore_rooms
/// После перезапуска recorder (сбой/обновление) реестр комнат пуст, и переподключившееся расширение
/// начало бы новую встречу. Восстанавливаем «комната → встреча» с диска: sidecar audio/ktalk.json
/// хранит room (`meeting_id`), свежесть — по последней дозаписи WAV (в пределах ROOM_TTL).
pub fn restore_rooms(rooms: &RoomRegistry, meetings_dir: &std::path::Path, now: SystemTime) -> usize {
    let Ok(entries) = std::fs::read_dir(meetings_dir) else { return 0 };
    let mut found: HashMap<String, RoomEntry> = HashMap::new();
    for e in entries.flatten() {
        let audio = e.path().join("audio");
        if audio.join(ENDED_MARK).exists() {
            continue;
        }
        let read = |p: PathBuf| {
            std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        };
        let Some(room) = read(audio.join("ktalk.json")).and_then(|v| v["meeting_id"].as_str().map(String::from)) else {
            continue;
        };
        let Some(meeting) = read(e.path().join("meeting.json"))
            .and_then(|v| v["id"].as_str().and_then(|s| Uuid::parse_str(s).ok()))
        else {
            continue;
        };
        let age = std::fs::read_dir(&audio)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|f| f.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("wav")))
            .filter_map(|f| f.metadata().ok()?.modified().ok())
            .filter_map(|t| now.duration_since(t).ok())
            .min();
        let Some(age) = age.filter(|a| *a < ROOM_TTL) else { continue };
        let Some(last) = Instant::now().checked_sub(age) else { continue };
        let newer = found.get(&room).map_or(true, |prev| prev.last < last);
        if newer {
            found.insert(room, RoomEntry { meeting, dir: audio, last, ext: 0, bot: 0 });
        }
    }
    let n = found.len();
    let mut reg = rooms.lock().unwrap();
    for (room, entry) in found {
        tracing::info!(target: "API", room = %room, meeting = %entry.meeting,
            "[KtalkIngest][host][BLOCK_ROOM_RESTORED] комната восстановлена после перезапуска");
        reg.entry(room).or_insert(entry);
    }
    n
}
// END_FUNCTION_restore_rooms

// ───────────────────────── bot-демон (Модель 2): запуск и проксирование ─────────────────────────
// Сервис держит ОДИН bot-демон (clients/ktalk-bot/daemon.js) и проксирует к нему control-HTTP.
// Демон поднимается лениво — при первом запросе отправки бота. Это общий шов: трей и CLI бьют сюда.
//
// Linux/Docker: демон живёт в отдельном контейнере (внешний демон). Recorder его НЕ спавнит и НЕ
// убивает, а только ходит по HTTP (MR_KTALK_DAEMON_URL) и проверяет /health. Внутри одного процесса
// (Windows) поведение прежнее: адрес по умолчанию 127.0.0.1:17342, демон спавнится лениво.

const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:17342";

/// Адрес control-HTTP демона: MR_KTALK_DAEMON_URL (контейнер) или 127.0.0.1:17342 (нативно).
pub fn daemon_url() -> String {
    std::env::var("MR_KTALK_DAEMON_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_DAEMON_URL.to_string())
}

fn env_flag(name: &str) -> bool {
    matches!(
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1") | Some("true") | Some("yes") | Some("on")
    )
}

/// Внешний демон (контейнер): recorder не запускает node и не считает демон своим процессом.
pub fn daemon_is_external() -> bool {
    env_flag("MR_KTALK_DAEMON_EXTERNAL")
}

/// Переменные окружения демона, которые надо передать дочернему процессу при спавне.
/// Гостевой вход в Dion передаётся только так: кода доступа нет ни в config.yaml, ни в коде.
const DAEMON_ENV_PREFIXES: &[&str] = &["MR_", "KTALK_", "CHROME_", "AVATAR_"];

fn passthrough_daemon_env(cmd: &mut Command) {
    for (key, value) in std::env::vars() {
        if DAEMON_ENV_PREFIXES.iter().any(|p| key.starts_with(p)) {
            cmd.env(key, value);
        }
    }
}

/// Процесс демона (headless Chrome + CDP-захват всех вкладок). Хранится в AppState.
#[derive(Default)]
pub struct DaemonState {
    child: Option<Child>,
}
pub type DaemonHandle = Arc<Mutex<DaemonState>>;

pub fn new_daemon() -> DaemonHandle {
    Arc::new(Mutex::new(DaemonState::default()))
}

/// Убить демон (на завершении сервиса — чтобы не оставлять headless Chrome).
/// Внешний контейнерный демон не наш процесс: его останавливает Docker, не recorder.
pub fn kill_daemon(handle: &DaemonHandle) {
    let mut g = handle.lock().unwrap();
    if let Some(mut ch) = g.child.take() {
        let _ = ch.kill();
    }
}

fn node_bin() -> String {
    std::env::var("MR_KTALK_NODE").unwrap_or_else(|_| "node".to_string())
}

/// Путь к clients/ktalk-bot/daemon.js: MR_KTALK_DAEMON_JS или относительно cwd/exe сервиса.
fn daemon_js() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MR_KTALK_DAEMON_JS") {
        let pb = PathBuf::from(p);
        return pb.is_file().then_some(pb);
    }
    [
        std::env::current_dir().ok().map(|d| d.join("clients/ktalk-bot/daemon.js")),
        std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join("clients/ktalk-bot/daemon.js"))),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_file())
}

/// Путь к clients/ktalk-bot/bot.js (для разового headful-логина профиля бота).
fn bot_js() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MR_KTALK_BOT_JS") {
        let pb = PathBuf::from(p);
        return pb.is_file().then_some(pb);
    }
    [
        std::env::current_dir().ok().map(|d| d.join("clients/ktalk-bot/bot.js")),
        std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join("clients/ktalk-bot/bot.js"))),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_file())
}

/// HTTP-клиент к локальному демону: без системного прокси (localhost), короткий таймаут.
fn daemon_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap_or_default()
}

async fn daemon_healthy(cl: &reqwest::Client) -> bool {
    cl.get(format!("{}/health", daemon_url()))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

/// Поднять демон, если не запущен; дождаться health. Mutex не держим через await.
/// Внешний демон (MR_KTALK_DAEMON_EXTERNAL=1, контейнер bot) не спавним — только ждём его /health.
async fn ensure_daemon(state: &AppState) -> Result<(), String> {
    let cl = daemon_client();
    if daemon_healthy(&cl).await {
        return Ok(());
    }
    if daemon_is_external() {
        // Контейнер бота может стартовать позже (тяжёлый Chrome) — ждём до 30 с.
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if daemon_healthy(&cl).await {
                tracing::info!(target: "API", url = %daemon_url(),
                    "[Ktalk][daemon][BLOCK_DAEMON_EXTERNAL_OK] внешний bot-демон отвечает");
                return Ok(());
            }
        }
        return Err(format!(
            "внешний bot-демон {} не отвечает на /health (проверь контейнер bot)",
            daemon_url()
        ));
    }
    {
        let mut g = state.ktalk_daemon.lock().unwrap();
        if let Some(ch) = g.child.as_mut() {
            let _ = ch.try_wait(); // снять зомби, если упал
        }
        let js = daemon_js().ok_or("не найден clients/ktalk-bot/daemon.js (задай MR_KTALK_DAEMON_JS)")?;
        let logdir = state.home.join("data").join("ktalk");
        let _ = std::fs::create_dir_all(&logdir);
        let mut cmd = Command::new(node_bin());
        cmd.arg(&js).stdin(Stdio::null());
        // Гостевой код Dion, адрес ingest и профиль бота — только через env (см. daemon.js).
        passthrough_daemon_env(&mut cmd);
        if let Ok(f) = std::fs::File::create(logdir.join("daemon.log")) {
            if let Ok(f2) = f.try_clone() {
                cmd.stdout(Stdio::from(f)).stderr(Stdio::from(f2));
            }
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("не удалось запустить демон: {e}"))?;
        g.child = Some(child);
        tracing::info!(target: "API", "[Ktalk][daemon][BLOCK_DAEMON_SPAWN] bot-демон запущен");
    }
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if daemon_healthy(&cl).await {
            return Ok(());
        }
    }
    Err("демон не ответил на /health за 16с".into())
}

/// Переложить ответ демона в ответ API (статус + JSON как есть).
async fn relay(r: Result<reqwest::Response, reqwest::Error>) -> Response {
    match r {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let body = resp.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
            (status, [(axum::http::header::CONTENT_TYPE, "application/json")], body).into_response()
        }
        Err(e) => err(StatusCode::BAD_GATEWAY, "daemon_unreachable", e.to_string()),
    }
}

#[derive(serde::Deserialize)]
pub struct BotBody {
    pub url: String,
}

/// POST /ktalk/bot — отправить бота на встречу (поднимает демон при первом запросе).
pub async fn spawn_bot(State(state): State<AppState>, Json(body): Json<BotBody>) -> Response {
    if let Err(e) = ensure_daemon(&state).await {
        return err(StatusCode::INTERNAL_SERVER_ERROR, "daemon_down", e);
    }
    relay(
        daemon_client()
            .post(format!("{}/meetings", daemon_url()))
            .json(&serde_json::json!({ "url": body.url }))
            .send()
            .await,
    )
    .await
}

/// GET /ktalk/bots — активные боты + живая стата. Ради списка демон не поднимаем.
pub async fn list_bots() -> Response {
    let cl = daemon_client();
    if !daemon_healthy(&cl).await {
        return (StatusCode::OK, Json(serde_json::json!({ "meetings": [] }))).into_response();
    }
    relay(cl.get(format!("{}/meetings", daemon_url())).send().await).await
}

/// DELETE /ktalk/bot/:id — убрать бота со встречи (бот выйдет и дошлёт хвост).
pub async fn stop_bot(Path(id): Path<String>) -> Response {
    relay(daemon_client().delete(format!("{}/meetings/{id}", daemon_url())).send().await).await
}

#[derive(serde::Deserialize, Default)]
pub struct LoginBody {
    /// "ktalk" (по умолчанию) | "dion" — в какую ВКС логинить профиль бота.
    #[serde(default)]
    pub platform: Option<String>,
}

/// POST /ktalk/bot/login — разовый вход профиля бота: открывает headful-окно Толка или Dion
/// (node bot.js --login [dion]). Профиль тот же, что у демона, поэтому сперва глушим демон (нельзя делить профиль
/// между процессами Chrome). Пользователь логинится в окне и закрывает его — сессия сохранится.
pub async fn bot_login(State(state): State<AppState>, body: Option<Json<LoginBody>>) -> Response {
    if daemon_is_external() {
        // Внешний демон — отдельный контейнер с собственным профилем Chrome: интерактивный логин
        // из recorder невозможен, а для Dion он и не нужен (гостевой вход по коду).
        return err(
            StatusCode::CONFLICT,
            "external_daemon",
            "бот запущен внешним демоном (MR_KTALK_DAEMON_EXTERNAL=1): вход только гостем по коду MR_GUEST_CODE",
        );
    }
    let platform = body.and_then(|Json(b)| b.platform).unwrap_or_default();
    kill_daemon(&state.ktalk_daemon); // освободить профиль
    let Some(js) = bot_js() else {
        return err(StatusCode::INTERNAL_SERVER_ERROR, "bot_not_found", "не найден clients/ktalk-bot/bot.js");
    };
    let logdir = state.home.join("data").join("ktalk");
    let _ = std::fs::create_dir_all(&logdir);
    let mut cmd = Command::new(node_bin());
    cmd.arg(&js).arg("--login").stdin(Stdio::null());
    if platform == "dion" {
        cmd.arg("dion");
    }
    if let Ok(f) = std::fs::File::create(logdir.join("bot-login.log")) {
        if let Ok(f2) = f.try_clone() {
            cmd.stdout(Stdio::from(f)).stderr(Stdio::from(f2));
        }
    }
    match cmd.spawn() {
        Ok(_) => (StatusCode::ACCEPTED, Json(serde_json::json!({ "status": "login_window_opened" }))).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "spawn_failed", e.to_string()),
    }
}

fn err(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": code, "message": message.into() }))).into_response()
}

/// Хост ingest поверх ядра: begin → встреча (переиспует по room); finish → merge sidecar + enqueue.
pub struct KtalkHost {
    home: PathBuf,
    config: Arc<ConfigCache>,
    rooms: RoomRegistry,
    /// Что делать с готовой встречей (в бою — enqueue в PostProcessQueue).
    on_meeting: Arc<dyn Fn(Uuid) + Send + Sync>,
}

impl KtalkHost {
    pub fn new(
        home: PathBuf,
        config: Arc<ConfigCache>,
        rooms: RoomRegistry,
        on_meeting: Arc<dyn Fn(Uuid) + Send + Sync>,
    ) -> Self {
        Self { home, config, rooms, on_meeting }
    }
}

impl IngestHost for KtalkHost {
    // START_METHOD_begin
    fn begin(&self, meta: &HelloMeta) -> std::io::Result<IngestTarget> {
        let mut rooms = self.rooms.lock().unwrap();
        // Комнату уже кто-то пишет (бот + пришло расширение) или переподключение в пределах TTL →
        // та же встреча (не плодим фрагменты).
        let reuse = rooms.get_mut(&meta.meeting_id).and_then(|e| {
            if (e.ext + e.bot > 0 || e.last.elapsed() < ROOM_TTL) && e.dir.exists() {
                e.last = Instant::now();
                let _ = std::fs::remove_file(e.dir.join(ENDED_MARK)); // встреча продолжается
                Some((e.meeting, e.dir.clone()))
            } else {
                None
            }
        });
        if let Some((uuid, dir)) = reuse {
            tracing::info!(target: "API", meeting = %uuid, room = %meta.meeting_id,
                "[KtalkIngest][host][BLOCK_REATTACH] reconnect → та же встреча");
            return Ok(IngestTarget { meeting_ref: uuid.to_string(), dir });
        }
        let cfg = self.config.get();
        let storage = MeetingStorage::new(&cfg, &self.home);
        let rec = storage
            .create_meeting(meta.title.as_deref(), meta.platform.as_deref().unwrap_or("ktalk"), &cfg)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
        let (folder, _) = storage
            .get_meeting(rec.id)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
        let dir = folder.join("audio");
        std::fs::create_dir_all(&dir)?;
        rooms.insert(meta.meeting_id.clone(), RoomEntry { meeting: rec.id, dir: dir.clone(), last: Instant::now(), ext: 0, bot: 0 });
        tracing::info!(target: "API", meeting = %rec.id, "[KtalkIngest][host][BLOCK_BEGIN] meeting created");
        Ok(IngestTarget { meeting_ref: rec.id.to_string(), dir })
    }

    fn opened(&self, meeting_id: &str, source: mr_ktalk::Source) {
        if let Some(e) = self.rooms.lock().unwrap().get_mut(meeting_id) {
            match source {
                mr_ktalk::Source::Bot => e.bot += 1,
                _ => e.ext += 1,
            }
        }
    }

    fn ext_active(&self, meeting_id: &str) -> bool {
        self.rooms.lock().unwrap().get(meeting_id).is_some_and(|e| e.ext > 0)
    }

    fn closed(&self, target: &IngestTarget, meeting_id: &str, source: mr_ktalk::Source, by_bye: bool) {
        let mut rooms = self.rooms.lock().unwrap();
        let Some(entry) = rooms.get_mut(meeting_id) else { return };
        match source {
            mr_ktalk::Source::Bot => entry.bot = entry.bot.saturating_sub(1),
            _ => entry.ext = entry.ext.saturating_sub(1),
        }
        if entry.meeting.to_string() != target.meeting_ref {
            return; // комната уже перешла к другой встрече
        }
        if by_bye && entry.ext + entry.bot == 0 {
            // явный выход: после перезапуска recorder эту встречу не продолжать (restore_rooms)
            let _ = std::fs::write(target.dir.join(ENDED_MARK), b"");
            // осталось ROOM_AFTER_BYE до истечения ROOM_TTL
            match Instant::now().checked_sub(ROOM_TTL - ROOM_AFTER_BYE) {
                Some(t) => entry.last = t,
                None => {
                    rooms.remove(meeting_id);
                }
            }
        } else {
            entry.last = Instant::now();
        }
    }
    // END_METHOD_begin

    // START_METHOD_finish
    fn finish(&self, target: &IngestTarget, bundle: &CaptureBundle) {
        let Ok(id) = Uuid::parse_str(&target.meeting_ref) else { return };
        let sidecar = target.dir.join("ktalk.json");

        // Слияние с существующим sidecar: переподключение/чекпоинты пишут сюда же —
        // не теряем ранее увиденных участников/дорожки (union по key / track_id).
        #[derive(serde::Deserialize, Default)]
        struct Prev {
            #[serde(default)]
            participants: Vec<Participant>,
            #[serde(default)]
            tracks: Vec<Track>,
            #[serde(default)]
            events: Vec<Event>,
        }
        let prev: Prev = std::fs::read_to_string(&sidecar)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();

        let mut participants = prev.participants;
        for p in &bundle.participants {
            if !participants.iter().any(|x| x.key == p.key) {
                participants.push(p.clone());
            }
        }
        let mut tracks = prev.tracks;
        for t in &bundle.tracks {
            if let Some(existing) = tracks.iter_mut().find(|x| x.track_id == t.track_id) {
                if existing.participant_key.is_none() && t.participant_key.is_some() {
                    existing.participant_key = t.participant_key.clone();
                }
                if existing.start_unix_ms.is_none() {
                    existing.start_unix_ms = t.start_unix_ms;
                }
            } else {
                tracks.push(t.clone());
            }
        }
        // bundle кумулятивный (чекпоинт каждые 30с шлёт ВСЕ события сессии) → дедуп, иначе дубли растут.
        let mut events = prev.events;
        for e in &bundle.events {
            if !events.contains(e) {
                events.push(e.clone());
            }
        }

        let payload = serde_json::json!({
            "source": bundle.platform.as_deref().unwrap_or("ktalk"),
            "meeting_id": bundle.meeting_id,
            "participants": participants,
            "tracks": tracks,
            "events": events,
        });
        if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
            let _ = std::fs::write(&sidecar, bytes);
        }

        let cfg = self.config.get();
        let storage = MeetingStorage::new(&cfg, &self.home);
        let _ = storage.update_status(id, MeetingStatus::Transcribing);
        let _ = storage.touch_ended_at(id); // live-встреча: ended_at = последняя активность (честная длительность)
        (self.on_meeting)(id);
        tracing::info!(target: "API", meeting = %id, "[KtalkIngest][host][BLOCK_FINISH] enqueued");
    }
    // END_METHOD_finish
}

impl AppState {
    /// Построить ingest-хост из состояния: enqueue Process в очередь обработки.
    pub(crate) fn ktalk_host(&self) -> Arc<dyn IngestHost> {
        let queue = self.queue.clone();
        let on_meeting: Arc<dyn Fn(Uuid) + Send + Sync> = Arc::new(move |id: Uuid| {
            queue.enqueue(PostJob::Process { meeting_id: id, finalize: false, transcribe: true });
        });
        Arc::new(KtalkHost::new(
            self.home.clone(),
            Arc::clone(&self.config),
            Arc::clone(&self.ktalk_rooms),
            on_meeting,
        ))
    }
}

/// WS-роут приёма живого потока от расширения/бота.
pub async fn ktalk_ingest_ws(State(state): State<AppState>, ws: WebSocketUpgrade) -> Response {
    let host = state.ktalk_host();
    mr_ktalk::ingest::serve_ws(ws, host).await
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// PUT /ktalk/auth/token — писатель (расширение) публикует свежий sessionToken (P9-905).
pub async fn put_token(State(state): State<AppState>, Json(rec): Json<TokenRecord>) -> StatusCode {
    match state.ktalk_auth.set(rec) {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// GET /ktalk/auth/token — читатель (загрузчик/бот) берёт текущий токен.
pub async fn get_token(State(state): State<AppState>) -> Response {
    match state.ktalk_auth.get(now_ms()) {
        Some(view) => (StatusCode::OK, Json(view)).into_response(),
        None => (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "no_token" }))).into_response(),
    }
}

/// POST /ktalk/auth/refresh-hint — читатель получил 401 → пометить токен устаревшим.
pub async fn refresh_hint(State(state): State<AppState>) -> StatusCode {
    state.ktalk_auth.mark_stale();
    StatusCode::NO_CONTENT
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn ktalk_host_creates_meeting_sidecar_and_enqueues() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().to_path_buf();
        let config = Arc::new(ConfigCache::new(&home));
        let seen: Arc<Mutex<Vec<Uuid>>> = Arc::new(Mutex::new(Vec::new()));
        let seen2 = Arc::clone(&seen);
        let host = KtalkHost::new(home, config, new_room_registry(), Arc::new(move |id| seen2.lock().unwrap().push(id)));

        let meta = HelloMeta {
            meeting_id: "room-xyz".into(),
            source: mr_ktalk::Source::Ext,
            title: Some("Созвон".into()),
            started_at: "2026-10-26T10:00:00Z".into(),
            space_url: None,
            platform: None,
        };
        let target = host.begin(&meta).unwrap();
        assert!(target.dir.exists(), "audio dir создан");
        let uuid = Uuid::parse_str(&target.meeting_ref).expect("meeting_ref = uuid");

        let mut bundle = CaptureBundle::new("room-xyz", mr_ktalk::Source::Ext, "2026-10-26T10:00:00Z");
        bundle.participants.push(mr_ktalk::Participant {
            key: "k1".into(),
            display_name: "Иван".into(),
            endpoint_id: Some("ep1".into()),
            ..Default::default()
        });
        host.finish(&target, &bundle);

        let got = seen.lock().unwrap();
        assert_eq!(got.as_slice(), &[uuid], "finish enqueue-нул встречу");
        let sidecar = target.dir.join("ktalk.json");
        assert!(sidecar.exists(), "sidecar участников записан");
        let text = std::fs::read_to_string(&sidecar).unwrap();
        assert!(text.contains("\"k1\"") && text.contains("Иван"), "sidecar содержит участника");
    }

    #[test]
    fn ktalk_host_ext_outranks_bot_in_same_room() {
        use mr_ktalk::Source;
        let tmp = tempfile::tempdir().unwrap();
        let config = Arc::new(ConfigCache::new(tmp.path()));
        let host = KtalkHost::new(tmp.path().to_path_buf(), config, new_room_registry(), Arc::new(|_| {}));
        let meta = |source| HelloMeta {
            meeting_id: "dion-x".into(), source, title: None, started_at: "t".into(), space_url: None, platform: Some("dion".into()),
        };
        let bot = host.begin(&meta(Source::Bot)).unwrap();
        host.opened("dion-x", Source::Bot);
        assert!(!host.ext_active("dion-x"), "бот один — пишет");

        let ext = host.begin(&meta(Source::Ext)).unwrap();
        host.opened("dion-x", Source::Ext);
        assert_eq!(ext.meeting_ref, bot.meeting_ref, "расширение пишет в ту же встречу");
        assert!(host.ext_active("dion-x"), "пришло расширение — бот приглушается");

        host.closed(&ext, "dion-x", Source::Ext, true);
        assert!(!host.ext_active("dion-x"), "расширение ушло — бот подхватывает");
        // бот ещё в комнате: повторный вход расширения через >60с после bye — всё равно та же встреча
        let again = host.begin(&meta(Source::Ext)).unwrap();
        assert_eq!(again.meeting_ref, bot.meeting_ref);
    }

    #[test]
    fn ktalk_host_reuses_meeting_for_same_room() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Arc::new(ConfigCache::new(tmp.path()));
        let host = KtalkHost::new(tmp.path().to_path_buf(), config, new_room_registry(), Arc::new(|_| {}));
        let meta = HelloMeta {
            meeting_id: "room-1".into(), source: mr_ktalk::Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        };
        let t1 = host.begin(&meta).unwrap();
        let t2 = host.begin(&meta).unwrap(); // «переподключение» в ту же комнату
        assert_eq!(t1.meeting_ref, t2.meeting_ref, "та же встреча для того же room");
        assert_eq!(t1.dir, t2.dir);

        let meta2 = HelloMeta { meeting_id: "room-2".into(), ..meta.clone() };
        let t3 = host.begin(&meta2).unwrap();
        assert_ne!(t1.meeting_ref, t3.meeting_ref, "другая комната → другая встреча");
    }

    #[test]
    fn ktalk_rooms_restored_after_restart_except_ended() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Arc::new(ConfigCache::new(tmp.path()));
        let meetings = tmp.path().join(&config.get().storage.meetings_dir);
        let meta = |room: &str| HelloMeta {
            meeting_id: room.into(), source: mr_ktalk::Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        };
        let host = KtalkHost::new(tmp.path().to_path_buf(), Arc::clone(&config), new_room_registry(), Arc::new(|_| {}));
        let live = host.begin(&meta("room-live")).unwrap();
        let left = host.begin(&meta("room-left")).unwrap();
        for (t, room) in [(&live, "room-live"), (&left, "room-left")] {
            std::fs::write(t.dir.join("ktalk.json"), format!(r#"{{"meeting_id":"{room}"}}"#)).unwrap();
            std::fs::write(t.dir.join("self.wav"), b"RIFF").unwrap();
        }
        host.closed(&live, "room-live", mr_ktalk::Source::Ext, false); // обрыв (сбой)
        host.closed(&left, "room-left", mr_ktalk::Source::Ext, true); // явный выход

        // «перезапуск recorder»: новый пустой реестр, восстановленный с диска
        let rooms = new_room_registry();
        assert_eq!(restore_rooms(&rooms, &meetings, SystemTime::now()), 1);
        let host2 = KtalkHost::new(tmp.path().to_path_buf(), config, rooms, Arc::new(|_| {}));
        assert_eq!(host2.begin(&meta("room-live")).unwrap().meeting_ref, live.meeting_ref, "переподключение → та же встреча");
        assert_ne!(host2.begin(&meta("room-left")).unwrap().meeting_ref, left.meeting_ref, "после выхода — новая встреча");
    }

    #[test]
    fn ktalk_host_merges_sidecar_across_reconnect() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Arc::new(ConfigCache::new(tmp.path()));
        let host = KtalkHost::new(tmp.path().to_path_buf(), config, new_room_registry(), Arc::new(|_| {}));
        let meta = HelloMeta { meeting_id: "r".into(), source: mr_ktalk::Source::Ext, title: None, started_at: "t".into(), space_url: None, platform: None };
        let target = host.begin(&meta).unwrap();
        // сессия 1: участник Владимир
        let mut b1 = CaptureBundle::new("r", mr_ktalk::Source::Ext, "t");
        b1.participants.push(Participant { key: "k-vlad".into(), display_name: "Владимир".into(), endpoint_id: None, ..Default::default() });
        host.finish(&target, &b1);
        // сессия 2 (переподключение): участник Егор — прошлый не должен потеряться
        let mut b2 = CaptureBundle::new("r", mr_ktalk::Source::Ext, "t");
        b2.participants.push(Participant { key: "k-egor".into(), display_name: "Егор".into(), endpoint_id: None, ..Default::default() });
        host.finish(&target, &b2);
        let text = std::fs::read_to_string(target.dir.join("ktalk.json")).unwrap();
        assert!(text.contains("Владимир") && text.contains("Егор"), "sidecar объединил участников обеих сессий");
    }
}
