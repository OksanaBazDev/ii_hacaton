//! START_MODULE_CONTRACT
//!   PURPOSE: Точка входа meeting-recorder.exe (tray + overlay + настройки).
//!   SCOPE: вызов mr_app_lib::run.
//!   DEPENDS: M-UI
//!   LINKS: M-UI
//! END_MODULE_CONTRACT

// Без консоли при запуске двойным кликом (release на Windows).
#![cfg_attr(all(target_os = "windows", not(debug_assertions)), windows_subsystem = "windows")]

fn main() {
  mr_app_lib::run();
}
