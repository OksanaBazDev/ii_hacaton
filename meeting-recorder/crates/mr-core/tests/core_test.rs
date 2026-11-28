//! Запись встречи на mock-захвате (MR_AUDIO_MOCK=1): start → stop → chunks → очередь → audio/*.wav.
use std::sync::Arc;
use std::time::Duration;

use mr_config::{load_config, save_config, AppConfig};
use mr_core::{CoreError, CoreOrchestrator, PostJob, PostProcessQueue, QueueOptions, RealWorker};
use mr_storage::{MeetingStatus, MeetingStorage};
use tempfile::TempDir;

fn setup(stt: bool) -> TempDir {
  std::env::set_var("MR_AUDIO_MOCK", "1");
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.stt.enabled = stt;
  cfg.audio.chunk_duration_sec = 1;
  save_config(tmp.path(), &cfg).unwrap();
  tmp
}

#[test]
fn record_stop_is_fast_and_leaves_finalizing_with_chunks() {
  let tmp = setup(false);
  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(Some("T"), "manual").unwrap();
  std::thread::sleep(Duration::from_millis(1300));
  let t = std::time::Instant::now();
  let outcome = core.stop_recording().unwrap();
  assert!(t.elapsed() < Duration::from_secs(1), "stop took {:?}", t.elapsed());
  assert_eq!(outcome.meeting_id, id);
  let cfg = load_config(tmp.path()).unwrap();
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let (folder, meeting) = storage.get_meeting(id).unwrap();
  assert_eq!(meeting.status, MeetingStatus::Finalizing);
  assert!(meeting.ended_at.is_some());
  assert!(folder.join("chunks/mic/000001.wav").exists());
  assert!(folder.join("chunks/system/000001.wav").exists());
  assert!(core.active_meeting_id().is_none());
}

#[test]
fn record_then_queue_record_only_reaches_ready_with_tracks() {
  let tmp = setup(false);
  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(None, "manual").unwrap();
  std::thread::sleep(Duration::from_millis(700));
  core.stop_recording().unwrap();
  let cfg = load_config(tmp.path()).unwrap();
  let c2 = cfg.clone();
  let queue = PostProcessQueue::start(
    tmp.path().to_path_buf(),
    Arc::new(move || c2.clone()),
    Arc::new(RealWorker::new(tmp.path(), &cfg)),
    QueueOptions::default(),
  );
  queue.enqueue(PostJob::Process { meeting_id: id, finalize: true, transcribe: true });
  assert!(queue.wait_idle(Duration::from_secs(10)));
  let storage = MeetingStorage::new(&cfg, tmp.path());
  let (folder, meeting) = storage.get_meeting(id).unwrap();
  assert_eq!(meeting.status, MeetingStatus::Ready);
  let mic = mr_recorder::wav_duration_sec(&folder.join("audio/mic.wav")).unwrap();
  let sys = mr_recorder::wav_duration_sec(&folder.join("audio/system.wav")).unwrap();
  assert!(mic >= 0.5 && (mic - sys).abs() < 1e-6, "mic {mic} sys {sys}");
}

#[test]
fn pause_skips_audio_and_resume_continues() {
  let tmp = setup(false);
  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(None, "manual").unwrap();
  core.pause_recording().unwrap();
  std::thread::sleep(Duration::from_millis(500));
  core.resume_recording().unwrap();
  core.stop_recording().unwrap();
  let cfg = load_config(tmp.path()).unwrap();
  let (folder, _) = MeetingStorage::new(&cfg, tmp.path()).get_meeting(id).unwrap();
  // ~0.5 с паузы не записано: хвостовой чанк короче паузы.
  let tail = folder.join("chunks/mic/000001.wav");
  let dur = mr_recorder::wav_duration_sec(&tail).unwrap_or(0.0);
  assert!(dur < 0.4, "paused audio was recorded: {dur}");
}

#[test]
fn conflict_double_start() {
  let tmp = setup(false);
  let mut core = CoreOrchestrator::new(Some(tmp.path())).unwrap();
  let id = core.start_recording(None, "manual").unwrap();
  let err = core.start_recording(None, "manual").unwrap_err();
  assert!(matches!(err, CoreError::AlreadyRecording { active_meeting_id } if active_meeting_id == id));
  core.stop_recording().unwrap();
  assert!(matches!(core.stop_recording(), Err(CoreError::NotRecording)));
}
