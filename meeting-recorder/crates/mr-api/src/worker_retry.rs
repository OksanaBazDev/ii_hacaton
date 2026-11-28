// START_MODULE_CONTRACT
//   PURPOSE: Перерасшифровка встреч, упавших из-за недоступного воркера (Docker остановлен/перезапущен), когда он вернулся.
//   SCOPE: периодически: воркер отвечает на /health → встречи status=error с последней ошибкой «воркер недоступен»
//          → Process{transcribe}. Ошибки самой встречи (битый звук и т.п.) не повторяются.
//   DEPENDS: M-STORAGE (индекс, meeting.json), M-CORE (PostProcessQueue, is_worker_outage), M-IPC (health)
//   LINKS: M-API. WAV таких встреч janitor не трогает (он чистит только ready) — звук для повтора на месте;
//          распознанное до сбоя берётся из кэша воркера (stt_cache), повтор дешёвый.
// END_MODULE_CONTRACT

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use mr_config::ConfigCache;
use mr_core::{is_worker_outage, PostJob, PostProcessQueue};
use mr_ipc::WorkerClient;
use mr_storage::{MeetingStatus, MeetingStorage};
use uuid::Uuid;

const CHECK_EVERY: Duration = Duration::from_secs(60);

// START_FUNCTION_outage_victims
/// Встречи, последняя ошибка которых — недоступный воркер.
pub fn outage_victims(storage: &MeetingStorage) -> Vec<Uuid> {
    let Ok(index) = storage.list_index() else { return Vec::new() };
    index
        .meetings
        .into_iter()
        .filter(|e| e.status == MeetingStatus::Error)
        .filter_map(|e| storage.get_meeting(e.id).ok())
        .filter(|(_, rec)| rec.errors.last().is_some_and(|m| is_worker_outage(m)))
        .map(|(_, rec)| rec.id)
        .collect()
}
// END_FUNCTION_outage_victims

pub fn spawn(home: PathBuf, config: Arc<ConfigCache>, queue: PostProcessQueue) {
    let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
    rt.spawn(async move {
        loop {
            tokio::time::sleep(CHECK_EVERY).await;
            let cfg = config.get();
            let home = home.clone();
            let queue = queue.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let storage = MeetingStorage::new(&cfg, &home);
                let victims = outage_victims(&storage);
                if victims.is_empty() || WorkerClient::new(&cfg.api).health().is_err() {
                    return;
                }
                for id in victims {
                    if queue.enqueue(PostJob::Process { meeting_id: id, finalize: false, transcribe: true }) {
                        tracing::info!(target: "API", meeting = %id,
                            "[API][workerRetry][BLOCK_RETRY] воркер вернулся — перерасшифровка");
                    }
                }
            })
            .await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_worker_outages_are_retried() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = mr_config::AppConfig::default();
        let storage = MeetingStorage::new(&cfg, tmp.path());
        let mk = |errs: &[&str], status: MeetingStatus| {
            let rec = storage.create_meeting(Some("t"), "test", &cfg).unwrap();
            let (folder, mut r) = storage.get_meeting(rec.id).unwrap();
            r.errors = errs.iter().map(|s| s.to_string()).collect();
            storage.save_meeting(&folder, &r).unwrap();
            storage.update_status(rec.id, status).unwrap();
            rec.id
        };
        let outage = mk(&["pipeline: STT-воркер недоступен: connection refused"], MeetingStatus::Error);
        let _broken = mk(&["нет аудио: audio/mic.wav и audio/system.wav отсутствуют"], MeetingStatus::Error);
        let _recovered = mk(&["STT-воркер перестал отвечать"], MeetingStatus::Ready);
        let _later_real = mk(&["STT-воркер недоступен", "битый файл"], MeetingStatus::Error);
        assert_eq!(outage_victims(&storage), vec![outage]);
    }
}
