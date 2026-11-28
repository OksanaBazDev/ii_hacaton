//! START_MODULE_CONTRACT
//!   PURPOSE: Реестр процесса Python worker.
//!   SCOPE: lock-файл с PID, усыновление работающего воркера, очистка сирот, остановка дерева процессов.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-IPC
//! END_MODULE_CONTRACT

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;

use mr_config::ApiConfig;
use serde::{Deserialize, Serialize};

static TRACKED_WORKER_PID: Mutex<Option<u32>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerLockRecord {
  pub pid: u32,
  pub port: u16,
  pub parent_pid: u32,
  pub python: String,
}

/// Воркер чужой (Docker / MR_SKIP_WORKER_SPAWN=1): процесс на порту — прокси Docker, его не убиваем.
pub fn worker_is_external(api: &ApiConfig) -> bool {
  api.external_worker || std::env::var("MR_SKIP_WORKER_SPAWN").ok().as_deref() == Some("1")
}

fn worker_lock_path(home: &Path) -> std::path::PathBuf {
  home.join(".worker.lock")
}

pub fn lock_path(home: &Path) -> std::path::PathBuf {
  worker_lock_path(home)
}

pub fn set_tracked_worker_pid(pid: Option<u32>) {
  if let Ok(mut g) = TRACKED_WORKER_PID.lock() {
    *g = pid;
  }
}

pub fn tracked_worker_pid() -> Option<u32> {
  TRACKED_WORKER_PID.lock().ok().and_then(|g| *g)
}

pub fn write_worker_lock(home: &Path, record: &WorkerLockRecord) {
  let path = worker_lock_path(home);
  if let Ok(text) = serde_json::to_string_pretty(record) {
    if let Ok(mut f) = fs::File::create(&path) {
      let _ = writeln!(f, "{text}");
      let _ = f.sync_all();
    }
  }
  set_tracked_worker_pid(Some(record.pid));
  tracing::info!(
    target: "IPC",
    pid = record.pid,
    port = record.port,
    branch = "worker_lock_written",
    "[IPC][workerRegistry][BLOCK_LOCK_WRITE] worker lock saved"
  );
}

pub fn read_worker_lock(home: &Path) -> Option<WorkerLockRecord> {
  let text = fs::read_to_string(worker_lock_path(home)).ok()?;
  serde_json::from_str(&text).ok()
}

pub fn remove_worker_lock(home: &Path) {
  let _ = fs::remove_file(worker_lock_path(home));
  set_tracked_worker_pid(None);
}

/// Убивает процесс и дочерние (Windows: taskkill /T).
pub fn kill_process_tree(pid: u32) -> bool {
  if pid == 0 {
    return false;
  }
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = Command::new("taskkill")
      .args(["/PID", &pid.to_string(), "/T", "/F"])
      .creation_flags(CREATE_NO_WINDOW)
      .output();
    match output {
      Ok(o) => {
        let ok = o.status.success();
        tracing::info!(
          target: "IPC",
          pid,
          branch = if ok { "kill_tree_ok" } else { "kill_tree_gone" },
          "[IPC][workerRegistry][BLOCK_KILL_TREE] taskkill finished"
        );
        ok || !process_alive(pid)
      }
      Err(e) => {
        tracing::warn!(
          error = %e,
          pid,
          branch = "kill_tree_fail",
          "[IPC][workerRegistry][BLOCK_KILL_TREE_FAIL] taskkill failed"
        );
        false
      }
    }
  }
  #[cfg(not(windows))]
  {
    Command::new("kill")
      .args(["-TERM", &format!("-{pid}")])
      .status()
      .map(|s| s.success())
      .unwrap_or(false)
  }
}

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
  const STILL_ACTIVE: u32 = 259;
  unsafe {
    let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if handle.is_null() {
      return false;
    }
    let mut code = 0u32;
    let ok = GetExitCodeProcess(handle, &mut code);
    CloseHandle(handle);
    ok != 0 && code == STILL_ACTIVE
  }
}

