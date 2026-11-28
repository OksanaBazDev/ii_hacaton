//! START_MODULE_CONTRACT
//!   PURPOSE: Очередь обработки встреч после записи: склейка чанков → STT в воркере → summary → ready|error.
//!   SCOPE: PostProcessQueue (свой поток), PostJob, WorkerApi (+ RealWorker), finalize_audio.
//!   DEPENDS: M-CONFIG, M-STORAGE, M-RECORDER, M-IPC
//!   LINKS: M-CORE, RW-302, docs/core-rework-plan.xml#D-9,DF-RW-POST
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   PostJob            — Process{finalize, transcribe} | Summarize{template}
//!   PostProcessQueue   — FIFO + dedup по (встреча, вид); snapshot() для /health и tray
//!   WorkerApi          — абстракция воркера (реальный HTTP или mock в тестах)
//!   finalize_audio     — chunks/{mic,system}/*.wav → audio/{mic,system,mixed}.wav
//! END_MODULE_MAP
//!
//! Инварианты:
//! - очередь не держит Mutex<CoreOrchestrator>: запись новой встречи не ждёт транскрибации;
//! - любой сбой шага → status=error и текст в meeting.json errors[] (никаких «вечных transcribing»);
//! - повторная постановка той же задачи, пока она ждёт или выполняется, игнорируется.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use mr_config::{AppConfig, AudioConfig};
use mr_ipc::JobStatus;
use mr_storage::{MeetingStatus, MeetingStorage};
use uuid::Uuid;

use crate::orchestrator::CoreError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PostJob {
  /// После записи / восстановления / перетранскрибации.
  Process {
    meeting_id: Uuid,
    finalize: bool,
    transcribe: bool,
  },
  Summarize {
    meeting_id: Uuid,
    template: Option<String>,
  },
}

impl PostJob {
  pub fn meeting_id(&self) -> Uuid {
    match self {
      PostJob::Process { meeting_id, .. } | PostJob::Summarize { meeting_id, .. } => *meeting_id,
    }
  }

  fn kind(&self) -> &'static str {
    match self {
      PostJob::Process { .. } => "process",
      PostJob::Summarize { .. } => "summarize",
    }
  }
}

/// Текущая работа очереди (для /health и tray).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostSnapshot {
  pub meeting_id: Uuid,
  pub stage: MeetingStatus,
  pub progress: u8,
  pub queued: usize,
}

// START_CLASS_WorkerApi
pub trait WorkerApi: Send + Sync {
  fn ensure(&self, config: &AppConfig) -> anyhow::Result<()>;
  fn start_transcribe(&self, meeting_dir: &str, variant: &str) -> anyhow::Result<JobStatus>;
  fn start_summarize(
    &self,
    meeting_dir: &str,
    template: &str,
    llm_overrides: &serde_json::Value,
  ) -> anyhow::Result<JobStatus>;
  fn job_status(&self, job_id: &str) -> anyhow::Result<Option<JobStatus>>;
}

/// HTTP-воркер на 127.0.0.1:{open_worker_port}; поднимается по требованию.
/// Клиент создаётся лениво в потоке очереди: блокирующий reqwest нельзя создавать/ронять внутри tokio.
pub struct RealWorker {
  home: PathBuf,
  api: mr_config::ApiConfig,
  client: std::sync::OnceLock<mr_ipc::WorkerClient>,
}

impl RealWorker {
  pub fn new(home: &Path, config: &AppConfig) -> Self {
    Self {
      home: home.to_path_buf(),
      api: config.api.clone(),
      client: std::sync::OnceLock::new(),
    }
  }

  fn client(&self) -> &mr_ipc::WorkerClient {
    self.client.get_or_init(|| mr_ipc::WorkerClient::new(&self.api))
  }
}

