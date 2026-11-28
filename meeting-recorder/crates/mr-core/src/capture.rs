//! START_MODULE_CONTRACT
//!   PURPOSE: Захват звука активной сессии записи.
//!   SCOPE: SessionCapture::start/stop поверх mr_audio::LiveCapture → канал ingest.
//!   DEPENDS: M-AUDIO
//!   LINKS: M-CORE, RW-302
//! END_MODULE_CONTRACT

use std::sync::mpsc::SyncSender;
use std::sync::Mutex;

use mr_audio::{AudioError, CaptureInfo, IngestFn, LiveCapture};
use mr_config::AudioConfig;

use crate::ingest_bridge::Frame;

pub struct SessionCapture {
  inner: Mutex<Option<LiveCapture>>,
}

impl SessionCapture {
  pub fn new() -> Self {
    Self {
      inner: Mutex::new(None),
    }
  }

  // START_METHOD_start
  pub fn start(&self, ingest_tx: SyncSender<Frame>, audio: &AudioConfig) -> Result<CaptureInfo, AudioError> {
    self.stop();
    let ingest: IngestFn = std::sync::Arc::new(move |mic: &[i16], system: &[i16]| {
      if let Err(std::sync::mpsc::TrySendError::Full(_)) = ingest_tx.try_send((mic.to_vec(), system.to_vec())) {
        tracing::warn!(
          target: "Core",
          branch = "ingest_channel_full",
          "[Core][capture][BLOCK_INGEST_CHANNEL_FULL] ingest backlog, frame dropped"
        );
      }
    });
    let cap = LiveCapture::start(audio, ingest)?;
    let info = cap.info().clone();
    *self.inner.lock().unwrap() = Some(cap);
    Ok(info)
  }
  // END_METHOD_start

  pub fn stop(&self) {
    if let Some(cap) = self.inner.lock().unwrap().take() {
      cap.stop();
    }
  }
}
