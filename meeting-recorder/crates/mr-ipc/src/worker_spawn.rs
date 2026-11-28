//! START_MODULE_CONTRACT
//!   PURPOSE: Запуск Python worker (uvicorn) по требованию.
//!   SCOPE: ensure_worker (перезапуск упавшего), stop_worker, поиск python-worker и .venv.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-IPC, RW-301
//! END_MODULE_CONTRACT

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use mr_config::{load_config, ApiConfig};

use crate::worker_registry::{
  adopt_running_worker, worker_is_external, remove_worker_lock, set_tracked_worker_pid,
  stop_all_workers, write_worker_lock, WorkerLockRecord,
};
use crate::WorkerClient;

static WORKER_CHILD: Mutex<Option<Child>> = Mutex::new(None);
static SPAWN_MUTEX: Mutex<()> = Mutex::new(());

const WORKER_LOOPBACK_HOST: &str = "127.0.0.1";

/// START_METHOD_ensure_worker
/// START_CONTRACT: ensure_worker
///   PURPOSE: Поднять worker если /health недоступен; иначе no-op.
///   INPUTS: portable home, ApiConfig
///   OUTPUTS: worker отвечает на /health
///   SIDE_EFFECTS: spawn процесса python/uvicorn (один раз на процесс)
///   LINKS: M-IPC, technology.xml IPC
/// END_CONTRACT: ensure_worker
pub fn ensure_worker(home: &Path, api: &ApiConfig) -> anyhow::Result<()> {
  if worker_is_external(api) {
    let client = WorkerClient::new(api);
    return client.health().map(|_| ()).map_err(|e| {
      anyhow::anyhow!("внешний воркер (Docker) на порту {} не отвечает: {e}", api.open_worker_port)
    });
  }

  let client = WorkerClient::new(api);
  if client.health().is_ok() {
    adopt_running_worker(home, api);
    tracing::info!(
      target: "IPC",
      branch = "already_running",
      "[IPC][ensureWorker][BLOCK_HEALTH_OK] worker already up"
    );
    return Ok(());
  }

  let _spawn_guard = SPAWN_MUTEX
    .lock()
    .map_err(|e| anyhow::anyhow!("spawn lock poisoned: {e}"))?;

  if client.health().is_ok() {
    adopt_running_worker(home, api);
    tracing::info!(
      target: "IPC",
      branch = "already_running",
      "[IPC][ensureWorker][BLOCK_HEALTH_OK] worker became healthy"
    );
    return Ok(());
  }

  // Упавший ранее воркер (например, сбой Python) не должен блокировать перезапуск навсегда.
  let need_spawn = match WORKER_CHILD.lock() {
    Ok(mut g) => {
      let exited = g
        .as_mut()
        .map(|child| !matches!(child.try_wait(), Ok(None)))
        .unwrap_or(false);
      if exited {
        tracing::warn!(
          target: "IPC",
          branch = "worker_exited",
          "[IPC][ensureWorker][BLOCK_WORKER_EXITED] previously spawned worker exited, respawning"
        );
        *g = None;
      }
      g.is_none()
    }
    Err(_) => true,
  };

  if need_spawn {
    spawn_worker_process(home, api)?;
  } else {
    tracing::info!(
      target: "IPC",
      branch = "spawn_pending",
      "[IPC][ensureWorker][BLOCK_SPAWN_WAIT] waiting for worker started earlier"
    );
  }

  for attempt in 0..60 {
    if client.health().is_ok() {
      tracing::info!(
        target: "IPC",
        attempt,
        branch = "spawn_ok",
        "[IPC][ensureWorker][BLOCK_SPAWN_WORKER] worker started"
      );
      return Ok(());
    }
    std::thread::sleep(Duration::from_millis(500));
  }

  tracing::warn!(
    target: "IPC",
    branch = "spawn_timeout",
    "[IPC][ensureWorker][BLOCK_HEALTH_FAIL] worker start timeout"
  );
  anyhow::bail!("worker did not become healthy within 30s")
}
/// END_METHOD_ensure_worker

