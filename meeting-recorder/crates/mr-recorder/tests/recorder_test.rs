use mr_config::AppConfig;
use mr_recorder::{write_pcm_wav, DualTrackRecorder, TrackRecorder};
use std::path::PathBuf;
use tempfile::TempDir;

fn samples(n: usize) -> Vec<i16> {
  (0..n).map(|i| (i % 1000) as i16).collect()
}

#[test]
fn write_single_wav() {
  let tmp = TempDir::new().unwrap();
  let path = tmp.path().join("t.wav");
  write_pcm_wav(&path, &samples(1600), 16000, 1).unwrap();
  let data = std::fs::read(&path).unwrap();
  assert!(data.starts_with(b"RIFF"));
}

#[test]
fn rotation_writes_numbered_chunks() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  rec.append_pcm(&samples(16_000)).unwrap();
  rec.append_pcm(&samples(16_000)).unwrap();
  let paths = rec.chunk_paths().unwrap();
  assert_eq!(paths.len(), 2);
}

#[test]
fn dual_track() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 1;
  let mut dual = DualTrackRecorder::new(tmp.path(), &cfg.audio);
  dual.start();
  dual.mic.append_pcm(&samples(16_000)).unwrap();
  dual.system.append_pcm(&samples(16_000)).unwrap();
}

#[test]
fn pause_resume() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  rec.append_pcm(&samples(16_000)).unwrap();
  rec.pause();
  assert!(rec.append_pcm(&samples(100)).is_err());
  rec.resume();
  rec.append_pcm(&samples(16_000)).unwrap();
  assert_eq!(rec.chunk_paths().unwrap().len(), 2);
}

#[test]
fn timeline_offset_at_chunk_boundaries() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  let first = rec.append_pcm(&samples(16_000)).unwrap().expect("chunk 1");
  assert!((first.offset_sec - 0.0).abs() < 0.001);
  assert!((first.duration_sec - 1.0).abs() < 0.05);
  let second = rec.append_pcm(&samples(16_000)).unwrap().expect("chunk 2");
  assert!((second.offset_sec - 1.0).abs() < 0.05);
  assert_eq!(first.chunk_index, 1);
  assert_eq!(second.chunk_index, 2);
}

#[test]
fn sliding_overlap_hop_offsets() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.sample_rate = 16_000;
  cfg.audio.chunk_duration_sec = 5;
  cfg.audio.chunk_overlap_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  let frame = 16_000 * 5;
  let hop = 16_000 * 4;
  let c1 = rec.append_pcm(&samples(frame)).unwrap().expect("c1");
  assert!((c1.offset_sec - 0.0).abs() < 0.01);
  assert!((c1.overlap_sec - 1.0).abs() < 0.01);
  assert!((c1.hop_sec - 4.0).abs() < 0.01);
  let c2 = rec.append_pcm(&samples(hop)).unwrap().expect("c2");
  assert!((c2.offset_sec - 4.0).abs() < 0.05, "offset {}", c2.offset_sec);
  assert_eq!(rec.chunk_paths().unwrap().len(), 2);
}

#[test]
fn concat_hop_no_double_pcm() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.sample_rate = 16_000;
  cfg.audio.chunk_duration_sec = 5;
  cfg.audio.chunk_overlap_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  rec.append_pcm(&samples(16_000 * 5)).unwrap();
  rec.append_pcm(&samples(16_000 * 4)).unwrap();
  let out = tmp.path().join("full.wav");
  rec.finalize(&out).unwrap();
  let dur = mr_recorder::wav_duration_sec(&out).unwrap();
  // 5s + hop(4s) + tail ≈ 10s timeline — без удвоения 5+5=10s сырых PCM
  assert!(dur > 9.0 && dur < 10.5, "duration {dur}");
}

#[test]
fn finalize_concat() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.audio.chunk_duration_sec = 1;
  let mut rec = TrackRecorder::new(tmp.path(), "mic", &cfg.audio);
  rec.start();
  rec.append_pcm(&samples(16_000)).unwrap();
  rec.append_pcm(&samples(8_000)).unwrap();
  let out = tmp.path().join("out.wav");
  rec.finalize(&out).unwrap();
  assert!(out.exists());
}
