//! START_MODULE_CONTRACT
//!   PURPOSE: Проверка разрешения Windows на доступ к микрофону.
//!   SCOPE: чтение ConsentStore, открытие настроек приватности, предупреждение.
//!   DEPENDS: нет
//!   LINKS: M-UI
//! END_MODULE_CONTRACT

#[cfg(windows)]
use winreg::{
  enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
  RegKey, HKEY,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionAccess {
  Allowed,
  Denied,
  Unknown,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct WindowsMicrophonePermissionStatus {
  pub supported: bool,
  pub overall_access: PermissionAccess,
  pub device_access: PermissionAccess,
  pub app_access: PermissionAccess,
  pub desktop_app_access: PermissionAccess,
}

#[cfg(windows)]
fn read_registry_permission_access(root_hkey: HKEY, path: &str) -> PermissionAccess {
  let root = RegKey::predef(root_hkey);
  let Ok(key) = root.open_subkey(path) else {
    return PermissionAccess::Unknown;
  };
  let Ok(value) = key.get_value::<String, _>("Value") else {
    return PermissionAccess::Unknown;
  };
  match value.to_ascii_lowercase().as_str() {
    "allow" => PermissionAccess::Allowed,
    "deny" => PermissionAccess::Denied,
    _ => PermissionAccess::Unknown,
  }
}

#[cfg(windows)]
pub fn windows_microphone_permission_status() -> WindowsMicrophonePermissionStatus {
  const MICROPHONE_PATH: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone";
  const DESKTOP_APPS_PATH: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged";

  let device_access = read_registry_permission_access(HKEY_LOCAL_MACHINE, MICROPHONE_PATH);
  let app_access = read_registry_permission_access(HKEY_CURRENT_USER, MICROPHONE_PATH);
  let desktop_app_access = read_registry_permission_access(HKEY_CURRENT_USER, DESKTOP_APPS_PATH);

  let overall_access = if [device_access, app_access, desktop_app_access]
    .into_iter()
    .any(|access| access == PermissionAccess::Denied)
  {
    PermissionAccess::Denied
  } else if [device_access, app_access, desktop_app_access]
    .into_iter()
    .all(|access| access == PermissionAccess::Allowed)
  {
    PermissionAccess::Allowed
  } else {
    PermissionAccess::Unknown
  };

  WindowsMicrophonePermissionStatus {
    supported: true,
    overall_access,
    device_access,
    app_access,
    desktop_app_access,
  }
}

#[cfg(not(windows))]
pub fn windows_microphone_permission_status() -> WindowsMicrophonePermissionStatus {
  WindowsMicrophonePermissionStatus {
    supported: false,
    overall_access: PermissionAccess::Unknown,
    device_access: PermissionAccess::Unknown,
    app_access: PermissionAccess::Unknown,
    desktop_app_access: PermissionAccess::Unknown,
  }
}

pub fn open_microphone_privacy_settings() -> Result<(), String> {
  #[cfg(windows)]
  {
    std::process::Command::new("cmd")
      .args(["/C", "start", "", "ms-settings:privacy-microphone"])
      .spawn()
      .map_err(|e| format!("не удалось открыть настройки микрофона: {e}"))?;
    return Ok(());
  }
  #[cfg(not(windows))]
  {
    let _ = ();
    Err("только Windows".into())
  }
}

/// Предупреждение при старте, если глобально запрещён микрофон для классических приложений.
pub fn warn_if_microphone_likely_denied() {
  #[cfg(windows)]
  {
    let status = windows_microphone_permission_status();
    if !status.supported {
      return;
    }
    if status.overall_access == PermissionAccess::Denied {
      crate::notify::show_warning(
        "Доступ к микрофону в Windows выключен или ограничен.\n\n\
         Параметры → Конфиденциальность и защита → Микрофон:\n\
         • включите «Доступ к микрофону»\n\
         • включите «Разрешить классическим приложениям…»\n\
         • разрешите Meeting Recorder (meeting-recorder.exe)",
      );
      let _ = open_microphone_privacy_settings();
      tracing::warn!(
        ?status,
        branch = "mic_permission_denied",
        "[UI][startup][BLOCK_MIC_PERMISSION_DENIED] Windows microphone access denied"
      );
    }
  }
}
