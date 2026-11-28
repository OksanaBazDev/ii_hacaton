//! START_MODULE_CONTRACT
//!   PURPOSE: Поток записи: пары кадров из захвата → rolling chunks активной сессии.
//!   SCOPE: IngestBridge::start / sender / stop (ограниченное ожидание, без зависания).
//!   DEPENDS: M-RECORDER
//!   LINKS: M-CORE, RW-302
//! END_MODULE_CONTRACT
//!
//! Раньше stop() делал бесконечный join, пока захват ещё держал копию sender — Stop зависал.
//! Теперь поток завершается по флагу (recv_timeout), а stop() ждёт не дольше STOP_TIMEOUT.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::orchestrator::ActiveSession;

pub type Frame = (Vec<i16>, Vec<i16>);

/// 512 кадров × 100 мс ≈ 51 с запаса, если диск подтормаживает.
const CHANNEL_CAPACITY: usize = 512;
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

pub struct IngestBridge {
  tx: Option<SyncSender<Frame>>,
  stop: Arc<AtomicBool>,
  join: Option<JoinHandle<()>>,
}

impl IngestBridge {
  pub fn new() -> Self {
    Self {
      tx: None,
      stop: Arc::new(AtomicBool::new(false)),
      join: None,
    }
  }

  pub fn start(&mut self, active: Arc<Mutex<Option<ActiveSession>>>) {
    self.stop();
    let (tx, rx) = mpsc::sync_channel(CHANNEL_CAPACITY);
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    match std::thread::Builder::new()
      .name("mr-ingest".into())
      .spawn(move || ingest_loop(rx, active, flag))
    {
      Ok(handle) => {
        self.tx = Some(tx);
        self.stop = stop;
        self.join = Some(handle);
      }
      Err(e) => tracing::error!(
        target: "Core",
        error = %e,
        branch = "ingest_bridge_fail",
        "[Core][ingestBridge][BLOCK_INGEST_BRIDGE_FAIL] failed to spawn ingest thread"
      ),
    }
  }

  pub fn sender(&self) -> Option<SyncSender<Frame>> {
    self.tx.clone()
  }

  // START_METHOD_stop
  /// Дописывает всё, что уже в канале, и останавливает поток.
  pub fn stop(&mut self) {
    self.tx = None;
    self.stop.store(true, Ordering::Relaxed);
    let Some(handle) = self.join.take() else {
      return;
    };
    let deadline = Instant::now() + STOP_TIMEOUT;
    while !handle.is_finished() && Instant::now() < deadline {
      std::thread::sleep(Duration::from_millis(5));
    }
    if handle.is_finished() {
      let _ = handle.join();
    } else {
      tracing::warn!(
        target: "Core",
        branch = "ingest_bridge_stop_timeout",
        "[Core][ingestBridge][BLOCK_INGEST_BRIDGE_STOP_TIMEOUT] ingest thread detached"
      );
    }
  }
  // END_METHOD_stop
}

fn ingest_loop(rx: Receiver<Frame>, active: Arc<Mutex<Option<ActiveSession>>>, stop: Arc<AtomicBool>) {
  let mut frames = 0u64;
  let mut write_errors = 0u64;
  loop {
    let frame = match rx.recv_timeout(Duration::from_millis(50)) {
      Ok(f) => f,
      Err(RecvTimeoutError::Timeout) => {
        if stop.load(Ordering::Relaxed) {
          break;
        }
        continue;
      }
      Err(RecvTimeoutError::Disconnected) => break,
    };
    let (mic, sys) = frame;
    let mut guard = active.lock().unwrap();
    let Some(session) = guard.as_mut() else { continue };
    if session.recorder.mic.is_paused() {
      continue;
    }
    // START_BLOCK_APPEND_FRAME
    let r1 = session.recorder.mic.append_pcm(&mic);
    let r2 = session.recorder.system.append_pcm(&sys);
    // END_BLOCK_APPEND_FRAME
    if let Err(e) = r1.and(r2) {
      write_errors += 1;
      if write_errors == 1 || write_errors % 100 == 0 {
        tracing::error!(
          target: "Core",
          error = %e,
          write_errors,
          branch = "ingest_write_fail",
          "[Core][ingestBridge][BLOCK_INGEST_WRITE_FAIL] chunk write failed"
        );
      }
    }
    frames += 1;
  }
  // Хвост: всё, что захват успел положить в канал до остановки.
  while let Ok((mic, sys)) = rx.try_recv() {
    if let Some(session) = active.lock().unwrap().as_mut() {
      if !session.recorder.mic.is_paused() {
        let _ = session.recorder.mic.append_pcm(&mic);
        let _ = session.recorder.system.append_pcm(&sys);
        frames += 1;
      }
    }
  }
  tracing::info!(
    target: "Core",
    frames,
    write_errors,
    branch = "ingest_bridge_stop",
    "[Core][ingestBridge][BLOCK_INGEST_BRIDGE_STOP] ingest thread stopped"
  );
}