impl WorkerApi for RealWorker {
  fn ensure(&self, config: &AppConfig) -> anyhow::Result<()> {
    mr_ipc::ensure_worker(&self.home, &config.api)
  }
  fn start_transcribe(&self, meeting_dir: &str, variant: &str) -> anyhow::Result<JobStatus> {
    self.client().start_transcribe_job(meeting_dir, Some(variant))
  }
  fn start_summarize(&self, meeting_dir: &str, template: &str, llm: &serde_json::Value) -> anyhow::Result<JobStatus> {
    self.client().start_summarize_job(meeting_dir, Some(template), Some(llm))
  }
  fn job_status(&self, job_id: &str) -> anyhow::Result<Option<JobStatus>> {
    self.client().job_status(job_id)
  }
}
// END_CLASS_WorkerApi

pub type ConfigProvider = Arc<dyn Fn() -> AppConfig + Send + Sync>;

struct QueueState {
  pending: VecDeque<PostJob>,
  current: Option<PostSnapshot>,
  current_job: Option<PostJob>,
  stopped: bool,
}

struct Shared {
  state: Mutex<QueueState>,
  wake: Condvar,
}

// START_CLASS_PostProcessQueue
#[derive(Clone)]
pub struct PostProcessQueue {
  shared: Arc<Shared>,
}

pub struct QueueOptions {
  pub poll_interval: Duration,
  /// Сколько воркер может быть недоступен подряд, прежде чем задача считается проваленной.
  pub worker_unreachable_limit: Duration,
  /// Сколько задача может не менять прогресс, прежде чем считается зависшей.
  pub stall_limit: Duration,
}

impl Default for QueueOptions {
  fn default() -> Self {
    Self {
      poll_interval: Duration::from_secs(2),
      worker_unreachable_limit: Duration::from_secs(120),
      stall_limit: Duration::from_secs(20 * 60),
    }
  }
}

impl PostProcessQueue {
  pub fn start(home: PathBuf, config: ConfigProvider, worker: Arc<dyn WorkerApi>, opts: QueueOptions) -> Self {
    let shared = Arc::new(Shared {
      state: Mutex::new(QueueState {
        pending: VecDeque::new(),
        current: None,
        current_job: None,
        stopped: false,
      }),
      wake: Condvar::new(),
    });
    let s = Arc::clone(&shared);
    std::thread::Builder::new()
      .name("mr-postprocess".into())
      .spawn(move || {
        let runner = Runner {
          home,
          config,
          worker,
          opts,
          shared: Arc::clone(&s),
        };
        runner.run_loop();
      })
      .expect("spawn post-process thread");
    Self { shared }
  }

  // START_METHOD_enqueue
  /// false — такая же задача уже в очереди или выполняется.
  pub fn enqueue(&self, job: PostJob) -> bool {
    let mut st = self.shared.state.lock().unwrap();
    let id = job.meeting_id();
    let running_same = st
      .current_job
      .as_ref()
      .is_some_and(|j| j.meeting_id() == id && j.kind() == job.kind());
    let queued_same = st.pending.iter().any(|j| j.meeting_id() == id && j.kind() == job.kind());
    if running_same || queued_same {
      tracing::info!(
        target: "Core",
        meeting_id = %id,
        kind = job.kind(),
        branch = "post_dedup",
        "[Core][postProcess][BLOCK_POST_DEDUP] job already pending"
      );
      return false;
    }
    tracing::info!(
      target: "Core",
      meeting_id = %id,
      job = ?job,
      branch = "post_enqueue",
      "[Core][postProcess][BLOCK_POST_ENQUEUE] job queued"
    );
    st.pending.push_back(job);
    self.shared.wake.notify_all();
    true
  }
  // END_METHOD_enqueue

  pub fn snapshot(&self) -> Option<PostSnapshot> {
    let st = self.shared.state.lock().unwrap();
    st.current.clone().map(|mut c| {
      c.queued = st.pending.len();
      c
    })
  }

