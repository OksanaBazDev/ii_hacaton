//! START_MODULE_CONTRACT
//!   PURPOSE: Детекция звонка: какой-то процесс держит микрофон ≥ N секунд → предложить запись.
//!   SCOPE: MeetingDetector::tick (1 Гц), snooze до завершения процесса, авто-старт с задержкой.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-DETECTOR, V-M-DETECTOR, RW-501, tech_task.md §7
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   MicUser          — процесс с активной сессией захвата (pid, имя)
//!   DetectorAction   — Offer | AutoStart
//!   MeetingDetector  — автомат: счётчик активности по pid, offered, snoozed
//! END_MODULE_MAP
//!
//! Чистая логика без Windows API: наблюдения (кто держит микрофон, жив ли процесс) подаёт
//! вызывающий. Пример: Telemost (pid 42) держит mic 5 с → Offer{42}; «Не сейчас» → snooze(42);
//! пока pid 42 жив, повторных предложений нет; процесс завершился → snooze снят.

use std::collections::{HashMap, HashSet};

use mr_config::DetectionConfig;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicUser {
  pub pid: u32,
  pub process_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DetectorAction {
  /// Показать overlay «Начать запись заметок?».
  Offer(MicUser),
  /// Начать запись автоматически (detection.auto_start).
  AutoStart(MicUser),
}

// START_CLASS_MeetingDetector
pub struct MeetingDetector {
  config: DetectionConfig,
  active_secs: HashMap<u32, u32>,
  offered: HashSet<u32>,
  snoozed: HashMap<u32, String>,
  auto_start_wait: Option<(MicUser, u32)>,
}

impl MeetingDetector {
  pub fn new(config: DetectionConfig) -> Self {
    Self {
      config,
      active_secs: HashMap::new(),
      offered: HashSet::new(),
      snoozed: HashMap::new(),
      auto_start_wait: None,
    }
  }

  pub fn config(&self) -> &DetectionConfig {
    &self.config
  }

  // START_METHOD_tick
  /// Один шаг в секунду. `recording` — идёт ли запись; `alive(pid)` — жив ли процесс.
  pub fn tick(&mut self, users: &[MicUser], recording: bool, alive: impl Fn(u32) -> bool) -> Option<DetectorAction> {
    self.snoozed.retain(|pid, name| {
      let keep = alive(*pid);
      if !keep {
        tracing::info!(target: "Detector", pid, process = %name, branch = "snooze_released",
          "[Detector][tick][BLOCK_SNOOZE_RELEASED] snoozed process ended");
      }
      keep
    });
    if !self.config.enabled || recording {
      self.active_secs.clear();
      self.auto_start_wait = None;
      // Пока идёт запись, текущие процессы считаем уже «предложенными».
      if recording {
        self.offered.extend(users.iter().map(|u| u.pid));
      }
      return None;
    }
    let present: HashSet<u32> = users.iter().map(|u| u.pid).collect();
    self.active_secs.retain(|pid, _| present.contains(pid));
    self.offered.retain(|pid| present.contains(pid));
    // START_BLOCK_AUTO_START_COUNTDOWN
    if let Some((user, left)) = self.auto_start_wait.take() {
      if present.contains(&user.pid) && !self.snoozed.contains_key(&user.pid) {
        if left <= 1 {
          tracing::info!(target: "Detector", pid = user.pid, process = %user.process_name,
            branch = "auto_start", "[Detector][tick][BLOCK_AUTO_START] auto start now");
          return Some(DetectorAction::AutoStart(user));
        }
        self.auto_start_wait = Some((user, left - 1));
      }
    }
    // END_BLOCK_AUTO_START_COUNTDOWN
    let threshold = self.config.mic_active_threshold_sec.max(1);
    for user in users {
      if self.snoozed.contains_key(&user.pid) || self.offered.contains(&user.pid) {
        continue;
      }
      let secs = self.active_secs.entry(user.pid).or_insert(0);
      *secs += 1;
      if *secs >= threshold {
        self.offered.insert(user.pid);
        tracing::info!(target: "Detector", pid = user.pid, process = %user.process_name, secs = *secs,
          branch = "threshold", "[Detector][tick][BLOCK_MIC_THRESHOLD_MET] call detected");
        if self.config.auto_start {
          self.auto_start_wait = Some((user.clone(), self.config.auto_start_delay_sec.max(1)));
        }
        return Some(DetectorAction::Offer(user.clone()));
      }
    }
    None
  }
  // END_METHOD_tick

  /// «Не сейчас»: не предлагать снова, пока процесс не завершится.
  pub fn snooze(&mut self, user: &MicUser) {
    self.snoozed.insert(user.pid, user.process_name.clone());
    if self.auto_start_wait.as_ref().is_some_and(|(u, _)| u.pid == user.pid) {
      self.auto_start_wait = None;
    }
    tracing::info!(target: "Detector", pid = user.pid, process = %user.process_name, branch = "snooze",
      "[Detector][snooze][BLOCK_SNOOZE] snoozed until process exits");
  }

  pub fn is_snoozed(&self, pid: u32) -> bool {
    self.snoozed.contains_key(&pid)
  }

  /// Отменить ожидание авто-старта (пользователь сам нажал «Начать» или закрыл overlay).
  pub fn cancel_auto_start(&mut self) {
    self.auto_start_wait = None;
  }
}
// END_CLASS_MeetingDetector

#[cfg(test)]
mod tests {
  use super::*;

  fn cfg(auto_start: bool) -> DetectionConfig {
    let mut c = mr_config::AppConfig::default().detection;
    c.enabled = true;
    c.mic_active_threshold_sec = 3;
    c.auto_start = auto_start;
    c.auto_start_delay_sec = 2;
    c
  }

  fn tele() -> MicUser {
    MicUser { pid: 42, process_name: "Telemost.exe".into() }
  }

  #[test]
  fn offer_after_threshold_once_per_session() {
    let mut d = MeetingDetector::new(cfg(false));
    let u = [tele()];
    assert_eq!(d.tick(&u, false, |_| true), None);
    assert_eq!(d.tick(&u, false, |_| true), None);
    assert_eq!(d.tick(&u, false, |_| true), Some(DetectorAction::Offer(tele())));
    for _ in 0..10 {
      assert_eq!(d.tick(&u, false, |_| true), None);
    }
    // Микрофон отпустили и снова взяли (новый звонок в том же процессе) → новое предложение.
    d.tick(&[], false, |_| true);
    for _ in 0..2 {
      d.tick(&u, false, |_| true);
    }
    assert_eq!(d.tick(&u, false, |_| true), Some(DetectorAction::Offer(tele())));
  }

  #[test]
  fn short_mic_use_does_not_trigger() {
    let mut d = MeetingDetector::new(cfg(false));
    d.tick(&[tele()], false, |_| true);
    d.tick(&[tele()], false, |_| true);
    d.tick(&[], false, |_| true);
    assert_eq!(d.tick(&[tele()], false, |_| true), None);
  }

  #[test]
  fn snooze_lasts_until_process_exits() {
    let mut d = MeetingDetector::new(cfg(false));
    for _ in 0..3 {
      d.tick(&[tele()], false, |_| true);
    }
    d.snooze(&tele());
    d.tick(&[], false, |_| true);
    for _ in 0..10 {
      assert_eq!(d.tick(&[tele()], false, |_| true), None);
    }
    // Процесс завершился → snooze снят; новый процесс с тем же pid снова предлагается.
    d.tick(&[], false, |_| false);
    assert!(!d.is_snoozed(42));
    for _ in 0..2 {
      d.tick(&[tele()], false, |_| true);
    }
    assert!(matches!(d.tick(&[tele()], false, |_| true), Some(DetectorAction::Offer(_))));
  }

  #[test]
  fn auto_start_after_delay_unless_snoozed() {
    let mut d = MeetingDetector::new(cfg(true));
    let u = [tele()];
    for _ in 0..2 {
      d.tick(&u, false, |_| true);
    }
    assert!(matches!(d.tick(&u, false, |_| true), Some(DetectorAction::Offer(_))));
    assert_eq!(d.tick(&u, false, |_| true), None);
    assert_eq!(d.tick(&u, false, |_| true), Some(DetectorAction::AutoStart(tele())));

    let mut d = MeetingDetector::new(cfg(true));
    for _ in 0..3 {
      d.tick(&u, false, |_| true);
    }
    d.snooze(&tele());
    for _ in 0..5 {
      assert_eq!(d.tick(&u, false, |_| true), None);
    }
  }

  #[test]
  fn recording_suppresses_offers() {
    let mut d = MeetingDetector::new(cfg(false));
    for _ in 0..10 {
      assert_eq!(d.tick(&[tele()], true, |_| true), None);
    }
    // После остановки записи тот же звонок повторно не предлагается.
    for _ in 0..10 {
      assert_eq!(d.tick(&[tele()], false, |_| true), None);
    }
  }

  #[test]
  fn disabled_detector_is_silent() {
    let mut c = cfg(false);
    c.enabled = false;
    let mut d = MeetingDetector::new(c);
    for _ in 0..10 {
      assert_eq!(d.tick(&[tele()], false, |_| true), None);
    }
  }
}
