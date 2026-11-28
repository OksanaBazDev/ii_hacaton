//! START_MODULE_CONTRACT
//!   PURPOSE: Приём живого CaptureBundle-потока от расширения/бота (WS: JSON-контроль + бинарный PCM).
//!   SCOPE: кодек кадров, сессия-аккумулятор (чисто), запись пер-трековых WAV через sink, axum WS-роут.
//!   DEPENDS: M-KT-CONTRACT, mr-recorder (wav), axum, tokio, tracing
//!   LINKS: M-KT-INGEST, V-M-KT-INGEST, docs/ktalk-design-detail.xml#PROTO-INGEST
//! END_MODULE_CONTRACT

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::bundle::{CaptureBundle, EventKind, Participant, Source, Track, TrackKind};

/// Байт-маркер бинарного аудио-кадра (PROTO-BUNDLE).
const AUDIO_TAG: u8 = 0x01;
/// Размер заголовка аудио-кадра: tag(1)+track_ref(1)+seq(4)+t_ms(8)+codec(1)+sample_rate(4).
const AUDIO_HEADER_LEN: usize = 19;

/// Ошибка разбора кадра.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    TooShort,
    BadTag(u8),
    OddPcmBytes,
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameError::TooShort => write!(f, "аудио-кадр короче заголовка"),
            FrameError::BadTag(t) => write!(f, "неизвестный тег кадра: {t:#x}"),
            FrameError::OddPcmBytes => write!(f, "нечётное число байт PCM16"),
        }
    }
}
impl std::error::Error for FrameError {}

/// Разобранный бинарный аудио-кадр одной дорожки.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioFrame {
    pub track_ref: u8,
    pub seq: u32,
    pub t_ms: u64,
    pub codec: u8,
    pub sample_rate: u32,
    pub pcm: Vec<i16>,
}

impl AudioFrame {
    // START_METHOD_encode
    /// Сериализация в бинарный кадр (little-endian), симметрична `decode`.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(AUDIO_HEADER_LEN + self.pcm.len() * 2);
        out.push(AUDIO_TAG);
        out.push(self.track_ref);
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.t_ms.to_le_bytes());
        out.push(self.codec);
        out.extend_from_slice(&self.sample_rate.to_le_bytes());
        for s in &self.pcm {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }
    // END_METHOD_encode

    // START_METHOD_decode
    /// Разбор бинарного кадра. Управляемые ошибки, без паники.
    pub fn decode(buf: &[u8]) -> Result<AudioFrame, FrameError> {
        if buf.len() < AUDIO_HEADER_LEN {
            return Err(FrameError::TooShort);
        }
        if buf[0] != AUDIO_TAG {
            return Err(FrameError::BadTag(buf[0]));
        }
        let track_ref = buf[1];
        let seq = u32::from_le_bytes([buf[2], buf[3], buf[4], buf[5]]);
        let t_ms = u64::from_le_bytes([buf[6], buf[7], buf[8], buf[9], buf[10], buf[11], buf[12], buf[13]]);
        let codec = buf[14];
        let sample_rate = u32::from_le_bytes([buf[15], buf[16], buf[17], buf[18]]);
        let pcm_bytes = &buf[AUDIO_HEADER_LEN..];
        if pcm_bytes.len() % 2 != 0 {
            return Err(FrameError::OddPcmBytes);
        }
        let pcm = pcm_bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        Ok(AudioFrame { track_ref, seq, t_ms, codec, sample_rate, pcm })
    }
    // END_METHOD_decode
}

/// Управляющее JSON-сообщение (PROTO-BUNDLE). Текстовые кадры WS.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMsg {
    Hello {
        schema_version: String,
        meeting_id: String,
        source: Source,
        #[serde(default)]
        title: Option<String>,
        started_at: String,
        #[serde(default)]
        space_url: Option<String>,
        /// "ktalk" | "dion"; None = ktalk (старые клиенты).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        platform: Option<String>,
    },
    Participants {
        participants: Vec<Participant>,
    },
    TrackAdd {
        track_ref: u8,
        track_id: String,
        #[serde(default)]
        participant_key: Option<String>,
        kind: TrackKind,
        #[serde(default)]
        ssrc: Option<u64>,
    },
    TrackRemove {
        track_ref: u8,
    },
    /// Поздняя привязка дорожки к участнику (identity доехала через getStats+AudioSourcesMap+presence).
    TrackIdentity {
        track_id: String,
        #[serde(default)]
        participant_key: Option<String>,
    },
    Event {
        t_ms: u64,
        kind: EventKind,
        #[serde(default)]
        participant_key: Option<String>,
        /// t_ms — смещение внутри аудио этой дорожки (см. bundle::Event::track_id).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        track_id: Option<String>,
    },
    Bye {
        #[serde(default)]
        reason: Option<String>,
    },
    /// Сервер → клиент: подтверждение hello и управление backpressure.
    Ack {
        #[serde(default)]
        meeting_uuid: Option<String>,
        #[serde(default)]
        pause: Option<bool>,
    },
}

