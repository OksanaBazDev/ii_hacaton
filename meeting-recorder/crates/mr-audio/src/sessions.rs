//! START_MODULE_CONTRACT
//!   PURPOSE: Какие процессы сейчас держат активный захват микрофона (Windows audio sessions).
//!   SCOPE: active_capture_sessions, process_alive.
//!   DEPENDS: wasapi (IAudioSessionManager2), sysinfo
//!   LINKS: M-AUDIO, M-DETECTOR, RW-501, tech_task.md §7.1
//! END_MODULE_CONTRACT
//!
//! Перечисление сессий не открывает поток захвата, поэтому работает даже там, где антивирус
//! запрещает нашему процессу сам захват.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureSession {
  pub pid: u32,
  pub process_name: String,
}

// START_FUNCTION_active_capture_sessions
/// Процессы (кроме нашего и системных pid 0) с SessionState::Active на любом устройстве записи.
pub fn active_capture_sessions() -> Vec<CaptureSession> {
  #[cfg(windows)]
  {
    use wasapi::{DeviceEnumerator, Direction, SessionState};
    crate::wasapi_stream::ensure_com();
    let own = std::process::id();
    let mut pids: Vec<u32> = Vec::new();
    let Ok(en) = DeviceEnumerator::new() else {
      return Vec::new();
    };
    let Ok(col) = en.get_device_collection(&Direction::Capture) else {
      return Vec::new();
    };
    for dev in &col {
      let Ok(dev) = dev else { continue };
      let Ok(mgr) = dev.get_iaudiosessionmanager() else { continue };
      let Ok(sessions) = mgr.get_audiosessionenumerator() else { continue };
      let count = sessions.get_count().unwrap_or(0);
      for i in 0..count {
        let Ok(s) = sessions.get_session(i) else { continue };
        if s.get_state().ok() != Some(SessionState::Active) {
          continue;
        }
        let Ok(pid) = s.get_process_id() else { continue };
        if pid != 0 && pid != own && !pids.contains(&pid) {
          pids.push(pid);
        }
      }
    }
    pids
      .into_iter()
      .map(|pid| CaptureSession {
        pid,
        process_name: process_name(pid).unwrap_or_else(|| format!("pid {pid}")),
      })
      .collect()
  }
  #[cfg(not(windows))]
  {
    Vec::new()
  }
}
// END_FUNCTION_active_capture_sessions

#[cfg(windows)]
fn process_name(pid: u32) -> Option<String> {
  use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
  let mut sys = System::new();
  let p = Pid::from_u32(pid);
  sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[p]), true, ProcessRefreshKind::nothing());
  sys.process(p).map(|pr| pr.name().to_string_lossy().into_owned())
}

/// Жив ли процесс (для snooze «до конца звонка»).
pub fn process_alive(pid: u32) -> bool {
  #[cfg(windows)]
  {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut sys = System::new();
    let p = Pid::from_u32(pid);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[p]), true, ProcessRefreshKind::nothing());
    sys.process(p).is_some()
  }
  #[cfg(not(windows))]
  {
    let _ = pid;
    false
  }
}
