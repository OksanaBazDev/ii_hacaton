//! START_MODULE_CONTRACT
//!   PURPOSE: Сопряжение потоков mic и system в пары кадров одинаковой длины (16 kHz, 100 мс).
//!   SCOPE: FramePairer::push_mic / push_system / pop_ready / drain_all.
//!   DEPENDS: нет
//!   LINKS: M-AUDIO, RW-102, docs/core-rework-plan.xml#D-4
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   FramePairer   — тактируется микрофоном; system дополняется тишиной или обрезается
//!   to_i16        — f32 [-1,1] → PCM s16 с насыщением
//! END_MODULE_MAP
//!
//! Правила:
//! - Такт задаёт mic: ни один отсчёт микрофона не теряется и не дублируется.
//! - WASAPI loopback в тишине не отдаёт пакетов, поэтому system ждёт не дольше
//!   `max_mic_lag_frames` кадров, затем недостающее дополняется нулями.
//! - Если system накопил больше `max_sys_backlog_frames` кадров (часы устройств разошлись
//!   или пришёл всплеск), самые старые отсчёты отбрасываются.

use std::collections::VecDeque;

// START_CLASS_FramePairer
pub struct FramePairer {
  frame: usize,
  max_mic_lag_frames: usize,
  max_sys_backlog_frames: usize,
  mic: VecDeque<f32>,
  sys: VecDeque<f32>,
  stats: PairerStats,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PairerStats {
  pub frames: u64,
  pub sys_padded_samples: u64,
  pub sys_dropped_samples: u64,
}

impl FramePairer {
  pub fn new(frame_samples: usize) -> Self {
    Self {
      frame: frame_samples.max(1),
      max_mic_lag_frames: 2,
      max_sys_backlog_frames: 5,
      mic: VecDeque::new(),
      sys: VecDeque::new(),
      stats: PairerStats::default(),
    }
  }

  pub fn stats(&self) -> PairerStats {
    self.stats
  }

  pub fn push_mic(&mut self, samples: &[f32]) {
    self.mic.extend(samples);
  }

  pub fn push_system(&mut self, samples: &[f32]) {
    self.sys.extend(samples);
  }

  // START_METHOD_pop_ready
  /// Готовые пары (mic, system) в PCM s16.
  pub fn pop_ready(&mut self) -> Vec<(Vec<i16>, Vec<i16>)> {
    let mut out = Vec::new();
    while self.mic.len() >= self.frame {
      let sys_short = self.sys.len() < self.frame;
      let mic_lag_frames = self.mic.len() / self.frame;
      // START_BLOCK_WAIT_SYSTEM
      if sys_short && mic_lag_frames <= self.max_mic_lag_frames {
        break;
      }
      // END_BLOCK_WAIT_SYSTEM
      out.push(self.take_pair());
    }
    self.clamp_sys_backlog();
    out
  }
  // END_METHOD_pop_ready

  /// На остановке: всё накопленное mic уходит парами, system дополняется тишиной.
  pub fn drain_all(&mut self) -> Vec<(Vec<i16>, Vec<i16>)> {
    let mut out = Vec::new();
    while self.mic.len() >= self.frame {
      out.push(self.take_pair());
    }
    if !self.mic.is_empty() {
      let rest = self.mic.len();
      self.mic.extend(std::iter::repeat(0.0).take(self.frame - rest));
      out.push(self.take_pair());
    }
    self.sys.clear();
    out
  }

  fn take_pair(&mut self) -> (Vec<i16>, Vec<i16>) {
    let mic: Vec<i16> = self.mic.drain(..self.frame).map(to_i16).collect();
    let take = self.sys.len().min(self.frame);
    let mut sys: Vec<i16> = self.sys.drain(..take).map(to_i16).collect();
    if take < self.frame {
      // START_BLOCK_PAD_SYSTEM
      self.stats.sys_padded_samples += (self.frame - take) as u64;
      sys.resize(self.frame, 0);
      // END_BLOCK_PAD_SYSTEM
    }
    self.stats.frames += 1;
    (mic, sys)
  }

  fn clamp_sys_backlog(&mut self) {
    let limit = self.max_sys_backlog_frames * self.frame;
    if self.sys.len() > limit {
      // START_BLOCK_DROP_SYSTEM
      let excess = self.sys.len() - self.frame;
      self.sys.drain(..excess);
      self.stats.sys_dropped_samples += excess as u64;
      tracing::debug!(
        target: "Audio",
        dropped = excess,
        branch = "sys_backlog_clamp",
        "[Audio][pairer][BLOCK_SYS_BACKLOG_CLAMP] system backlog trimmed"
      );
      // END_BLOCK_DROP_SYSTEM
    }
  }
}
// END_CLASS_FramePairer

pub fn to_i16(v: f32) -> i16 {
  (v.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

#[cfg(test)]
mod tests {
  use super::*;

  const F: usize = 1600;

  fn ramp(start: usize, n: usize) -> Vec<f32> {
    (start..start + n).map(|i| ((i % 1000) as f32) / 2000.0).collect()
  }

  #[test]
  fn pairing_aligned_streams_pass_through() {
    let mut p = FramePairer::new(F);
    p.push_mic(&ramp(0, 3 * F));
    p.push_system(&ramp(0, 3 * F));
    let pairs = p.pop_ready();
    assert_eq!(pairs.len(), 3);
    for (i, (m, s)) in pairs.iter().enumerate() {
      assert_eq!(m.len(), F);
      assert_eq!(m, s, "frame {i}");
    }
    assert_eq!(p.stats().sys_padded_samples, 0);
  }

  #[test]
  fn pairing_silent_loopback_zero_filled_after_grace() {
    let mut p = FramePairer::new(F);
    p.push_mic(&ramp(0, 2 * F));
    assert!(p.pop_ready().is_empty(), "ждём system в пределах grace");
    p.push_mic(&ramp(2 * F, F));
    let pairs = p.pop_ready();
    assert_eq!(pairs.len(), 1);
    assert!(pairs[0].1.iter().all(|s| *s == 0));
    assert_eq!(pairs[0].0[0], to_i16(0.0));
  }

  #[test]
  fn pairing_never_loses_mic_samples() {
    let mut p = FramePairer::new(F);
    let total = 37 * F + 123;
    let mic = ramp(0, total);
    let mut got: Vec<i16> = Vec::new();
    for chunk in mic.chunks(480) {
      p.push_mic(chunk);
      if got.len() % 3 == 0 {
        p.push_system(&ramp(0, 300));
      }
      for (m, _) in p.pop_ready() {
        got.extend(m);
      }
    }
    for (m, _) in p.drain_all() {
      got.extend(m);
    }
    let expected: Vec<i16> = mic.iter().map(|v| to_i16(*v)).collect();
    assert_eq!(&got[..total], &expected[..]);
    assert!(got[total..].iter().all(|s| *s == 0));
  }

  #[test]
  fn pairing_system_backlog_is_trimmed() {
    let mut p = FramePairer::new(F);
    p.push_system(&ramp(0, 10 * F));
    p.push_mic(&ramp(0, F));
    let pairs = p.pop_ready();
    assert_eq!(pairs.len(), 1);
    assert!(p.stats().sys_dropped_samples > 0);
    assert!(p.sys.len() <= F);
  }

  #[test]
  fn to_i16_saturates() {
    assert_eq!(to_i16(2.0), 32767);
    assert_eq!(to_i16(-2.0), -32767);
    assert_eq!(to_i16(0.0), 0);
  }
}
