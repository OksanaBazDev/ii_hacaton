use tempfile::TempDir;

#[path = "../src/instance.rs"]
mod instance;

#[test]
fn lock_with_pid_reused_by_other_app_is_stale() {
  let tmp = TempDir::new().unwrap();
  // После падения PID из lock может достаться другой программе — это не наш экземпляр.
  let mut other = std::process::Command::new("powershell")
    .args(["-NoProfile", "-Command", "Start-Sleep -Seconds 20"])
    .spawn()
    .unwrap();
  std::fs::write(tmp.path().join(".instance.lock"), format!("{}\n", other.id())).unwrap();
  let got = instance::try_acquire_single_instance(tmp.path());
  let _ = other.kill();
  assert!(got.is_some());
}

#[test]
fn stale_lock_of_dead_process_is_replaced() {
  let tmp = TempDir::new().unwrap();
  std::fs::write(tmp.path().join(".instance.lock"), "4294967\n").unwrap();
  let guard = instance::try_acquire_single_instance(tmp.path());
  assert!(guard.is_some());
  let pid: u32 = std::fs::read_to_string(tmp.path().join(".instance.lock")).unwrap().trim().parse().unwrap();
  assert_eq!(pid, std::process::id());
}
