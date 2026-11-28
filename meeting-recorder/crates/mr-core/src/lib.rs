//! START_MODULE_CONTRACT
//!   PURPOSE: Ядро: запись встречи (CoreOrchestrator) и обработка после записи (PostProcessQueue).
//!   DEPENDS: M-CONFIG, M-STORAGE, M-RECORDER, M-AUDIO, M-IPC
//!   LINKS: M-CORE, V-M-CORE, Phase-RW
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   orchestrator   — start/pause/resume/stop одной активной записи
//!   post_process   — очередь: склейка → STT → summary → ready|error
//!   recovery       — поиск и автоматическое восстановление незавершённых встреч
//!   ingest_bridge  — поток записи кадров в rolling chunks
//!   capture        — обёртка над mr_audio::LiveCapture
//! END_MODULE_MAP

mod capture;
mod ingest_bridge;
mod orchestrator;
mod post_process;
mod recovery;
mod state;

pub use orchestrator::{llm_overrides_json, CoreError, CoreOrchestrator, StopRecordingOutcome};
pub use post_process::{
  finalize_audio, is_worker_outage, ConfigProvider, PostJob, PostProcessQueue, PostSnapshot, QueueOptions, RealWorker,
  WorkerApi,
};
pub use recovery::{
  log_recovery_offers_on_startup, mark_abandoned, recover_incomplete, scan_incomplete, IncompleteMeeting,
};
pub use state::MeetingState;