#[cfg(not(windows))]
fn process_alive(pid: u32) -> bool {
  Command::new("kill")
    .args(["-0", &pid.to_string()])
    .status()
    .map(|s| s.success())
    .unwrap_or(false)
}

/// PID процесса, слушающего localhost:port (Windows netstat).
pub fn pid_listening_on_port(port: u16) -> Option<u32> {
  #[cfg(windows)]
  {
    let needle = format!(":{port}");
    let output = Command::new("netstat")
      .args(["-ano", "-p", "TCP"])
      .output()
      .ok()?;
    if !output.status.success() {
      return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
      if !line.contains("LISTENING") || !line.contains(&needle) {
        continue;
      }
      let parts: Vec<&str> = line.split_whitespace().collect();
      if let Some(pid_str) = parts.last() {
        if let Ok(pid) = pid_str.parse::<u32>() {
          if pid > 0 {
            return Some(pid);
          }
        }
      }
    }
    None
  }
  #[cfg(not(windows))]
  {
    let _ = port;
    None
  }
}

fn kill_pid_if_alive(pid: u32, reason: &str) {
  if process_alive(pid) {
    tracing::info!(
      target: "IPC",
      pid,
      %reason,
      branch = "kill_pid",
      "[IPC][workerRegistry][BLOCK_KILL_PID] stopping worker process"
    );
    kill_process_tree(pid);
  }
}

/// Останавливает worker по lock, tracked PID и порту; снимает lock.
pub fn stop_all_workers(home: &Path, api: &ApiConfig) {
  if worker_is_external(api) {
    remove_worker_lock(home);
    return;
  }
  if let Some(record) = read_worker_lock(home) {
    if record.port == api.open_worker_port {
      kill_pid_if_alive(record.pid, "lock_file");
    }
  }

  if let Some(pid) = tracked_worker_pid() {
    kill_pid_if_alive(pid, "tracked");
  }

  if let Some(pid) = pid_listening_on_port(api.open_worker_port) {
    if pid != std::process::id() {
      kill_pid_if_alive(pid, "port_listener");
    }
  }

  remove_worker_lock(home);
  tracing::info!(
    target: "IPC",
    port = api.open_worker_port,
    branch = "stop_all_done",
    "[IPC][workerRegistry][BLOCK_STOP_ALL_DONE] worker cleanup finished"
  );
}

/// При старте приложения: завершить worker прошлого сеанса и освободить порт.
pub fn cleanup_stale_workers(home: &Path, api: &ApiConfig) {
  if worker_is_external(api) {
    return;
  }
  let our_pid = std::process::id();
  let mut killed = false;

  if let Some(record) = read_worker_lock(home) {
    if record.port == api.open_worker_port
      && record.parent_pid != our_pid
      && record.pid != our_pid
    {
      if process_alive(record.pid) {
        kill_pid_if_alive(record.pid, "orphan_lock");
        killed = true;
      }
    }
    remove_worker_lock(home);
  }

  if let Some(pid) = pid_listening_on_port(api.open_worker_port) {
    if pid != our_pid {
      if process_alive(pid) {
        kill_pid_if_alive(pid, "port_clear");
        killed = true;
      }
    }
  }

  set_tracked_worker_pid(None);
  if killed {
    std::thread::sleep(std::time::Duration::from_millis(400));
  }
}

/// Если worker уже слушает порт и отвечает на /health — запомнить PID.
pub fn adopt_running_worker(home: &Path, api: &ApiConfig) {
  let client = crate::WorkerClient::new(api);
  if client.health().is_err() {
    return;
  }
  if let Some(pid) = pid_listening_on_port(api.open_worker_port) {
    let record = WorkerLockRecord {
      pid,
      port: api.open_worker_port,
      parent_pid: std::process::id(),
      python: std::env::var("MEETING_RECORDER_PYTHON").unwrap_or_else(|_| "python".into()),
    };
    write_worker_lock(home, &record);
    tracing::info!(
      target: "IPC",
      pid,
      branch = "adopt_worker",
      "[IPC][workerRegistry][BLOCK_ADOPT] adopted running worker"
    );
  }
}
