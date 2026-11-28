//! START_MODULE_CONTRACT
//!   PURPOSE: Поиск незавершённых встреч после сбоя.
//!   LINKS: M-RECOVERY, V-M-RECOVERY
//! END_MODULE_CONTRACT

use std::path::Path;

use mr_config::load_config;
use mr_storage::{MeetingRecord, MeetingStatus, MeetingStorage, StorageError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncompleteMeeting {
  pub id: uuid::Uuid,
  pub status: MeetingStatus,
  pub folder: std::path::PathBuf,
}

/// START_METHOD_scan_incomplete
/// START_CONTRACT: scan_incomplete
///   PURPOSE: Находит встречи в незавершённых статусах для recovery UI.
///   OUTPUTS: список IncompleteMeeting
///   LINKS: P4-418, VF-006
/// END_CONTRACT: scan_incomplete
pub fn scan_incomplete(
  storage: &MeetingStorage,
) -> Result<Vec<IncompleteMeeting>, StorageError> {
  let index = storage.list_index()?;
  let mut out = Vec::new();
  for entry in index.meetings {
    if !is_incomplete_status(&entry.status) {
      continue;
    }
    let Ok((folder, meeting)) = storage.get_meeting(entry.id) else {
      tracing::warn!(
        target: "Recovery",
        meeting_id = %entry.id,
        branch = "skip_missing",
        "[Recovery][scanIncomplete][BLOCK_SKIP] meeting folder missing"
      );
      continue;
    };
    tracing::info!(
      target: "Recovery",
      meeting_id = %entry.id,
      status = ?meeting.status,
      branch = "incomplete_found",
      "[Recovery][scanIncomplete][BLOCK_OFFER_RECOVERY] incomplete meeting"
    );
    out.push(IncompleteMeeting {
      id: entry.id,
      status: meeting.status,
      folder,
    });
  }
  Ok(out)
}
/// END_METHOD_scan_incomplete

/// START_METHOD_log_recovery_offers_on_startup
pub fn log_recovery_offers_on_startup(home: &Path) {
  let Ok(cfg) = load_config(home) else {
    return;
  };
  let storage = MeetingStorage::new(&cfg, home);
  match scan_incomplete(&storage) {
    Ok(list) if list.is_empty() => {
      tracing::info!(
        target: "Recovery",
        branch = "none",
        "[Recovery][startup][BLOCK_RECOVERY_NONE] no incomplete meetings"
      );
    }
    Ok(list) => {
      tracing::info!(
        target: "Recovery",
        count = list.len(),
        branch = "offer",
        "[Recovery][startup][BLOCK_OFFER_RECOVERY] incomplete meetings on startup"
      );
      for m in &list {
        tracing::info!(
          target: "Recovery",
          meeting_id = %m.id,
          folder = %m.folder.display(),
          "[Recovery][startup][BLOCK_OFFER_RECOVERY] offer recovery"
        );
      }
    }
    Err(e) => {
      tracing::warn!(
        target: "Recovery",
        error = %e,
        branch = "scan_fail",
        "[Recovery][startup][BLOCK_RECOVERY_SCAN_FAIL] scan failed"
      );
    }
  }
}
/// END_METHOD_log_recovery_offers_on_startup

fn is_incomplete_status(status: &MeetingStatus) -> bool {
  matches!(
    status,
    MeetingStatus::Recording
      | MeetingStatus::Paused
      | MeetingStatus::Finalizing
      | MeetingStatus::Transcribing
      | MeetingStatus::Summarizing
  )
}

/// START_METHOD_recover_incomplete
/// START_CONTRACT: recover_incomplete
///   PURPOSE: После сбоя/выхода ставит незавершённые встречи в очередь обработки автоматически.
///   INPUTS: storage, очередь, id активной записи (её не трогаем)
///   OUTPUTS: число поставленных задач
///   LINKS: RW-303, docs/core-rework-plan.xml#DF-RW-RECOVER
/// END_CONTRACT: recover_incomplete
pub fn recover_incomplete(
  storage: &MeetingStorage,
  queue: &crate::PostProcessQueue,
  active: Option<uuid::Uuid>,
) -> usize {
  let list = match scan_incomplete(storage) {
    Ok(l) => l,
    Err(e) => {
      tracing::warn!(target: "Recovery", error = %e, branch = "scan_fail",
        "[Recovery][recover][BLOCK_RECOVERY_SCAN_FAIL] scan failed");
      return 0;
    }
  };
  let mut queued = 0;
  for m in list.into_iter().filter(|m| Some(m.id) != active) {
    // START_BLOCK_RECOVER_ONE
    let job = match m.status {
      MeetingStatus::Summarizing => crate::PostJob::Summarize { meeting_id: m.id, template: None },
      // Запись оборвалась (сбой/выход) или не успела обработаться: склеить чанки и распознать.
      _ => crate::PostJob::Process { meeting_id: m.id, finalize: true, transcribe: true },
    };
    if matches!(m.status, MeetingStatus::Recording | MeetingStatus::Paused) {
      let _ = storage.update_status(m.id, MeetingStatus::Finalizing);
    }
    if queue.enqueue(job) {
      queued += 1;
    }
    tracing::info!(target: "Recovery", meeting_id = %m.id, status = ?m.status, branch = "recover_enqueued",
      "[Recovery][recover][BLOCK_RECOVERY_ENQUEUE] incomplete meeting queued for processing");
    // END_BLOCK_RECOVER_ONE
  }
  queued
}
/// END_METHOD_recover_incomplete

/// START_METHOD_mark_abandoned
pub fn mark_abandoned(
  storage: &MeetingStorage,
  meeting_id: uuid::Uuid,
) -> Result<MeetingRecord, StorageError> {
  storage.update_status(meeting_id, MeetingStatus::Error)?;
  tracing::info!(
    target: "Recovery",
    meeting_id = %meeting_id,
    branch = "abandoned",
    "[Recovery][markAbandoned][BLOCK_RECOVERY_DISMISS] meeting marked error"
  );
  storage
    .get_meeting(meeting_id)
    .map(|(_, m)| m)
}
// END_METHOD_mark_abandoned