  pub fn is_idle(&self) -> bool {
    let st = self.shared.state.lock().unwrap();
    st.current.is_none() && st.pending.is_empty()
  }

  /// Останавливает поток после текущего шага (незавершённое продолжится при следующем запуске).
  pub fn shutdown(&self) {
    let mut st = self.shared.state.lock().unwrap();
    st.stopped = true;
    self.shared.wake.notify_all();
  }

  /// Для тестов и CLI: ждать опустошения очереди.
  pub fn wait_idle(&self, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
      if self.is_idle() {
        return true;
      }
      std::thread::sleep(Duration::from_millis(20));
    }
    self.is_idle()
  }
}
// END_CLASS_PostProcessQueue

struct Runner {
  home: PathBuf,
  config: ConfigProvider,
  worker: Arc<dyn WorkerApi>,
  opts: QueueOptions,
  shared: Arc<Shared>,
}

impl Runner {
  fn run_loop(&self) {
    loop {
      let job = {
        let mut st = self.shared.state.lock().unwrap();
        loop {
          if st.stopped {
            return;
          }
          if let Some(job) = st.pending.pop_front() {
            st.current = Some(PostSnapshot {
              meeting_id: job.meeting_id(),
              stage: MeetingStatus::Finalizing,
              progress: 0,
              queued: st.pending.len(),
            });
            st.current_job = Some(job.clone());
            break job;
          }
          st = self.shared.wake.wait(st).unwrap();
        }
      };
      let config = (self.config)();
      let storage = MeetingStorage::new(&config, &self.home);
      let id = job.meeting_id();
      let result = match &job {
        PostJob::Process { finalize, transcribe, .. } => {
          self.process(&storage, &config, id, *finalize, *transcribe)
        }
        PostJob::Summarize { template, .. } => self.summarize(&storage, &config, id, template.clone()),
      };
      if let Err(e) = result {
        // START_BLOCK_POST_FAIL
        let msg = e.to_string();
        tracing::warn!(
          target: "Core",
          meeting_id = %id,
          error = %msg,
          branch = "post_fail",
          "[Core][postProcess][BLOCK_POST_FAIL] post-processing failed"
        );
        let _ = mark_error(&storage, id, &msg);
        // END_BLOCK_POST_FAIL
      }
      let mut st = self.shared.state.lock().unwrap();
      st.current = None;
      st.current_job = None;
    }
  }

  fn set_stage(&self, storage: &MeetingStorage, id: Uuid, stage: MeetingStatus) -> Result<(), CoreError> {
    storage.update_status(id, stage)?;
    if let Some(c) = self.shared.state.lock().unwrap().current.as_mut() {
      c.stage = stage;
      c.progress = 0;
    }
    Ok(())
  }

  fn set_progress(&self, p: u8) {
    if let Some(c) = self.shared.state.lock().unwrap().current.as_mut() {
      c.progress = p;
    }
  }