/// Ждёт ответа worker /health (после ensure_worker).
pub fn wait_for_worker_healthy(api: &ApiConfig, max_ms: u64) -> anyhow::Result<()> {
  let client = WorkerClient::new(api);
  let step = 200u64;
  let mut waited = 0u64;
  while waited < max_ms {
    if client.health().is_ok() {
      return Ok(());
    }
    std::thread::sleep(Duration::from_millis(step));
    waited += step;
  }
  anyhow::bail!(
    "worker на порту {} не отвечает на /health",
    api.open_worker_port
  )
}

/// Останавливает Python worker (дочерний handle, lock-файл, порт).
pub fn stop_worker(home: &Path, api: &ApiConfig) {
  tracing::info!(
    target: "IPC",
    branch = "stop_start",
    "[IPC][stopWorker][BLOCK_STOP_START] stopping workers"
  );

  if let Ok(mut guard) = WORKER_CHILD.lock() {
    if let Some(mut proc) = guard.take() {
      let pid = proc.id();
      set_tracked_worker_pid(Some(pid));
      match proc.kill() {
        Ok(()) => {
          let _ = proc.wait();
          tracing::info!(
            target: "IPC",
            pid,
            branch = "child_kill_ok",
            "[IPC][stopWorker][BLOCK_CHILD_KILL_OK] spawned worker stopped"
          );
        }
        Err(e) => {
          tracing::warn!(
            error = %e,
            pid,
            branch = "child_kill_fail",
            "[IPC][stopWorker][BLOCK_CHILD_KILL_FAIL] child kill failed, fallback to tree kill"
          );
        }
      }
    }
  }

  stop_all_workers(home, api);
  remove_worker_lock(home);
}

