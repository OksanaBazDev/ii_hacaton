//! START_MODULE_CONTRACT
//!   PURPOSE: Сообщения пользователю без консоли.
//!   SCOPE: show_warning / show_info (Windows MessageBox).
//!   DEPENDS: нет
//!   LINKS: M-UI
//! END_MODULE_CONTRACT

#[cfg(windows)]
pub fn show_warning(message: &str) {
  use std::os::windows::process::CommandExt;
  const CREATE_NO_WINDOW: u32 = 0x0800_0000;
  let escaped = message.replace('\'', "''");
  let script = format!(
    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('{escaped}','Meeting Recorder',[System.Windows.Forms.MessageBoxButtons]::OK,[System.Windows.Forms.MessageBoxIcon]::Warning)"
  );
  let _ = std::process::Command::new("powershell")
    .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
    .creation_flags(CREATE_NO_WINDOW)
    .spawn();
}

#[cfg(not(windows))]
pub fn show_warning(message: &str) {
  eprintln!("{message}");
}

#[cfg(windows)]
pub fn show_info(message: &str) {
  use std::os::windows::process::CommandExt;
  const CREATE_NO_WINDOW: u32 = 0x0800_0000;
  let escaped = message.replace('\'', "''");
  let script = format!(
    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('{escaped}','Meeting Recorder',[System.Windows.Forms.MessageBoxButtons]::OK,[System.Windows.Forms.MessageBoxIcon]::Information)"
  );
  let _ = std::process::Command::new("powershell")
    .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
    .creation_flags(CREATE_NO_WINDOW)
    .spawn();
}

#[cfg(not(windows))]
pub fn show_info(message: &str) {
  eprintln!("{message}");
}
