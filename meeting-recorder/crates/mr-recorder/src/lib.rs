//! START_MODULE_CONTRACT
//!   PURPOSE: Rolling chunks, pause/resume, finalize wav.
//!   DEPENDS: M-AUDIO, M-STORAGE, M-CONFIG
//!   LINKS: M-RECORDER, V-M-RECORDER, Phase-RT-2
//! END_MODULE_CONTRACT

mod wav;

use std::path::{Path, PathBuf};

use mr_config::AudioConfig;
pub use wav::{
  concat_hop_wav_chunks, concat_wav_chunks, mix_dual_wav, wav_duration_sec, write_pcm_wav,
};

/// Метаданные закрытого rolling-chunk (sliding window при chunk_overlap_sec > 0).
#[derive(Debug, Clone)]
pub struct ChunkClosed {
  pub path: PathBuf,
  pub track: String,
  pub chunk_index: u32,
  pub offset_sec: f64,
  pub duration_sec: f64,
  pub overlap_sec: f64,
  pub hop_sec: f64,
  pub window_end_sec: f64,
  pub is_tail: bool,
}

pub struct TrackRecorder {
  track: String,
  track_dir: PathBuf,
  chunk_index: u32,
  chunk_duration_sec: u32,
  chunk_overlap_sec: u32,
  sample_rate: u32,
  chunk_frame_samples: usize,
  hop_frame_samples: usize,
  overlap_frame_samples: usize,
  /// Timeline: сэмплы, уже «отданные» в закрытые окна (шаг hop, не полное окно).
  samples_recorded: u64,
  pending: Vec<i16>,
  paused: bool,
  active: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum RecorderError {
  #[error("recorder not active")]
  NotActive,
  #[error("io: {0}")]
  Io(#[from] std::io::Error),
  #[error("json: {0}")]
  Json(#[from] serde_json::Error),
}

impl TrackRecorder {
  pub fn new(meeting_chunks_dir: &Path, track: &str, config: &AudioConfig) -> Self {
    let sample_rate = config.sample_rate;
    let chunk_duration_sec = config.chunk_duration_sec.max(1);
    let chunk_overlap_sec = config.chunk_overlap_sec.min(chunk_duration_sec.saturating_sub(1));
    let chunk_frame_samples =
      (sample_rate as u64 * chunk_duration_sec as u64) as usize;
    let overlap_frame_samples =
      (sample_rate as u64 * chunk_overlap_sec as u64) as usize;
    let hop_frame_samples = chunk_frame_samples.saturating_sub(overlap_frame_samples).max(1);
    Self {
      track: track.to_string(),
      track_dir: meeting_chunks_dir.join(track),
      chunk_index: 0,
      chunk_duration_sec,
      chunk_overlap_sec,
      sample_rate,
      chunk_frame_samples,
      hop_frame_samples,
      overlap_frame_samples,
      samples_recorded: 0,
      pending: Vec::new(),
      paused: false,
      active: false,
    }
  }

  pub fn timeline_offset_sec(&self) -> f64 {
    if self.sample_rate == 0 {
      return 0.0;
    }
    self.samples_recorded as f64 / self.sample_rate as f64
  }

  pub fn hop_sec(&self) -> f64 {
    if self.sample_rate == 0 {
      return 0.0;
    }
    self.hop_frame_samples as f64 / self.sample_rate as f64
  }

  pub fn start(&mut self) {
    self.active = true;
    self.samples_recorded = 0;
    self.pending.clear();
    tracing::info!(
      target: "Recorder",
      overlap = self.chunk_overlap_sec,
      branch = "start",
      "[Recorder][start][BLOCK_START] recorder started"
    );
  }

  pub fn pause(&mut self) {
    self.paused = true;
    tracing::info!(target: "Recorder", "[Recorder][pause][BLOCK_PAUSE] recorder paused");
  }

  pub fn resume(&mut self) {
    self.paused = false;
    tracing::info!(target: "Recorder", "[Recorder][resume][BLOCK_RESUME] recorder resumed");
  }

  pub fn is_paused(&self) -> bool {
    self.paused
  }

  pub fn last_chunk_index(&self) -> u32 {
    self.chunk_index
  }

  /// Накапливает PCM; sliding window: WAV[0..duration], drain hop.
  pub fn append_pcm(&mut self, samples: &[i16]) -> Result<Option<ChunkClosed>, RecorderError> {
    if !self.active {
      return Err(RecorderError::NotActive);
    }
    if self.paused {
      return Err(RecorderError::NotActive);
    }
    self.pending.extend_from_slice(samples);
    let mut last = None;
    while self.pending.len() >= self.chunk_frame_samples {
      let chunk: Vec<i16> = self.pending[..self.chunk_frame_samples].to_vec();
      last = Some(self.write_pcm_chunk_file(&chunk, false)?);
      if self.hop_frame_samples >= self.chunk_frame_samples {
        self.pending.clear();
        self.samples_recorded += self.chunk_frame_samples as u64;
      } else {
        self.pending.drain(..self.hop_frame_samples);
        self.samples_recorded += self.hop_frame_samples as u64;
      }
    }
    Ok(last)
  }

  /// Совместимость с тестами: метаданные последнего чанка.
  pub fn write_chunk(&mut self, samples: &[i16]) -> Result<ChunkClosed, RecorderError> {
    match self.append_pcm(samples)? {
      Some(closed) => Ok(closed),
      None => Ok(ChunkClosed {
        path: self
          .track_dir
          .join(format!("{:06}.wav", self.chunk_index.max(1))),
        track: self.track.clone(),
        chunk_index: self.chunk_index.max(1),
        offset_sec: self.timeline_offset_sec(),
        duration_sec: 0.0,
        overlap_sec: self.chunk_overlap_sec as f64,
        hop_sec: self.hop_sec(),
        window_end_sec: self.timeline_offset_sec(),
        is_tail: false,
      }),
    }
  }

  fn write_pcm_chunk_file(
    &mut self,
    samples: &[i16],
    is_tail: bool,
  ) -> Result<ChunkClosed, RecorderError> {
    let offset_sec = self.timeline_offset_sec();
    let duration_sec = if self.sample_rate == 0 {
      0.0
    } else {
      samples.len() as f64 / self.sample_rate as f64
    };
    let window_end_sec = offset_sec + duration_sec;
    let hop_sec = self.hop_sec();
    let overlap_sec = self.chunk_overlap_sec as f64;

    self.chunk_index += 1;
    let name = format!("{:06}.wav", self.chunk_index);
    let path = self.track_dir.join(&name);
    if let Some(parent) = path.parent() {
      std::fs::create_dir_all(parent)?;
    }
    write_pcm_wav(&path, samples, self.sample_rate, 1)?;
    self.write_chunk_meta(
      &path,
      offset_sec,
      window_end_sec,
      duration_sec,
      overlap_sec,
      hop_sec,
      is_tail,
    )?;

    tracing::info!(
      target: "Recorder",
      index = self.chunk_index,
      offset_sec,
      window_end_sec,
      duration_sec,
      overlap_sec,
      hop_sec,
      is_tail,
      branch = if overlap_sec > 0.0 { "chunk_sliding" } else { "chunk_disjoint" },
      "[Recorder][writeChunk][BLOCK_CHUNK_WRITE] chunk written"
    );

    Ok(ChunkClosed {
      path,
      track: self.track.clone(),
      chunk_index: self.chunk_index,
      offset_sec,
      duration_sec,
      overlap_sec,
      hop_sec,
      window_end_sec,
      is_tail,
    })
  }

  fn write_chunk_meta(
    &self,
    wav_path: &Path,
    window_start_sec: f64,
    window_end_sec: f64,
    duration_sec: f64,
    overlap_sec: f64,
    hop_sec: f64,
    is_tail: bool,
  ) -> Result<(), RecorderError> {
    let meta_path = wav_path.with_file_name(format!(
      "{}.meta.json",
      wav_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("chunk")
    ));
    let body = serde_json::json!({
      "window_start_sec": window_start_sec,
      "window_end_sec": window_end_sec,
      "duration_sec": duration_sec,
      "overlap_sec": overlap_sec,
      "hop_sec": hop_sec,
      "chunk_index": self.chunk_index,
      "is_tail": is_tail,
      "track": self.track,
    });
    std::fs::write(&meta_path, serde_json::to_string_pretty(&body)?)?;
    Ok(())
  }

  pub fn flush_pending(&mut self) -> Result<Option<ChunkClosed>, RecorderError> {
    if self.pending.is_empty() {
      return Ok(None);
    }
    let tail = std::mem::take(&mut self.pending);
    let closed = self.write_pcm_chunk_file(&tail, true)?;
    self.samples_recorded += tail.len() as u64;
    Ok(Some(closed))
  }

  pub fn chunk_paths(&self) -> Result<Vec<PathBuf>, RecorderError> {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(&self.track_dir)?
      .filter_map(|e| e.ok())
      .map(|e| e.path())
      .filter(|p| p.extension().map(|x| x == "wav").unwrap_or(false))
      .collect();
    paths.sort();
    Ok(paths)
  }

  pub fn finalize(&mut self, out_path: &Path) -> Result<(), RecorderError> {
    let _ = self.flush_pending()?;
    let chunks = self.chunk_paths()?;
    if self.chunk_overlap_sec > 0 {
      concat_hop_wav_chunks(
        &chunks,
        out_path,
        self.sample_rate,
        self.chunk_overlap_sec,
      )?;
      tracing::info!(
        target: "Recorder",
        path = %out_path.display(),
        chunks = chunks.len(),
        overlap = self.chunk_overlap_sec,
        branch = "finalize_hop",
        "[Recorder][finalize][BLOCK_FINALIZE_HOP] track finalized with hop concat"
      );
    } else {
      concat_wav_chunks(&chunks, out_path, self.sample_rate)?;
      tracing::info!(
        target: "Recorder",
        path = %out_path.display(),
        chunks = chunks.len(),
        branch = "finalize_disjoint",
        "[Recorder][finalize][BLOCK_FINALIZE] track finalized"
      );
    }
    Ok(())
  }
}

/// Метаданные sidecar `NNNNNN.meta.json` (если есть).
#[derive(Debug, Clone, Default)]
pub struct ChunkSidecarMeta {
  pub window_start_sec: f64,
  pub window_end_sec: f64,
  pub overlap_sec: f64,
  pub hop_sec: f64,
  pub chunk_index: u32,
  pub is_tail: bool,
}

pub fn read_chunk_sidecar_meta(wav_path: &Path) -> Option<ChunkSidecarMeta> {
  let stem = wav_path.file_stem()?.to_str()?;
  let meta_path = wav_path.parent()?.join(format!("{stem}.meta.json"));
  let data = std::fs::read_to_string(&meta_path).ok()?;
  let v: serde_json::Value = serde_json::from_str(&data).ok()?;
  Some(ChunkSidecarMeta {
    window_start_sec: v.get("window_start_sec")?.as_f64()?,
    window_end_sec: v.get("window_end_sec")?.as_f64()?,
    overlap_sec: v.get("overlap_sec")?.as_f64().unwrap_or(0.0),
    hop_sec: v.get("hop_sec")?.as_f64().unwrap_or(0.0),
    chunk_index: v.get("chunk_index")?.as_u64()? as u32,
    is_tail: v.get("is_tail")?.as_bool().unwrap_or(false),
  })
}

pub struct DualTrackRecorder {
  pub mic: TrackRecorder,
  pub system: TrackRecorder,
}

impl DualTrackRecorder {
  pub fn new(chunks_root: &Path, config: &AudioConfig) -> Self {
    Self {
      mic: TrackRecorder::new(chunks_root, "mic", config),
      system: TrackRecorder::new(chunks_root, "system", config),
    }
  }

  pub fn start(&mut self) {
    self.mic.start();
    self.system.start();
  }

  pub fn pause(&mut self) {
    self.mic.pause();
    self.system.pause();
  }

  pub fn resume(&mut self) {
    self.mic.resume();
    self.system.resume();
  }

  pub fn flush_pending(&mut self) -> Result<(), RecorderError> {
    self.mic.flush_pending()?;
    self.system.flush_pending()?;
    Ok(())
  }
}
