//! START_MODULE_CONTRACT
//!   PURPOSE: Кэш состояния для GET /health без блокировки ядра.
//!   SCOPE: HealthCache, sync_core, кэш статуса воркера (≤ 1 запрос / 5 с).
//!   DEPENDS: M-CORE
//!   LINKS: M-API, RW-304
//! END_MODULE_CONTRACT

use std::sync::Mutex;
use std::time::{Duration, Instant};

use mr_core::MeetingState;
use uuid::Uuid;

#[derive(Clone)]
pub struct HealthSnapshot {
  pub state_str: String,
  pub active_meeting_id: Option<Uuid>,
  pub loopback_warning: Option<String>,
  pub worker: serde_json::Value,
}

pub struct HealthCache {
  snapshot: HealthSnapshot,
  worker_fetched_at: Option<Instant>,
}

impl HealthCache {
  pub fn new() -> Self {
    Self {
      snapshot: HealthSnapshot {
        state_str: MeetingState::Idle.as_api_str().into(),
        active_meeting_id: None,
        loopback_warning: None,
        worker: serde_json::json!({ "status": "unknown", "model_loaded": false }),
      },
      worker_fetched_at: None,
    }
  }

  pub fn snapshot(&self) -> HealthSnapshot {
    self.snapshot.clone()
  }

  pub fn should_refresh_worker(&self) -> bool {
    self
      .worker_fetched_at
      .map(|t| t.elapsed() > Duration::from_secs(5))
      .unwrap_or(true)
  }

  pub fn set_worker(&mut self, worker: serde_json::Value) {
    self.snapshot.worker = worker;
    self.worker_fetched_at = Some(Instant::now());
  }
}

pub type SharedHealthCache = std::sync::Arc<Mutex<HealthCache>>;

pub fn sync_core(cache: &SharedHealthCache, core: &mr_core::CoreOrchestrator) {
  let (state, active) = core.health_snapshot();
  if let Ok(mut g) = cache.lock() {
    g.snapshot.state_str = state.as_api_str().into();
    g.snapshot.active_meeting_id = active;
    g.snapshot.loopback_warning = active.and(core.loopback_warning().map(String::from));
  }
}