/// Куда сессия складывает собранный PCM по завершении (WAV-файл или буфер в тестах).
pub trait TrackSink {
    fn write_track(&mut self, track_id: &str, pcm: &[i16], sample_rate: u32) -> std::io::Result<()>;
}

/// Боевой sink: пишет per-track WAV в каталог через канонический writer mr-recorder.
pub struct FileTrackSink {
    pub dir: PathBuf,
}

impl TrackSink for FileTrackSink {
    fn write_track(&mut self, track_id: &str, pcm: &[i16], sample_rate: u32) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let safe: String = track_id.chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
        let path = self.dir.join(format!("{safe}.wav"));
        // Начатый файл дописываем в ЕГО частоте (запись, начатая до перехода на 16 кГц, не «поплывёт»).
        let target = wav_sample_rate(&path).unwrap_or_else(|| storage_rate(sample_rate));
        if target != sample_rate && sample_rate % target == 0 {
            append_pcm_wav(&path, &downsample(pcm, (sample_rate / target) as usize), target)
        } else {
            append_pcm_wav(&path, pcm, sample_rate)
        }
    }
}

/// Частота хранения: STT (GigaAM) работает на 16 кГц — 48 кГц из WebAudio на диске лишь втрое больше места.
pub const STORAGE_RATE: u32 = 16_000;

/// Во что пишем дорожку с частотой `src`: кратные 16 кГц понижаются, прочие — как есть.
pub fn storage_rate(src: u32) -> u32 {
    if src > STORAGE_RATE && src % STORAGE_RATE == 0 { STORAGE_RATE } else { src }
}

/// Сколько исходных отсчётов на один хранимый (слив кратен ему — усреднение без потерь на стыках).
fn storage_factor(src: u32) -> usize {
    (src / storage_rate(src)) as usize
}

/// Понижение частоты в k раз: среднее по k отсчётов (простой ФНЧ + прореживание), хвост < k отбрасывается.
fn downsample(pcm: &[i16], k: usize) -> Vec<i16> {
    pcm.chunks_exact(k).map(|c| (c.iter().map(|&s| s as i32).sum::<i32>() / k as i32) as i16).collect()
}

/// Частота существующего WAV (fmt@24 стандартного 44-байтного заголовка), None — файла нет.
fn wav_sample_rate(path: &Path) -> Option<u32> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let mut b = [0u8; 4];
    f.seek(SeekFrom::Start(24)).ok()?;
    f.read_exact(&mut b).ok()?;
    Some(u32::from_le_bytes(b))
}

/// Дозапись моно-PCM16 в WAV: нет файла — создаём (hound), есть — дописываем сэмплы в конец
/// data-чанка и правим размеры (RIFF@4, data@40) стандартного 44-байтного заголовка.
/// Непрерывность внутри сессии (чекпоинты) и между переподключениями (та же встреча).
fn append_pcm_wav(path: &Path, pcm: &[i16], sample_rate: u32) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    if !path.exists() {
        return mr_recorder::write_pcm_wav(path, pcm, sample_rate, 1);
    }
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path)?;
    let mut sz = [0u8; 4];
    f.seek(SeekFrom::Start(40))?;
    f.read_exact(&mut sz)?;
    let old_data = u32::from_le_bytes(sz);
    let mut bytes = Vec::with_capacity(pcm.len() * 2);
    for s in pcm {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    f.seek(SeekFrom::End(0))?;
    f.write_all(&bytes)?;
    let new_data = old_data + bytes.len() as u32;
    f.seek(SeekFrom::Start(40))?;
    f.write_all(&new_data.to_le_bytes())?;
    f.seek(SeekFrom::Start(4))?;
    f.write_all(&(36 + new_data).to_le_bytes())?;
    Ok(())
}

/// Аккумулятор одной встречи: собирает CaptureBundle и PCM по дорожкам из потока кадров.
/// Чистая логика, без сети — тестируется синтетическим потоком.
///
/// Арбитраж «расширение главнее бота» (одна встреча — одна запись): сессия бота пишет дорожки под
/// префиксом `bot~` (в Толке имена дорожек у бота и расширения совпадают — remote-audio-N — и иначе
/// сливались бы в один WAV), а пока комнату пишет расширение — приглушена (звук отбрасывается).
/// Подхват после ухода расширения = новая эпоха: дорожки под новыми id (`…~eN`) — свежие WAV со своим
/// start_unix_ms, а t_ms событий таймлайна пересчитываются от начала новой эпохи.
pub struct IngestSession {
    bundle: Option<CaptureBundle>,
    /// track_ref → id дорожки КЛИЕНТА (как прислал track_add).
    client_ids: HashMap<u8, String>,
    /// track_ref → id дорожки на ДИСКЕ/в bundle (префикс + эпоха).
    refs: HashMap<u8, String>,
    /// Буферы PCM по id на диске: приглушение/новая эпоха не перекладывает накопленный звук в чужой WAV.
    pcm: HashMap<String, Vec<i16>>,
    sample_rate: HashMap<String, u32>,
    done: bool,
    prefix: String,
    epoch: u32,
    suspended: bool,
    /// Сэмплов получено по track_ref (вкл. отброшенные) — для пересчёта t_ms событий после подхвата.
    received: HashMap<u8, u64>,
    /// id дорожки клиента → мс от начала её счёта до начала текущей эпохи.
    event_offset_ms: HashMap<String, u64>,
    /// Последнее событие таймлайна по дорожке клиента — повторяется в начале новой эпохи.
    last_event: HashMap<String, crate::bundle::Event>,
}

