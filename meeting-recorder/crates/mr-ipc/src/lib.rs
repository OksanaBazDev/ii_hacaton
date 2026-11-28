//! START_MODULE_CONTRACT
//!   PURPOSE: HTTP клиент к Python worker (127.0.0.1:17341) и управление его процессом.
//!   SCOPE: ensure_worker, health, задачи transcribe/summarize (постановка + статус).
//!   DEPENDS: M-CONFIG
//!   LINKS: M-IPC, M-PY-WORKER, V-M-IPC, RW-301, docs/openapi-worker.yaml
//! END_MODULE_CONTRACT
//!
//! START_CHANGE_SUMMARY
//!   Phase-RW: transcribe_chunk/merge_transcript/summarize (синхронные, 30–180 с таймауты) заменены
//!   фоновыми задачами воркера. Любой HTTP-вызов — не дольше REQUEST_TIMEOUT.
//!   Linux/Docker: адрес воркера можно задать через MR_WORKER_URL (контейнер `worker`).
//! END_CHANGE_SUMMARY

mod worker_registry;
mod worker_spawn;

use std::time::Duration;

use mr_config::ApiConfig;
use serde::{Deserialize, Serialize};

pub use worker_registry::{
  cleanup_stale_workers, lock_path as worker_lock_path, stop_all_workers, worker_is_external,
  WorkerLockRecord,
};
pub use worker_spawn::{ensure_worker, stop_worker, wait_for_worker_healthy};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
pub struct WorkerHealth {
  pub status: String,
  pub version: Option<String>,
  pub model_variant: Option<String>,
  /// Файлы модели скачаны.
  pub model_loaded: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct JobStatus {
  pub id: String,
  pub kind: String,
  pub state: String,
  pub progress: u8,
  pub message: String,
  pub error: Option<String>,
  pub result: Option<serde_json::Value>,
}

impl JobStatus {
  pub fn is_finished(&self) -> bool {
    self.state == "done" || self.state == "error"
  }
}

#[derive(Debug, Serialize)]
struct TranscribeJobRequest<'a> {
  meeting_dir: &'a str,
  #[serde(skip_serializing_if = "Option::is_none")]
  variant: Option<&'a str>,
}

#[derive(Debug, Serialize)]
struct SummarizeJobRequest<'a> {
  meeting_dir: &'a str,
  #[serde(skip_serializing_if = "Option::is_none")]
  template: Option<&'a str>,
  #[serde(skip_serializing_if = "Option::is_none")]
  llm_overrides: Option<&'a serde_json::Value>,
}

pub struct WorkerClient {
  base_url: String,
  http: reqwest::blocking::Client,
}

impl WorkerClient {
  /// START_METHOD_new
  /// START_CONTRACT: new
  ///   PURPOSE: Клиент воркера: адрес из конфига или MR_WORKER_URL (Docker: воркер в отдельном контейнере).
  ///   INPUTS: { api: &ApiConfig - host/open_worker_port }
  ///   OUTPUTS: WorkerClient
  ///   SIDE_EFFECTS: читает env MR_WORKER_URL
  ///   LINKS: M-IPC, docker/compose.linux.yml
  /// END_CONTRACT: new
  pub fn new(api: &ApiConfig) -> Self {
    // Docker/Linux: recorder и worker — разные контейнеры, api.host задаёт адрес bind API (0.0.0.0).
    // Явный адрес воркера важнее, иначе 0.0.0.0:17341 не выйдет за пределы своего netns.
    if let Ok(url) = std::env::var("MR_WORKER_URL") {
      let url = url.trim().trim_end_matches('/');
      if !url.is_empty() {
        tracing::info!(
          target: "IPC",
          url,
          branch = "worker_url_env",
          "[IPC][WorkerClient][BLOCK_WORKER_URL_ENV] using MR_WORKER_URL"
        );
        return Self::with_base_url(url.to_string());
      }
    }
    Self::with_base_url(format!("http://{}:{}", api.host, api.open_worker_port))
  }
  // END_METHOD_new

  pub fn with_base_url(base_url: String) -> Self {
    Self {
      base_url,
      http: reqwest::blocking::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .expect("http client"),
    }
  }

  // START_METHOD_health
  pub fn health(&self) -> anyhow::Result<WorkerHealth> {
    let url = format!("{}/health", self.base_url);
    match self.http.get(&url).send() {
      Ok(r) if r.status().is_success() => {
        let body: WorkerHealth = r.json()?;
        tracing::debug!(
          target: "IPC",
          branch = "health_ok",
          "[IPC][ensureWorker][BLOCK_HEALTH_OK] worker healthy"
        );
        Ok(body)
      }
      Ok(r) => {
        tracing::warn!(
          target: "IPC",
          status = %r.status(),
          branch = "health_fail",
          "[IPC][ensureWorker][BLOCK_HEALTH_FAIL] worker bad status"
        );
        anyhow::bail!("worker health status {}", r.status())
      }
      Err(e) => {
        tracing::debug!(
          target: "IPC",
          error = %e,
          branch = "health_unreachable",
          "[IPC][ensureWorker][BLOCK_HEALTH_FAIL] worker unreachable"
        );
        Err(e.into())
      }
    }
  }
  // END_METHOD_health

  fn post_job<T: Serialize>(&self, path: &str, body: &T) -> anyhow::Result<JobStatus> {
    let url = format!("{}{path}", self.base_url);
    let resp = self.http.post(&url).json(body).send()?;
    if !resp.status().is_success() {
      let status = resp.status();
      let detail = resp.text().unwrap_or_default();
      tracing::warn!(
        target: "IPC",
        %status,
        path,
        branch = "job_submit_fail",
        "[IPC][jobs][BLOCK_JOB_SUBMIT_FAIL] worker rejected job"
      );
      anyhow::bail!("worker {path}: HTTP {status} {detail}");
    }
    let job: JobStatus = resp.json()?;
    tracing::info!(
      target: "IPC",
      job_id = %job.id,
      kind = %job.kind,
      branch = "job_submit_ok",
      "[IPC][jobs][BLOCK_JOB_SUBMIT_OK] job accepted by worker"
    );
    Ok(job)
  }

  // START_METHOD_start_transcribe_job
  pub fn start_transcribe_job(&self, meeting_dir: &str, variant: Option<&str>) -> anyhow::Result<JobStatus> {
    self.post_job("/jobs/transcribe", &TranscribeJobRequest { meeting_dir, variant })
  }
  // END_METHOD_start_transcribe_job

  // START_METHOD_start_summarize_job
  pub fn start_summarize_job(
    &self,
    meeting_dir: &str,
    template: Option<&str>,
    llm_overrides: Option<&serde_json::Value>,
  ) -> anyhow::Result<JobStatus> {
    self.post_job(
      "/jobs/summarize",
      &SummarizeJobRequest {
        meeting_dir,
        template,
        llm_overrides,
      },
    )
  }
  // END_METHOD_start_summarize_job

  // START_METHOD_job_status
  /// `Ok(None)` — воркер не знает задачу (был перезапущен).
  pub fn job_status(&self, job_id: &str) -> anyhow::Result<Option<JobStatus>> {
    let url = format!("{}/jobs/{job_id}", self.base_url);
    let resp = self.http.get(&url).send()?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
      return Ok(None);
    }
    if !resp.status().is_success() {
      anyhow::bail!("job status HTTP {}", resp.status());
    }
    Ok(Some(resp.json()?))
  }
  // END_METHOD_job_status
}
