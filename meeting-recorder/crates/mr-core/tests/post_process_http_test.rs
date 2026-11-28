//! Очередь + настоящий WorkerClient против HTTP-заглушки воркера (/jobs/*).
use std::sync::Arc;
use std::time::Duration;

use mr_config::AppConfig;
use mr_core::{recover_incomplete, PostJob, PostProcessQueue, QueueOptions, WorkerApi};
use mr_ipc::{JobStatus, WorkerClient};
use mr_storage::{MeetingStatus, MeetingStorage};
use tempfile::TempDir;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// Как RealWorker, но без запуска процесса и с адресом заглушки.
struct StubWorker(WorkerClient);

impl WorkerApi for StubWorker {
  fn ensure(&self, _c: &AppConfig) -> anyhow::Result<()> {
    self.0.health().map(|_| ())
  }
  fn start_transcribe(&self, dir: &str, variant: &str) -> anyhow::Result<JobStatus> {
    self.0.start_transcribe_job(dir, Some(variant))
  }
  fn start_summarize(&self, dir: &str, tpl: &str, llm: &serde_json::Value) -> anyhow::Result<JobStatus> {
    self.0.start_summarize_job(dir, Some(tpl), Some(llm))
  }
  fn job_status(&self, id: &str) -> anyhow::Result<Option<JobStatus>> {
    self.0.job_status(id)
  }
}

fn job(kind: &str, state: &str, error: Option<&str>) -> serde_json::Value {
  serde_json::json!({ "id": format!("{kind}-1"), "kind": kind, "meeting_dir": "x", "state": state,
    "progress": if state == "done" { 100 } else { 10 }, "message": "", "error": error, "result": null })
}

async fn stub(transcribe_state: &str, error: Option<&str>) -> MockServer {
  let server = MockServer::start().await;
  Mock::given(method("GET")).and(path("/health"))
    .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ "status": "ok" })))
    .mount(&server).await;
  Mock::given(method("POST")).and(path("/jobs/transcribe"))
    .respond_with(ResponseTemplate::new(202).set_body_json(job("transcribe", "queued", None)))
    .mount(&server).await;
  Mock::given(method("GET")).and(path("/jobs/transcribe-1"))
    .respond_with(ResponseTemplate::new(200).set_body_json(job("transcribe", transcribe_state, error)))
    .mount(&server).await;
  server
}

fn meeting_with_chunks(tmp: &TempDir, status: MeetingStatus) -> (AppConfig, MeetingStorage, uuid::Uuid) {
  let mut cfg = AppConfig::default();
  cfg.stt.enabled = true;
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let rec = storage.create_meeting(Some("HTTP"), "api", &cfg).unwrap();
  let (folder, _) = storage.get_meeting(rec.id).unwrap();
  let chunk = folder.join("chunks/mic/000001.wav");
  std::fs::create_dir_all(chunk.parent().unwrap()).unwrap();
  mr_recorder::write_pcm_wav(&chunk, &[1i16; 1600], 16_000, 1).unwrap();
  storage.update_status(rec.id, status).unwrap();
  (cfg, storage, rec.id)
}

fn queue_for(tmp: &TempDir, cfg: &AppConfig, server: &MockServer) -> PostProcessQueue {
  let c = cfg.clone();
  PostProcessQueue::start(
    tmp.path().to_path_buf(),
    Arc::new(move || c.clone()),
    Arc::new(StubWorker(WorkerClient::with_base_url(server.uri()))),
    QueueOptions { poll_interval: Duration::from_millis(10), worker_unreachable_limit: Duration::from_secs(1), stall_limit: Duration::from_secs(5) },
  )
}

#[test]
fn http_pipeline_done_marks_ready() {
  let rt = tokio::runtime::Runtime::new().unwrap();
  let server = rt.block_on(stub("done", None));
  let tmp = TempDir::new().unwrap();
  let (cfg, storage, id) = meeting_with_chunks(&tmp, MeetingStatus::Finalizing);
  let q = queue_for(&tmp, &cfg, &server);
  q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
  assert!(q.wait_idle(Duration::from_secs(10)));
  let (folder, rec) = storage.get_meeting(id).unwrap();
  assert_eq!(rec.status, MeetingStatus::Ready);
  assert!(folder.join("audio/mic.wav").is_file());
}

#[test]
fn http_pipeline_worker_error_marks_error_with_message() {
  let rt = tokio::runtime::Runtime::new().unwrap();
  let server = rt.block_on(stub("error", Some("модель не скачана")));
  let tmp = TempDir::new().unwrap();
  let (cfg, storage, id) = meeting_with_chunks(&tmp, MeetingStatus::Finalizing);
  let q = queue_for(&tmp, &cfg, &server);
  q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
  assert!(q.wait_idle(Duration::from_secs(10)));
  let (_, rec) = storage.get_meeting(id).unwrap();
  assert_eq!(rec.status, MeetingStatus::Error);
  assert_eq!(rec.errors, vec!["модель не скачана".to_string()]);
}

#[test]
fn http_pipeline_unreachable_worker_is_error_not_stuck() {
  let tmp = TempDir::new().unwrap();
  let (cfg, storage, id) = meeting_with_chunks(&tmp, MeetingStatus::Finalizing);
  let c = cfg.clone();
  let q = PostProcessQueue::start(
    tmp.path().to_path_buf(),
    Arc::new(move || c.clone()),
    Arc::new(StubWorker(WorkerClient::with_base_url("http://127.0.0.1:9".into()))),
    QueueOptions { poll_interval: Duration::from_millis(10), worker_unreachable_limit: Duration::from_millis(200), stall_limit: Duration::from_secs(5) },
  );
  q.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
  assert!(q.wait_idle(Duration::from_secs(20)));
  let (_, rec) = storage.get_meeting(id).unwrap();
  assert_eq!(rec.status, MeetingStatus::Error);
  assert!(rec.errors[0].contains("недоступен"), "{:?}", rec.errors);
}

#[test]
fn recovery_requeues_crashed_recording() {
  let rt = tokio::runtime::Runtime::new().unwrap();
  let server = rt.block_on(stub("done", None));
  let tmp = TempDir::new().unwrap();
  let (cfg, storage, id) = meeting_with_chunks(&tmp, MeetingStatus::Recording);
  let q = queue_for(&tmp, &cfg, &server);
  assert_eq!(recover_incomplete(&storage, &q, None), 1);
  assert!(q.wait_idle(Duration::from_secs(10)));
  let (folder, rec) = storage.get_meeting(id).unwrap();
  assert_eq!(rec.status, MeetingStatus::Ready);
  assert!(folder.join("audio/mic.wav").is_file());
  // Активную запись восстановление не трогает.
  let (_, _, other) = meeting_with_chunks(&tmp, MeetingStatus::Recording);
  assert_eq!(recover_incomplete(&storage, &q, Some(other)), 0);
}