impl Default for IngestSession {
    fn default() -> Self {
        Self {
            bundle: None,
            client_ids: HashMap::new(),
            refs: HashMap::new(),
            pcm: HashMap::new(),
            sample_rate: HashMap::new(),
            done: false,
            prefix: String::new(),
            epoch: 0,
            suspended: false,
            received: HashMap::new(),
            event_offset_ms: HashMap::new(),
            last_event: HashMap::new(),
        }
    }
}

impl IngestSession {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    /// Текущий собранный bundle (None до hello).
    pub fn bundle(&self) -> Option<&CaptureBundle> {
        self.bundle.as_ref()
    }

    pub fn is_suspended(&self) -> bool {
        self.suspended
    }

    fn wire_id(&self, client_id: &str) -> String {
        if self.epoch == 0 {
            format!("{}{client_id}", self.prefix)
        } else {
            format!("{}{client_id}~e{}", self.prefix, self.epoch)
        }
    }

    // START_METHOD_set_suspended
    /// Приглушить (комнату пишет расширение) / подхватить (расширение ушло). Подхват открывает новую
    /// эпоху: те же дорожки клиента пишутся под новыми id с нуля; таймлайн продолжает последний говорящий.
    pub fn set_suspended(&mut self, on: bool) {
        if on == self.suspended {
            return;
        }
        self.suspended = on;
        if on {
            tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_SUSPEND] комнату пишет расширение — бот приглушён");
            return;
        }
        self.epoch += 1;
        tracing::info!(target: "mr_ktalk", epoch = self.epoch, "[KtalkIngest][ws][BLOCK_RESUME] расширение ушло — бот подхватил запись");
        let refs: Vec<(u8, String)> = self.client_ids.iter().map(|(r, c)| (*r, c.clone())).collect();
        for (r, client) in refs {
            let new_id = self.wire_id(&client);
            let old_id = self.refs.get(&r).cloned().unwrap_or_default();
            let sr = u64::from(self.sample_rate.get(&old_id).copied().unwrap_or(48_000).max(1));
            let offset = self.received.get(&r).copied().unwrap_or(0) * 1000 / sr;
            self.event_offset_ms.insert(client.clone(), offset);
            if let Some(b) = self.bundle.as_mut() {
                if let Some(mut t) = b.tracks.iter().rev().find(|t| t.track_id == old_id).cloned() {
                    t.track_id = new_id.clone();
                    t.start_unix_ms = None;
                    b.tracks.push(t);
                }
                if let Some(ev) = self.last_event.get(&client) {
                    b.events.push(crate::bundle::Event { t_ms: 0, track_id: Some(new_id.clone()), ..ev.clone() });
                }
            }
            self.refs.insert(r, new_id);
        }
    }
    // END_METHOD_set_suspended

    // START_METHOD_on_control
    /// Обработка управляющего кадра. Возвращает Ack, если его нужно отправить клиенту.
    pub fn on_control(&mut self, msg: ControlMsg) -> Option<ControlMsg> {
        match msg {
            ControlMsg::Hello { schema_version, meeting_id, source, title, started_at, platform, .. } => {
                self.prefix = if source == Source::Bot { "bot~".into() } else { String::new() };
                let mut b = CaptureBundle::new(meeting_id, source, started_at);
                b.schema_version = schema_version;
                b.platform = platform;
                b.title = title;
                tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_HELLO] meeting={}", b.meeting_id);
                self.bundle = Some(b);
                Some(ControlMsg::Ack { meeting_uuid: None, pause: None })
            }
            ControlMsg::Participants { participants } => {
                if let Some(b) = self.bundle.as_mut() {
                    b.participants.extend(participants);
                }
                None
            }
            ControlMsg::TrackAdd { track_ref, track_id, participant_key, kind, ssrc } => {
                let wire = self.wire_id(&track_id);
                self.client_ids.insert(track_ref, track_id);
                self.refs.insert(track_ref, wire.clone());
                if let Some(b) = self.bundle.as_mut() {
                    b.tracks.push(Track { track_id: wire, participant_key, kind, ssrc, start_unix_ms: None });
                }
                tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_TRACK_ADD] ref={track_ref}");
                None
            }
            ControlMsg::TrackRemove { .. } => None,
            ControlMsg::TrackIdentity { track_id, participant_key } => {
                // все эпохи этой дорожки клиента: <prefix><id> и <prefix><id>~eN
                let base = format!("{}{track_id}", self.prefix);
                let epoch_prefix = format!("{base}~e");
                if let Some(b) = self.bundle.as_mut() {
                    let mut hit = false;
                    for t in b.tracks.iter_mut().filter(|t| t.track_id == base || t.track_id.starts_with(&epoch_prefix)) {
                        t.participant_key = participant_key.clone();
                        hit = true;
                    }
                    if hit {
                        tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_TRACK_IDENTITY] {track_id}");
                    }
                }
                None
            }
            ControlMsg::Event { t_ms, kind, participant_key, track_id } => {
                let ev = match track_id {
                    // таймлайн в координатах дорожки: id на диске текущей эпохи, t_ms — от её начала
                    Some(client) => {
                        let off = self.event_offset_ms.get(&client).copied().unwrap_or(0);
                        let ev = crate::bundle::Event { t_ms: t_ms.saturating_sub(off), kind, participant_key, track_id: Some(self.wire_id(&client)) };
                        self.last_event.insert(client, ev.clone());
                        ev
                    }
                    None => crate::bundle::Event { t_ms, kind, participant_key, track_id: None },
                };
                if !self.suspended {
                    if let Some(b) = self.bundle.as_mut() {
                        b.events.push(ev);
                    }
                }
                None
            }
            ControlMsg::Bye { .. } => {
                self.done = true;
                tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_BYE_ENQUEUE]");
                None
            }
            ControlMsg::Ack { .. } => None,
        }
    }
    // END_METHOD_on_control

    /// Обработка аудио-кадра: накопление PCM по дорожке.
    pub fn on_audio(&mut self, frame: AudioFrame) {
        self.on_audio_at(frame, Self::unix_ms_now());
    }

    /// То же с явным «сейчас» (тесты). Первый кадр дорожки фиксирует её старт на часах сервера:
    /// now − длительность кадра (кадр пришёл, когда уже записан).
    pub fn on_audio_at(&mut self, frame: AudioFrame, now_ms: u64) {
        *self.received.entry(frame.track_ref).or_default() += frame.pcm.len() as u64;
        if self.suspended {
            return; // комнату пишет расширение
        }
        let Some(track_id) = self.refs.get(&frame.track_ref).cloned() else { return };
        if let Some(b) = self.bundle.as_mut() {
            if let Some(t) = b.tracks.iter_mut().find(|t| t.track_id == track_id && t.start_unix_ms.is_none()) {
                let dur_ms = frame.pcm.len() as u64 * 1000 / u64::from(frame.sample_rate.max(1));
                t.start_unix_ms = Some(now_ms.saturating_sub(dur_ms));
            }
        }
        self.sample_rate.insert(track_id.clone(), frame.sample_rate);
        self.pcm.entry(track_id).or_default().extend_from_slice(&frame.pcm);
    }

    fn unix_ms_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// START_METHOD_drain
    /// Дозаписать накопленный с прошлого слива PCM в sink (append) и ОЧИСТИТЬ буфер.
    /// Очистка ограничивает память (на диске WAV растёт, в RAM — только хвост с прошлого чекпоинта);
    /// append обеспечивает непрерывность и при переподключении (та же встреча → дозапись в тот же WAV).
    fn drain<S: TrackSink>(&mut self, sink: &mut S) -> std::io::Result<()> {
        for (track_id, pcm) in self.pcm.iter_mut() {
            if pcm.is_empty() {
                continue;
            }
            let sr = self.sample_rate.get(track_id).copied().unwrap_or(48_000);
            // сливаем кратно шагу понижения частоты; остаток (< 3 отсчётов) ждёт следующего слива
            let k = storage_factor(sr);
            let n = pcm.len() - pcm.len() % k;
            if n == 0 {
                continue;
            }
            sink.write_track(track_id, &pcm[..n], sr)?;
            pcm.drain(..n);
        }
        Ok(())
    }
    // END_METHOD_drain

    /// Есть ли накопленный (ещё не слитый) звук — для решения, делать ли чекпоинт.
    pub fn has_audio(&self) -> bool {
        self.pcm.values().any(|p| !p.is_empty())
    }

    // START_METHOD_checkpoint
    /// Промежуточный сброс БЕЗ потребления сессии: дозаписывает новый PCM и чистит буфер.
    /// Транскрипт растёт вживую; память ограничена.
    pub fn checkpoint<S: TrackSink>(&mut self, sink: &mut S) -> std::io::Result<Option<CaptureBundle>> {
        self.drain(sink)?;
        Ok(self.bundle.clone())
    }
    // END_METHOD_checkpoint

    // START_METHOD_finish
    /// Финальный сброс остатка PCM. Возвращает собранный bundle.
    pub fn finish<S: TrackSink>(mut self, sink: &mut S) -> std::io::Result<Option<CaptureBundle>> {
        self.drain(sink)?;
        Ok(self.bundle)
    }
    // END_METHOD_finish
}

