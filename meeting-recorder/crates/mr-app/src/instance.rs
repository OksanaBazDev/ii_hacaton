//! START_MODULE_CONTRACT
//!   PURPOSE: Single instance: lock-файл с PID живого meeting-recorder.
//!   SCOPE: try_acquire_single_instance, release, обработка устаревших lock.
//!   DEPENDS: нет
//!   LINKS: M-UI, tech_task §15.3
//! END_MODULE_CONTRACT

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static INSTANCE_GUARD: Mutex<Option<InstanceGuard>> = Mutex::new(None);

pub struct InstanceGuard {
  lock_path: PathBuf,
}

impl Drop for InstanceGuard {
  fn drop(&mut self) {
    let _ = fs::remove_file(&self.lock_path);
    tracing::info!(
      target: "App",
      branch = "lock_released",
      "[App][singleInstance][BLOCK_LOCK_RELEASE] instance lock released"
    );
  }
}

/// Держит guard до явного `release_instance_lock` или завершения процесса.
pub fn register_instance_guard(guard: InstanceGuard) {
  *INSTANCE_GUARD.lock().unwrap_or_else(|e| e.into_inner()) = Some(guard);
}

/// Снимает lock сразу при «Выход» — чтобы можно было запустить новый экземпляр,
/// пока старый процесс ещё завершает API/worker.
pub fn release_instance_lock() {
  let mut slot = INSTANCE_GUARD.lock().unwrap_or_else(|e| e.into_inner());
  if slot.take().is_some() {
    tracing::info!(
      target: "App",
      branch = "lock_release_explicit",
      "[App][singleInstance][BLOCK_LOCK_RELEASE_EARLY] instance lock released on shutdown"
    );
  }
}

/// START_METHOD_try_acquire_single_instance
/// Возвращает `None`, если другой живой экземпляр уже держит lock.
pub fn try_acquire_single_instance(home: &Path) -> Option<InstanceGuard> {
  let lock_path = home.join(".instance.lock");
  if lock_path.is_file() {
    match read_lock_pid(&lock_path) {
      LockState::HeldByLiveInstance { pid } => {
        tracing::warn!(
          target: "App",
          pid,
          branch = "lock_exists",
          "[App][singleInstance][BLOCK_LOCK_REJECT] another instance running"
        );
        return None;
      }
      LockState::Stale { pid, reason } => {
        let _ = fs::remove_file(&lock_path);
        tracing::info!(
          target: "App",
          pid = ?pid,
          %reason,
          branch = "stale_lock_removed",
          "[App][singleInstance][BLOCK_STALE_LOCK] removed stale lock"
        );
      }
    }
  }

  let pid = std::process::id();
  match fs::File::create(&lock_path) {
    Ok(mut f) => {
      let _ = writeln!(f, "{pid}");
      let _ = f.sync_all();
      tracing::info!(
        target: "App",
        pid,
        branch = "lock_acquired",
        "[App][singleInstance][BLOCK_LOCK_OK] instance lock acquired"
      );
      Some(InstanceGuard { lock_path })
    }
    Err(e) => {
      tracing::warn!(
        error = %e,
        branch = "lock_create_fail",
        "[App][singleInstance][BLOCK_LOCK_FAIL] could not create lock"
      );
      None
    }
  }
}
// END_METHOD_try_acquire_single_instance

enum LockState {
  HeldByLiveInstance { pid: u32 },
  Stale { pid: Option<u32>, reason: String },
}

fn read_lock_pid(lock_path: &Path) -> LockState {
  let text = match fs::read_to_string(lock_path) {
    Ok(t) => t,
    Err(_) => {
      return LockState::Stale {
        pid: None,
        reason: "не удалось прочитать lock".into(),
      };
    }
  };
  let pid = match text.trim().parse::<u32>() {
    Ok(p) => p,
    Err(_) => {
      return LockState::Stale {
        pid: None,
        reason: "некорректный PID в lock".into(),
      };
    }
  };

  if pid == std::process::id() {
    return LockState::Stale {
      pid: Some(pid),
      reason: "lock с нашим же PID (перезапуск)".into(),
    };
  }

  if !process_alive(pid) {
    return LockState::Stale {
      pid: Some(pid),
      reason: "процесс не существует".into(),
    };
  }

  if !process_is_meeting_recorder(pid) {
    return LockState::Stale {
      pid: Some(pid),
      reason: "PID занят другим приложением".into(),
    };
  }

  LockState::HeldByLiveInstance { pid }
}

#[cfg(windows)]
const WIN_STILL_ACTIVE: u32 = 259;

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
  use std::ffi::c_void;
  #[link(name = "kernel32")]
  extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
  }
  const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
  unsafe {
    let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if handle.is_null() {
      return false;
    }
    let mut exit_code: u32 = 0;
    let ok = GetExitCodeProcess(handle, &mut exit_code);
    CloseHandle(handle);
    if ok == 0 {
      return false;
    }
    exit_code == WIN_STILL_ACTIVE
  }
}

#[cfg(not(windows))]
fn process_alive(pid: u32) -> bool {
  std::process::Command::new("kill")
    .args(["-0", &pid.to_string()])
    .status()
    .map(|s| s.success())
    .unwrap_or(false)
}

#[cfg(windows)]
fn process_is_meeting_recorder(pid: u32) -> bool {
  match process_executable_path(pid) {
    Some(path) => {
      let lower = path.to_lowercase();
      lower.contains("meeting-recorder")
    }
    None => {
      tracing::warn!(
        target: "App",
        pid,
        branch = "exe_path_unknown",
        "[App][singleInstance][BLOCK_EXE_UNKNOWN] cannot read process image path"
      );
      false
    }
  }
}

#[cfg(windows)]
fn process_executable_path(pid: u32) -> Option<String> {
  use std::ffi::c_void;
  use std::os::windows::ffi::OsStringExt;

  #[link(name = "kernel32")]
  extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn QueryFullProcessImageNameW(
      process: *mut c_void,
      flags: u32,
      name: *mut u16,
      size: *mut u32,
    ) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
  }

  const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
  const MAX_PATH: usize = 32_768;

  unsafe {
    let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if handle.is_null() {
      return None;
    }
    let mut buf = vec![0u16; MAX_PATH];
    let mut size = (buf.len() - 1) as u32;
    let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
    CloseHandle(handle);
    if ok == 0 {
      return None;
    }
    buf.truncate(size as usize);
    Some(
      std::ffi::OsString::from_wide(&buf)
        .to_string_lossy()
        .into_owned(),
    )
  }
}

#[cfg(not(windows))]
fn process_is_meeting_recorder(pid: u32) -> bool {
  let output = std::process::Command::new("ps")
    .args(["-p", &pid.to_string(), "-o", "comm="])
    .output();
  match output {
    Ok(o) if o.status.success() => {
      String::from_utf8_lossy(&o.stdout)
        .to_lowercase()
        .contains("meeting-recorder")
    }
    _ => false,
  }
}