  // START_METHOD_process
  fn process(
    &self,
    storage: &MeetingStorage,
    config: &AppConfig,
    id: Uuid,
    finalize: bool,
    transcribe: bool,
  ) -> Result<(), CoreError> {
    let (folder, mut record) = storage.get_meeting(id)?;
    record.errors.clear();
    record.stt.error = None;
    storage.save_meeting(&folder, &record)?;
    if finalize || !folder.join("audio").join("mic.wav").is_file() {
      self.set_stage(storage, id, MeetingStatus::Finalizing)?;
      finalize_audio(&folder, &config.audio)?;
      tracing::info!(
        target: "Core",
        meeting_id = %id,
        branch = "post_finalize_ok",
        "[Core][postProcess][BLOCK_POST_FINALIZE_OK] audio tracks written"
      );
    }
    if !(transcribe && config.stt.enabled) {
      storage.update_status(id, MeetingStatus::Ready)?;
      tracing::info!(
        target: "Core",
        meeting_id = %id,
        branch = "post_record_only",
        "[Core][postProcess][BLOCK_POST_RECORD_ONLY] STT disabled, meeting ready"
      );
      return Ok(());
    }
    self.set_stage(storage, id, MeetingStatus::Transcribing)?;
    let dir = folder.to_string_lossy().into_owned();
    let variant = mr_config::normalize_model_variant(&config.stt.model_variant).to_string();
    let job = self.run_worker_job(storage, config, id, || self.worker.start_transcribe(&dir, &variant))?;
    {
      let (folder, mut record) = storage.get_meeting(id)?;
      record.stt.model_variant = variant.clone();
      record.stt.progress_percent = 100;
      storage.save_meeting(&folder, &record)?;
    }
    tracing::info!(
      target: "Core",
      meeting_id = %id,
      result = ?job.result,
      branch = "post_transcribe_ok",
      "[Core][postProcess][BLOCK_POST_TRANSCRIBE_OK] transcript ready"
    );
    if config.llm.enabled && config.summary.auto_after_transcribe {
      return self.summarize(storage, config, id, None);
    }
    storage.update_status(id, MeetingStatus::Ready)?;
    Ok(())
  }
  // END_METHOD_process

  // START_METHOD_summarize
  fn summarize(
    &self,
    storage: &MeetingStorage,
    config: &AppConfig,
    id: Uuid,
    template: Option<String>,
  ) -> Result<(), CoreError> {
    let (folder, _) = storage.get_meeting(id)?;
    if !folder.join("transcript").join("merged.json").is_file() {
      return Err(CoreError::Pipeline("нет транскрипта — сначала транскрибируйте встречу".into()));
    }
    self.set_stage(storage, id, MeetingStatus::Summarizing)?;
    let dir = folder.to_string_lossy().into_owned();
    let tpl = template.unwrap_or_else(|| config.summary.default_template.clone());
    let llm = crate::orchestrator::llm_overrides_json(config);
    self.run_worker_job(storage, config, id, || self.worker.start_summarize(&dir, &tpl, &llm))?;
    let (folder, mut record) = storage.get_meeting(id)?;
    record.llm.template = tpl;
    record.llm.enabled = config.llm.enabled;
    record.llm.model = config.llm.model.clone();
    record.llm.last_summary_at = Some(chrono::Local::now().to_rfc3339());
    storage.save_meeting(&folder, &record)?;
    storage.update_status(id, MeetingStatus::Ready)?;
    tracing::info!(
      target: "Core",
      meeting_id = %id,
      branch = "post_summarize_ok",
      "[Core][postProcess][BLOCK_POST_SUMMARIZE_OK] summary ready"
    );
    Ok(())
  }
  // END_METHOD_summarize