// --- axum WS: host-ориентированный приём (монтируется под /ktalk в mr-api) ---

use std::sync::Arc;

use axum::{
    extract::ws::{Message, WebSocket, WebSocketUpgrade},
    response::Response,
};

/// Метаданные hello для хоста (создание/привязка встречи).
#[derive(Debug, Clone)]
pub struct HelloMeta {
    pub meeting_id: String,
    pub source: Source,
    pub title: Option<String>,
    pub started_at: String,
    pub space_url: Option<String>,
    pub platform: Option<String>,
}

/// Куда писать дорожки и под каким id встречи (возврат хоста из begin).
#[derive(Debug, Clone)]
pub struct IngestTarget {
    pub meeting_ref: String,
    pub dir: PathBuf,
}

/// Хост ingest: создаёт встречу (begin) и завершает обработку (finish → enqueue).
/// Реализуется в mr-api (storage + PostProcessQueue), чтобы mr-ktalk не зависел от ядра.
pub trait IngestHost: Send + Sync + 'static {
    fn begin(&self, meta: &HelloMeta) -> std::io::Result<IngestTarget>;
    fn finish(&self, target: &IngestTarget, bundle: &CaptureBundle);
    /// Соединение закрыто. `by_bye` — клиент явно завершил встречу (вышел/сменил комнату), иначе
    /// обрыв. Хост решает, считать ли следующий hello той же комнаты продолжением.
    fn closed(&self, _target: &IngestTarget, _meeting_id: &str, _source: Source, _by_bye: bool) {}
    /// Сессия этой комнаты открыта (учёт «кто сейчас пишет»: расширение главнее бота).
    fn opened(&self, _meeting_id: &str, _source: Source) {}
    /// Пишет ли эту комнату сейчас расширение — тогда бот приглушён.
    fn ext_active(&self, _meeting_id: &str) -> bool {
        false
    }
}