fn spawn_worker_process(home: &Path, api: &ApiConfig) -> anyhow::Result<()> {
  let worker_dir = find_python_worker_dir(home)
    .ok_or_else(|| anyhow::anyhow!("python-worker directory not found under {home:?}"))?;
  let cfg = load_config(home).unwrap_or_default();
  let python = std::env::var("MEETING_RECORDER_PYTHON").unwrap_or_else(|_| "python".to_string());
  let port = api.open_worker_port.to_string();

  let models_dir = resolve_data_path(home, &cfg.storage.models_dir);
  let templates_dir = resolve_data_path(home, &cfg.storage.templates_dir);

  tracing::info!(
    target: "IPC",
    dir = %worker_dir.display(),
    %port,
    branch = "spawn_start",
    "[IPC][ensureWorker][BLOCK_SPAWN_START] launching python worker"
  );

  let python_exe = resolve_worker_python_executable(&worker_dir, &python);
  let mut cmd = Command::new(&python_exe);
  cmd
    .current_dir(&worker_dir)
    .env("MEETING_RECORDER_HOME", home.as_os_str())
    .env("MEETING_RECORDER_MODELS_DIR", models_dir.as_os_str())
    .env("MEETING_RECORDER_TEMPLATES_DIR", templates_dir.as_os_str())
    .env("MEETING_RECORDER_MODEL_VARIANT", &cfg.stt.model_variant)
    .args([
      "-m",
      "uvicorn",
      "meeting_recorder.main:app",
      "--host",
      WORKER_LOOPBACK_HOST,
      "--port",
      &port,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null());
  let stderr_log = resolve_data_path(home, &cfg.storage.logs_dir).join("worker.stderr.log");
  if let Some(parent) = stderr_log.parent() {
    let _ = std::fs::create_dir_all(parent);
  }
  if let Ok(stderr_file) = std::fs::File::create(&stderr_log) {
    cmd.stderr(Stdio::from(stderr_file));
    tracing::info!(
      target: "IPC",
      path = %stderr_log.display(),
      branch = "worker_stderr_log",
      "[IPC][ensureWorker][BLOCK_WORKER_STDERR_LOG] worker stderr -> file"
    );
  } else {
    cmd.stderr(Stdio::null());
  }
  hide_subprocess_console(&mut cmd);

  let child = cmd
    .spawn()
    .map_err(|e| anyhow::anyhow!("failed to spawn worker ({python_exe}): {e}"))?;

  let pid = child.id();
  let record = WorkerLockRecord {
    pid,
    port: api.open_worker_port,
    parent_pid: std::process::id(),
    python: python.clone(),
  };
  write_worker_lock(home, &record);

  if let Ok(mut guard) = WORKER_CHILD.lock() {
    *guard = Some(child);
  }
  Ok(())
}

/// Предпочитает python-worker/.venv, иначе MEETING_RECORDER_PYTHON / PATH.
fn resolve_worker_python_executable(worker_dir: &Path, python: &str) -> String {
  if std::env::var("MEETING_RECORDER_PYTHON").is_ok() {
    return resolve_system_python_executable(python);
  }
  #[cfg(windows)]
  let venv_py = worker_dir.join(".venv").join("Scripts").join("python.exe");
  #[cfg(not(windows))]
  let venv_py = worker_dir.join(".venv").join("bin").join("python");
  if venv_py.is_file() {
    tracing::info!(
      target: "IPC",
      exe = %venv_py.display(),
      branch = "worker_venv",
      "[IPC][ensureWorker][BLOCK_WORKER_VENV] using python-worker .venv"
    );
    return venv_py.to_string_lossy().into_owned();
  }
  resolve_system_python_executable(python)
}

/// На Windows — без консоли: pythonw рядом с python и CREATE_NO_WINDOW.
fn resolve_system_python_executable(python: &str) -> String {
  #[cfg(windows)]
  {
    let path = Path::new(python);
    if path
      .file_name()
      .and_then(|n| n.to_str())
      .is_some_and(|n| n.eq_ignore_ascii_case("python.exe"))
    {
      let pythonw = path.with_file_name("pythonw.exe");
      if pythonw.is_file() {
        tracing::info!(
          target: "IPC",
          branch = "pythonw_sibling",
          exe = %pythonw.display(),
          "[IPC][ensureWorker][BLOCK_PYTHONW] using pythonw.exe next to python.exe"
        );
        return pythonw.to_string_lossy().into_owned();
      }
    }
    if python.eq_ignore_ascii_case("python") {
      if let Some(pythonw) = find_executable_on_path("pythonw.exe") {
        tracing::info!(
          target: "IPC",
          branch = "pythonw_path",
          exe = %pythonw,
          "[IPC][ensureWorker][BLOCK_PYTHONW] using pythonw from PATH"
        );
        return pythonw;
      }
    }
  }
  python.to_string()
}

#[cfg(windows)]
fn hide_subprocess_console(cmd: &mut Command) {
  use std::os::windows::process::CommandExt;
  const CREATE_NO_WINDOW: u32 = 0x0800_0000;
  cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_subprocess_console(_cmd: &mut Command) {}

#[cfg(windows)]
fn find_executable_on_path(name: &str) -> Option<String> {
  let path_var = std::env::var_os("PATH")?;
  for dir in std::env::split_paths(&path_var) {
    let candidate = dir.join(name);
    if candidate.is_file() {
      return Some(candidate.to_string_lossy().into_owned());
    }
  }
  None
}

fn resolve_data_path(home: &Path, relative: &str) -> PathBuf {
  let p = PathBuf::from(relative);
  if p.is_absolute() {
    p
  } else {
    home.join(p)
  }
}

fn find_python_worker_dir(home: &Path) -> Option<PathBuf> {
  let mut candidates = vec![
    home.join("python-worker"),
    PathBuf::from("python-worker"),
  ];
  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      candidates.push(parent.join("python-worker"));
      candidates.push(parent.join("..").join("python-worker"));
    }
  }
  if let Ok(env_home) = std::env::var("MEETING_RECORDER_HOME") {
    candidates.push(PathBuf::from(env_home).join("python-worker"));
  }
  for dir in candidates {
    if dir.join("meeting_recorder").join("main.py").is_file() {
      return Some(dir.canonicalize().unwrap_or(dir));
    }
  }
  None
}

#[cfg(test)]
mod tests {
  use super::*;
  use tempfile::TempDir;

  #[test]
  fn find_python_worker_dir_in_repo() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
      .join("..")
      .join("..");
    let found = find_python_worker_dir(&root);
    assert!(found.is_some(), "expected python-worker under repo root");
  }

  #[test]
  fn find_python_worker_dir_missing() {
    let tmp = TempDir::new().unwrap();
    assert!(find_python_worker_dir(tmp.path()).is_none());
  }
}