  // START_METHOD_run_worker_job
  /// Ставит задачу и ждёт завершения; пересоздаёт её, если воркер перезапустился (404).
  fn run_worker_job(
    &self,
    storage: &MeetingStorage,
    config: &AppConfig,
    id: Uuid,
    submit: impl Fn() -> anyhow::Result<JobStatus>,
  ) -> Result<JobStatus, CoreError> {
    // Постановка (и повторная после перезапуска воркера) — с одним и тем же бюджетом ожидания.
    let submit_with_retry = || -> Result<JobStatus, CoreError> {
      let since = Instant::now();
      loop {
        match self.worker.ensure(config).and_then(|_| submit()) {
          Ok(j) => return Ok(j),
          Err(e) if since.elapsed() >= self.opts.worker_unreachable_limit => {
            return Err(CoreError::Pipeline(format!("STT-воркер недоступен: {e}")));
          }
          Err(_) => std::thread::sleep(self.opts.poll_interval),
        }
      }
    };
    let mut resubmits = 0u32;
    let mut unreachable_since: Option<Instant> = None;
    let mut job = submit_with_retry()?;
    let mut last_saved = 0u8;
    let mut last_change = Instant::now();
    let mut last_seen = (job.state.clone(), job.progress, job.message.clone());
    loop {
      if job.is_finished() {
        break;
      }
      // START_BLOCK_JOB_STALL_GUARD
      if last_change.elapsed() >= self.opts.stall_limit {
        tracing::warn!(target: "Core", meeting_id = %id, job_id = %job.id, branch = "post_job_stalled",
          "[Core][postProcess][BLOCK_POST_JOB_STALLED] worker job made no progress");
        return Err(CoreError::Pipeline(format!(
          "обработка зависла: нет прогресса {} мин (этап «{}»)",
          self.opts.stall_limit.as_secs() / 60,
          job.message
        )));
      }
      // END_BLOCK_JOB_STALL_GUARD
      std::thread::sleep(self.opts.poll_interval);
      match self.worker.job_status(&job.id) {
        Ok(Some(j)) => {
          unreachable_since = None;
          job = j;
          let seen = (job.state.clone(), job.progress, job.message.clone());
          if seen != last_seen {
            last_seen = seen;
            last_change = Instant::now();
          }
          self.set_progress(job.progress);
          if job.kind == "transcribe" && job.progress >= last_saved.saturating_add(5) {
            last_saved = job.progress;
            if let Ok((folder, mut record)) = storage.get_meeting(id) {
              record.stt.progress_percent = job.progress.min(99);
              let _ = storage.save_meeting(&folder, &record);
            }
          }
        }
        Ok(None) => {
          resubmits += 1;
          tracing::warn!(
            target: "Core",
            meeting_id = %id,
            resubmits,
            branch = "post_job_lost",
            "[Core][postProcess][BLOCK_POST_JOB_LOST] worker forgot job (restarted), resubmitting"
          );
          if resubmits > 3 {
            return Err(CoreError::Pipeline("воркер несколько раз перезапустился во время обработки".into()));
          }
          job = submit_with_retry()?;
          last_change = Instant::now();
        }
        Err(e) => {
          let since = *unreachable_since.get_or_insert_with(Instant::now);
          if since.elapsed() >= self.opts.worker_unreachable_limit {
            return Err(CoreError::Pipeline(format!("STT-воркер перестал отвечать: {e}")));
          }
          let _ = self.worker.ensure(config);
        }
      }
    }
    if job.state == "error" {
      return Err(CoreError::Pipeline(job.error.clone().unwrap_or_else(|| "ошибка воркера".into())));
    }
    Ok(job)
  }
  // END_METHOD_run_worker_job
}

/// Ошибка из-за недоступного воркера (упал Docker/процесс), а не из-за самой встречи —
/// такую встречу безопасно перерасшифровать, когда воркер вернётся.
pub fn is_worker_outage(msg: &str) -> bool {
  ["STT-воркер недоступен", "STT-воркер перестал отвечать", "воркер несколько раз перезапустился"]
    .iter()
    .any(|m| msg.contains(m))
}

fn mark_error(storage: &MeetingStorage, id: Uuid, msg: &str) -> Result<(), CoreError> {
  let (folder, mut record) = storage.get_meeting(id)?;
  if record.status == MeetingStatus::Transcribing {
    record.stt.error = Some(msg.to_string());
  }
  record.errors.push(msg.to_string());
  storage.save_meeting(&folder, &record)?;
  storage.update_status(id, MeetingStatus::Error)?;
  Ok(())
}

fn list_wav_chunks(dir: &Path) -> Vec<PathBuf> {
  let mut paths: Vec<PathBuf> = std::fs::read_dir(dir)
    .into_iter()
    .flatten()
    .filter_map(|e| e.ok())
    .map(|e| e.path())
    .filter(|p| p.extension().is_some_and(|x| x == "wav"))
    .collect();
  paths.sort();
  paths
}