/// Обслужить WS-соединение ingest с данным хостом.
pub async fn serve_ws(ws: WebSocketUpgrade, host: Arc<dyn IngestHost>) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, host))
}

/// Период промежуточного чекпоинта: транскрипт обновляется, не дожидаясь конца встречи.
const CHECKPOINT_SECS: u64 = 30;

async fn handle_socket(mut socket: WebSocket, host: Arc<dyn IngestHost>) {
    let mut session = IngestSession::new();
    let mut target: Option<IngestTarget> = None;
    let mut room: Option<(String, Source)> = None; // (meeting_id, источник) после hello
    let mut ticker = tokio::time::interval(std::time::Duration::from_secs(CHECKPOINT_SECS));
    ticker.tick().await; // первый тик срабатывает сразу — пропускаем

    loop {
        tokio::select! {
            maybe = socket.recv() => {
                let Some(Ok(msg)) = maybe else { break };
                match msg {
                    Message::Text(t) => {
                        let Ok(ctrl) = serde_json::from_str::<ControlMsg>(&t) else { continue };
                        if let ControlMsg::Hello { meeting_id, source, title, started_at, space_url, platform, .. } = ctrl.clone() {
                            let meta = HelloMeta { meeting_id, source, title, started_at, space_url, platform };
                            match host.begin(&meta) {
                                Ok(tgt) => {
                                    if room.is_none() {
                                        host.opened(&meta.meeting_id, meta.source);
                                        room = Some((meta.meeting_id.clone(), meta.source));
                                    }
                                    let ack = ControlMsg::Ack { meeting_uuid: Some(tgt.meeting_ref.clone()), pause: None };
                                    target = Some(tgt);
                                    session.on_control(ctrl);
                                    if let Ok(s) = serde_json::to_string(&ack) {
                                        let _ = socket.send(Message::Text(s)).await;
                                    }
                                }
                                Err(e) => {
                                    tracing::warn!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_BEGIN_FAIL] {e}");
                                    break;
                                }
                            }
                        } else {
                            session.on_control(ctrl);
                            if session.is_done() {
                                break;
                            }
                        }
                    }
                    Message::Binary(b) => {
                        if let Ok(frame) = AudioFrame::decode(&b) {
                            if let Some((mid, Source::Bot)) = room.as_ref() {
                                session.set_suspended(host.ext_active(mid));
                            }
                            session.on_audio(frame);
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            // Периодический чекпоинт: сбросить текущий звук и перезапустить транскрипцию
            // (worker дедуплицирует, если прошлая ещё идёт). Транскрипт растёт вживую.
            _ = ticker.tick() => {
                if let Some(tgt) = target.as_ref() {
                    if session.has_audio() {
                        let mut sink = FileTrackSink { dir: tgt.dir.clone() };
                        if let Ok(Some(bundle)) = session.checkpoint(&mut sink) {
                            tracing::info!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_CHECKPOINT]");
                            host.finish(tgt, &bundle);
                        }
                    }
                }
            }
        }
    }

    // Финальный сброс (bye | закрытие ws | все дорожки ended).
    let Some(tgt) = target else { return };
    let by_bye = session.is_done();
    let meeting_id = session.bundle().map(|b| b.meeting_id.clone()).unwrap_or_default();
    let mut sink = FileTrackSink { dir: tgt.dir.clone() };
    match session.finish(&mut sink) {
        Ok(Some(bundle)) => host.finish(&tgt, &bundle),
        Ok(None) => {}
        Err(e) => tracing::warn!(target: "mr_ktalk", "[KtalkIngest][ws][BLOCK_SINK_FAIL] {e}"),
    }
    let source = room.map(|(_, s)| s).unwrap_or(Source::Ext);
    host.closed(&tgt, &meeting_id, source, by_bye);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ingest_bot_suspended_while_ext_then_resumes_in_new_epoch() {
        let mut s = IngestSession::new();
        s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(), meeting_id: "m".into(), source: Source::Bot,
            title: None, started_at: "t".into(), space_url: None, platform: Some("dion".into()),
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "mix".into(), participant_key: None, kind: TrackKind::Mixed, ssrc: None });
        let frame = |n: usize| AudioFrame { track_ref: 1, seq: 0, t_ms: 0, codec: 0, sample_rate: 48_000, pcm: vec![0; n] };
        let ev = |t_ms: u64, k: &str| ControlMsg::Event { t_ms, kind: EventKind::DominantSpeaker, participant_key: Some(k.into()), track_id: Some("mix".into()) };
        s.on_audio_at(frame(48_000), 1_000); // 1с до прихода расширения
        s.on_control(ev(500, "a"));
        let mut sink = VecSink(Vec::new());
        s.checkpoint(&mut sink).unwrap();

        s.set_suspended(true); // пришло расширение
        s.on_audio_at(frame(96_000), 3_000); // 2с отброшены
        s.on_control(ev(2_000, "b")); // событие во время приглушения в bundle не идёт
        assert!(!s.has_audio());

        s.set_suspended(false); // расширение ушло → новая эпоха
        s.on_audio_at(frame(48_000), 10_000);
        s.on_control(ev(3_500, "c")); // клиентский счёт: 3.5с от начала дорожки = 0.5с от начала эпохи
        s.checkpoint(&mut sink).unwrap();

        let written: Vec<_> = sink.0.iter().map(|(id, pcm, _)| (id.as_str(), pcm.len())).collect();
        assert_eq!(written, vec![("bot~mix", 48_000), ("bot~mix~e1", 48_000)]);
        let b = s.bundle().unwrap();
        let ids: Vec<_> = b.tracks.iter().map(|t| t.track_id.as_str()).collect();
        assert_eq!(ids, ["bot~mix", "bot~mix~e1"]);
        assert_eq!(b.tracks[1].start_unix_ms, Some(9_000));
        let evs: Vec<_> = b.events.iter().map(|e| (e.t_ms, e.participant_key.clone().unwrap(), e.track_id.clone().unwrap())).collect();
        assert_eq!(evs, vec![
            (500, "a".to_string(), "bot~mix".to_string()),
            (0, "b".to_string(), "bot~mix~e1".to_string()), // говорящий на момент подхвата — с начала эпохи
            (500, "c".to_string(), "bot~mix~e1".to_string()),
        ]);
    }

    #[test]
    fn ingest_track_start_from_first_frame() {
        let mut s = IngestSession::new();
        s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(), meeting_id: "m".into(), source: Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "a".into(), participant_key: None, kind: TrackKind::Mixed, ssrc: None });
        let frame = |n: usize| AudioFrame { track_ref: 1, seq: 0, t_ms: 0, codec: 0, sample_rate: 48_000, pcm: vec![0; n] };
        s.on_audio_at(frame(4800), 10_100); // 100мс звука пришли в 10_100 → старт 10_000
        s.on_audio_at(frame(4800), 99_999); // последующие кадры старт не двигают
        assert_eq!(s.bundle().unwrap().tracks[0].start_unix_ms, Some(10_000));
    }

    #[test]
    fn ingest_audio_frame_roundtrip() {
        let f = AudioFrame { track_ref: 3, seq: 42, t_ms: 123_456, codec: 0, sample_rate: 48_000, pcm: vec![-1, 0, 1, 32767, -32768] };
        let bytes = f.encode();
        assert_eq!(bytes[0], AUDIO_TAG);
        assert_eq!(AudioFrame::decode(&bytes).unwrap(), f);
    }

    #[test]
    fn ingest_decode_rejects_bad() {
        assert_eq!(AudioFrame::decode(&[0u8; 5]), Err(FrameError::TooShort));
        let mut good = AudioFrame { track_ref: 0, seq: 0, t_ms: 0, codec: 0, sample_rate: 16000, pcm: vec![1] }.encode();
        good[0] = 0x02;
        assert_eq!(AudioFrame::decode(&good), Err(FrameError::BadTag(0x02)));
    }

    #[test]
    fn ingest_control_wire_format() {
        let hello = ControlMsg::Hello {
            schema_version: "1.0".into(),
            meeting_id: "room-1".into(),
            source: Source::Ext,
            title: None,
            started_at: "2026-10-25T00:00:00Z".into(),
            space_url: Some("https://your-company.ktalk.ru".into()),
            platform: None,
        };
        let j = serde_json::to_value(&hello).unwrap();
        assert_eq!(j["type"], "hello");
        assert_eq!(j["source"], "ext");
        let back: ControlMsg = serde_json::from_value(j).unwrap();
        assert_eq!(back, hello);
    }

    struct VecSink(Vec<(String, Vec<i16>, u32)>);
    impl TrackSink for VecSink {
        fn write_track(&mut self, id: &str, pcm: &[i16], sr: u32) -> std::io::Result<()> {
            self.0.push((id.to_string(), pcm.to_vec(), sr));
            Ok(())
        }
    }

    #[test]
    fn ingest_session_assembles_bundle_and_pcm() {
        let mut s = IngestSession::new();
        let ack = s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(),
            meeting_id: "room-xyz".into(),
            source: Source::Ext,
            title: Some("Созвон".into()),
            started_at: "2026-10-25T11:00:00Z".into(),
            space_url: None,
            platform: None,
        });
        assert!(matches!(ack, Some(ControlMsg::Ack { .. })), "hello должен вернуть ack");
        s.on_control(ControlMsg::Participants {
            participants: vec![Participant { key: "k1".into(), display_name: "Иван".into(), endpoint_id: Some("ep1".into()), ..Default::default() }],
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "remote-audio-1".into(), participant_key: Some("k1".into()), kind: TrackKind::PerSpeaker, ssrc: Some(999) });
        s.on_audio(AudioFrame { track_ref: 1, seq: 0, t_ms: 0, codec: 0, sample_rate: 48_000, pcm: vec![10, 20, 30] });
        s.on_audio(AudioFrame { track_ref: 1, seq: 1, t_ms: 60, codec: 0, sample_rate: 48_000, pcm: vec![40, 50, 60] });
        s.on_control(ControlMsg::Event { t_ms: 100, kind: EventKind::DominantSpeaker, participant_key: Some("k1".into()), track_id: None });
        s.on_control(ControlMsg::Bye { reason: None });
        assert!(s.is_done());

        let mut sink = VecSink(Vec::new());
        let bundle = s.finish(&mut sink).unwrap().expect("bundle собран");
        assert_eq!(bundle.meeting_id, "room-xyz");
        assert_eq!(bundle.participants.len(), 1);
        assert_eq!(bundle.tracks.len(), 1);
        assert_eq!(bundle.events.len(), 1);
        assert_eq!(bundle.display_name("k1"), Some("Иван"));
        assert_eq!(sink.0.len(), 1);
        assert_eq!(sink.0[0].0, "remote-audio-1");
        assert_eq!(sink.0[0].1, vec![10, 20, 30, 40, 50, 60], "PCM склеен по дорожке в порядке");
        assert_eq!(sink.0[0].2, 48_000);
    }

    #[test]
    fn ingest_track_identity_updates_participant_key() {
        let mut s = IngestSession::new();
        s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(), meeting_id: "m".into(), source: Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "remote-audio-1".into(), participant_key: None, kind: TrackKind::PerSpeaker, ssrc: None });
        // позже доехала identity
        s.on_control(ControlMsg::TrackIdentity { track_id: "remote-audio-1".into(), participant_key: Some("k1".into()) });
        let b = s.bundle().unwrap();
        assert_eq!(b.tracks[0].participant_key.as_deref(), Some("k1"), "participant_key обновлён");
    }

    #[test]
    fn ingest_checkpoint_streams_without_consuming() {
        let mut s = IngestSession::new();
        s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(), meeting_id: "m".into(), source: Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "a".into(), participant_key: None, kind: TrackKind::PerSpeaker, ssrc: None });
        s.on_audio(AudioFrame { track_ref: 1, seq: 0, t_ms: 0, codec: 0, sample_rate: 16_000, pcm: vec![1, 2, 3] });
        assert!(s.has_audio());

        // чекпоинт дозаписывает НОВЫЙ звук и чистит буфер (append + очистка), сессию не потребляет
        let mut sink = VecSink(Vec::new());
        let b1 = s.checkpoint(&mut sink).unwrap().expect("bundle на чекпоинте");
        assert_eq!(b1.meeting_id, "m");
        assert!(!s.has_audio(), "буфер очищен после чекпоинта (память ограничена)");

        // копим ещё и финализируем — в sink прилетает ТОЛЬКО новый кусок (append на диск склеит)
        s.on_audio(AudioFrame { track_ref: 1, seq: 1, t_ms: 60, codec: 0, sample_rate: 16_000, pcm: vec![4, 5] });
        s.finish(&mut sink).unwrap();
        // два append-вызова по дорожке "a": [1,2,3] затем [4,5] → на диске (append) = весь поток
        let appended: Vec<i16> = sink.0.iter().filter(|(id, ..)| id == "a").flat_map(|(_, p, _)| p.clone()).collect();
        assert_eq!(appended, vec![1, 2, 3, 4, 5], "суммарно дозаписан весь поток");
        assert_eq!(sink.0.len(), 2, "два чанка (чекпоинт + финал), без дублей");
    }

    /// (частота, отсчёты) стандартного 44-байтного моно-PCM16 WAV.
    fn read_wav(p: &Path) -> (u32, Vec<i16>) {
        let b = std::fs::read(p).unwrap();
        let rate = u32::from_le_bytes(b[24..28].try_into().unwrap());
        let n = u32::from_le_bytes(b[40..44].try_into().unwrap()) as usize;
        (rate, b[44..44 + n].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect())
    }

    #[test]
    fn ingest_48k_stored_as_16k_without_seam_loss() {
        let tmp = tempfile::tempdir().unwrap();
        let mut s = IngestSession::new();
        s.on_control(ControlMsg::Hello {
            schema_version: "1.0".into(), meeting_id: "m".into(), source: Source::Ext,
            title: None, started_at: "t".into(), space_url: None, platform: None,
        });
        s.on_control(ControlMsg::TrackAdd { track_ref: 1, track_id: "a".into(), participant_key: None, kind: TrackKind::PerSpeaker, ssrc: None });
        let mut sink = FileTrackSink { dir: tmp.path().to_path_buf() };
        // кадры WebAudio по 128 отсчётов (не кратно 3) и чекпоинт посреди — ни один отсчёт не теряется
        for seq in 0..10u32 {
            s.on_audio(AudioFrame { track_ref: 1, seq, t_ms: 0, codec: 0, sample_rate: 48_000, pcm: vec![300; 128] });
            if seq == 4 {
                s.checkpoint(&mut sink).unwrap();
            }
        }
        s.finish(&mut sink).unwrap();
        let (rate, samples) = read_wav(&tmp.path().join("a.wav"));
        assert_eq!(rate, 16_000);
        assert_eq!(samples.len(), 1280 / 3, "1280 отсчётов 48 кГц → 426 при 16 кГц (хвост < 3 не дописан)");
        assert!(samples.iter().all(|&x| x == 300));
    }

    #[test]
    fn ingest_existing_48k_wav_keeps_its_rate() {
        let tmp = tempfile::tempdir().unwrap();
        mr_recorder::write_pcm_wav(&tmp.path().join("old.wav"), &[1; 30], 48_000, 1).unwrap();
        let mut sink = FileTrackSink { dir: tmp.path().to_path_buf() };
        sink.write_track("old", &[2; 30], 48_000).unwrap();
        let (rate, samples) = read_wav(&tmp.path().join("old.wav"));
        assert_eq!((rate, samples.len()), (48_000, 60), "начатая до перехода запись не «плывёт»");
    }

    #[test]
    fn ingest_append_wav_grows_file() {
        let tmp = tempfile::tempdir().unwrap();
        let mut sink = FileTrackSink { dir: tmp.path().to_path_buf() };
        sink.write_track("t", &[1, 2, 3], 16_000).unwrap();
        let p = tmp.path().join("t.wav");
        let len1 = std::fs::metadata(&p).unwrap().len();
        sink.write_track("t", &[4, 5, 6, 7], 16_000).unwrap(); // append
        let len2 = std::fs::metadata(&p).unwrap().len();
        assert_eq!(len2 - len1, 8, "дописано 4 сэмпла × 2 байта");
        assert!(mr_recorder::wav_duration_sec(&p).unwrap() > 0.0, "WAV валиден после append");
    }

    #[test]
    fn ingest_file_sink_writes_wav() {
        let tmp = tempfile::tempdir().unwrap();
        let mut sink = FileTrackSink { dir: tmp.path().to_path_buf() };
        sink.write_track("remote-audio-1", &[0, 1, -1, 100], 16_000).unwrap();
        let wav = tmp.path().join("remote-audio-1.wav");
        assert!(wav.exists(), "WAV создан");
        let dur = mr_recorder::wav_duration_sec(&wav).unwrap();
        assert!(dur > 0.0);
    }
}