// START_FUNCTION_finalize_audio
/// Склеивает rolling chunks в audio/*.wav. Без чанков — допустим уже готовый audio/mic.wav (импорт файла).
pub fn finalize_audio(folder: &Path, audio: &AudioConfig) -> Result<(), CoreError> {
  let audio_dir = folder.join("audio");
  std::fs::create_dir_all(&audio_dir).map_err(|e| CoreError::Pipeline(format!("audio dir: {e}")))?;
  let mut any = false;
  for track in ["mic", "system"] {
    let chunks = list_wav_chunks(&folder.join("chunks").join(track));
    let out = audio_dir.join(format!("{track}.wav"));
    if chunks.is_empty() {
      any |= out.is_file();
      continue;
    }
    // Встречи до Phase-RW писались окнами с перекрытием — склеиваем без удвоения.
    let overlap = mr_recorder::read_chunk_sidecar_meta(&chunks[0])
      .map(|m| m.overlap_sec.round() as u32)
      .unwrap_or(0);
    let res = if overlap > 0 {
      mr_recorder::concat_hop_wav_chunks(&chunks, &out, audio.sample_rate, overlap)
    } else {
      mr_recorder::concat_wav_chunks(&chunks, &out, audio.sample_rate)
    };
    res.map_err(|e| CoreError::Pipeline(format!("склейка {track}: {e}")))?;
    any = true;
  }
  if !any {
    // Источник Толка: звук — пер-спикерные audio/<track>.wav (+ audio/ktalk.json),
    // rolling-чанков/mic.wav нет и не должно быть. Склеивать нечего — уже финализировано.
    if audio_dir.join("ktalk.json").is_file() {
      return Ok(());
    }
    return Err(CoreError::Pipeline("нет аудио: ни чанков, ни audio/mic.wav".into()));
  }
  let (mic, sys) = (audio_dir.join("mic.wav"), audio_dir.join("system.wav"));
  if audio.write_mixed_wav && mic.is_file() && sys.is_file() {
    if let Err(e) = mr_recorder::mix_dual_wav(&mic, &sys, &audio_dir.join("mixed.wav"), audio.sample_rate) {
      tracing::warn!(
        target: "Core",
        error = %e,
        branch = "mixed_fail",
        "[Core][postProcess][BLOCK_MIXED_WAV_FAIL] mixed.wav skipped"
      );
    }
  }
  Ok(())
}
// END_FUNCTION_finalize_audio

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::atomic::{AtomicU32, Ordering};

  struct MockWorker {
    fail_transcribe: bool,
    never_finish: bool,
    polls: AtomicU32,
    forget_once: AtomicU32,
    submitted: Mutex<Vec<String>>,
  }

  impl MockWorker {
    fn new(fail_transcribe: bool) -> Arc<Self> {
      Arc::new(Self {
        fail_transcribe,
        never_finish: false,
        polls: AtomicU32::new(0),
        forget_once: AtomicU32::new(0),
        submitted: Mutex::new(Vec::new()),
      })
    }
    fn job(kind: &str, state: &str, progress: u8, error: Option<&str>) -> JobStatus {
      JobStatus {
        id: format!("{kind}-1"),
        kind: kind.into(),
        state: state.into(),
        progress,
        message: String::new(),
        error: error.map(String::from),
        result: None,
      }
    }
  }

  impl WorkerApi for MockWorker {
    fn ensure(&self, _config: &AppConfig) -> anyhow::Result<()> {
      Ok(())
    }
    fn start_transcribe(&self, meeting_dir: &str, _variant: &str) -> anyhow::Result<JobStatus> {
      self.submitted.lock().unwrap().push(format!("transcribe:{meeting_dir}"));
      let tdir = Path::new(meeting_dir).join("transcript");
      std::fs::create_dir_all(&tdir)?;
      std::fs::write(tdir.join("merged.json"), "{\"segments\":[]}")?;
      Ok(Self::job("transcribe", "queued", 0, None))
    }
    fn start_summarize(&self, meeting_dir: &str, template: &str, _llm: &serde_json::Value) -> anyhow::Result<JobStatus> {
      self.submitted.lock().unwrap().push(format!("summarize:{template}:{meeting_dir}"));
      Ok(Self::job("summarize", "queued", 0, None))
    }
    fn job_status(&self, job_id: &str) -> anyhow::Result<Option<JobStatus>> {
      if self.forget_once.swap(0, Ordering::SeqCst) == 1 {
        return Ok(None);
      }
      let n = self.polls.fetch_add(1, Ordering::SeqCst);
      let kind = job_id.split('-').next().unwrap_or("transcribe");
      if n < 2 || self.never_finish {
        return Ok(Some(Self::job(kind, "running", 40, None)));
      }
      if kind == "transcribe" && self.fail_transcribe {
        return Ok(Some(Self::job(kind, "error", 40, Some("модель не скачана"))));
      }
      Ok(Some(Self::job(kind, "done", 100, None)))
    }
  }

  fn setup(llm: bool) -> (tempfile::TempDir, AppConfig, MeetingStorage, Uuid, PathBuf) {
    let tmp = tempfile::TempDir::new().unwrap();
    let mut cfg = AppConfig::default();
    cfg.storage.meetings_dir = tmp.path().join("meetings").to_string_lossy().into_owned();
    cfg.stt.enabled = true;
    cfg.llm.enabled = llm;
    cfg.summary.auto_after_transcribe = llm;
    let storage = MeetingStorage::new(&cfg, tmp.path());
    let rec = storage.create_meeting(Some("Тест"), "api", &cfg).unwrap();
    let (folder, _) = storage.get_meeting(rec.id).unwrap();
    for track in ["mic", "system"] {
      for i in 1..=2 {
        let p = folder.join("chunks").join(track).join(format!("{i:06}.wav"));
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        mr_recorder::write_pcm_wav(&p, &vec![100i16; 16_000], 16_000, 1).unwrap();
      }
    }
    storage.update_status(rec.id, MeetingStatus::Finalizing).unwrap();
    (tmp, cfg, storage, rec.id, folder)
  }

  fn queue(tmp: &Path, cfg: &AppConfig, worker: Arc<dyn WorkerApi>) -> PostProcessQueue {
    let c = cfg.clone();
    PostProcessQueue::start(
      tmp.to_path_buf(),
      Arc::new(move || c.clone()),
      worker,
      QueueOptions {
        poll_interval: Duration::from_millis(5),
        worker_unreachable_limit: Duration::from_millis(200), stall_limit: Duration::from_secs(5)
      },
    )
  }

  #[test]
  fn post_process_success_reaches_ready_with_audio() {
    let (tmp, cfg, storage, id, folder) = setup(false);
    let worker = MockWorker::new(false);
    let q = queue(tmp.path(), &cfg, worker.clone());
    assert!(q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true }));
    assert!(q.wait_idle(Duration::from_secs(5)));
    let (_, rec) = storage.get_meeting(id).unwrap();
    assert_eq!(rec.status, MeetingStatus::Ready);
    assert_eq!(rec.stt.progress_percent, 100);
    assert!(rec.errors.is_empty());
    assert_eq!(mr_recorder::wav_duration_sec(&folder.join("audio/mic.wav")).unwrap(), 2.0);
    assert!(folder.join("audio/mixed.wav").is_file());
    assert_eq!(worker.submitted.lock().unwrap().len(), 1);
  }

  #[test]
  fn post_process_worker_error_sets_error_status() {
    let (tmp, cfg, storage, id, _) = setup(false);
    let q = queue(tmp.path(), &cfg, MockWorker::new(true));
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    let (_, rec) = storage.get_meeting(id).unwrap();
    assert_eq!(rec.status, MeetingStatus::Error);
    assert_eq!(rec.errors, vec!["модель не скачана".to_string()]);
    assert_eq!(rec.stt.error.as_deref(), Some("модель не скачана"));
  }

  #[test]
  fn post_process_resubmits_when_worker_forgets_job() {
    let (tmp, cfg, storage, id, _) = setup(false);
    let worker = MockWorker::new(false);
    worker.forget_once.store(1, Ordering::SeqCst);
    let q = queue(tmp.path(), &cfg, worker.clone());
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    assert_eq!(storage.get_meeting(id).unwrap().1.status, MeetingStatus::Ready);
    assert_eq!(worker.submitted.lock().unwrap().len(), 2);
  }

  #[test]
  fn post_process_auto_summary_when_llm_enabled() {
    let (tmp, cfg, storage, id, _) = setup(true);
    let worker = MockWorker::new(false);
    let q = queue(tmp.path(), &cfg, worker.clone());
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    let (_, rec) = storage.get_meeting(id).unwrap();
    assert_eq!(rec.status, MeetingStatus::Ready);
    assert!(rec.llm.last_summary_at.is_some());
    let subs = worker.submitted.lock().unwrap().clone();
    assert!(subs[1].starts_with("summarize:default:"));
  }

  #[test]
  fn post_process_without_audio_is_error_not_stuck() {
    let (tmp, cfg, storage, id, folder) = setup(false);
    std::fs::remove_dir_all(folder.join("chunks")).unwrap();
    let q = queue(tmp.path(), &cfg, MockWorker::new(false));
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    let (_, rec) = storage.get_meeting(id).unwrap();
    assert_eq!(rec.status, MeetingStatus::Error);
    assert!(rec.errors[0].contains("нет аудио"));
  }

  #[test]
  fn post_process_record_only_when_stt_disabled() {
    let (tmp, mut cfg, storage, id, folder) = setup(false);
    cfg.stt.enabled = false;
    let worker = MockWorker::new(false);
    let q = queue(tmp.path(), &cfg, worker.clone());
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    assert_eq!(storage.get_meeting(id).unwrap().1.status, MeetingStatus::Ready);
    assert!(folder.join("audio/system.wav").is_file());
    assert!(worker.submitted.lock().unwrap().is_empty());
  }

  #[test]
  fn post_process_stalled_job_becomes_error_and_queue_continues() {
    let (tmp, cfg, storage, id, _) = setup(false);
    let worker = Arc::new(MockWorker {
      fail_transcribe: false,
      never_finish: true,
      polls: AtomicU32::new(0),
      forget_once: AtomicU32::new(0),
      submitted: Mutex::new(Vec::new()),
    });
    let c = cfg.clone();
    let q = PostProcessQueue::start(
      tmp.path().to_path_buf(),
      Arc::new(move || c.clone()),
      worker,
      QueueOptions {
        poll_interval: Duration::from_millis(5),
        worker_unreachable_limit: Duration::from_millis(200),
        stall_limit: Duration::from_millis(150),
      },
    );
    q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
    assert!(q.wait_idle(Duration::from_secs(5)));
    let (_, rec) = storage.get_meeting(id).unwrap();
    assert_eq!(rec.status, MeetingStatus::Error);
    assert!(rec.errors[0].contains("зависла"), "{:?}", rec.errors);
  }

  #[test]
  fn enqueue_dedups_same_pending_job() {
    let (tmp, cfg, _storage, id, _) = setup(false);
    let q = PostProcessQueue {
      shared: Arc::new(Shared {
        state: Mutex::new(QueueState { pending: VecDeque::new(), current: None, current_job: None, stopped: true }),
        wake: Condvar::new(),
      }),
    };
    let _ = (tmp, cfg);
    let job = PostJob::Process { meeting_id: id, finalize: true, transcribe: true };
    assert!(q.enqueue(job.clone()));
    assert!(!q.enqueue(job));
    assert!(q.enqueue(PostJob::Summarize { meeting_id: id, template: None }));
  }
}
