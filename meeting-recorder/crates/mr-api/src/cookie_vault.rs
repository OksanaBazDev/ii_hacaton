// START_MODULE_CONTRACT
//   PURPOSE: Авторизация бота «из хостового браузера»: расширение в обычном Chrome пользователя публикует
//            куки ВКС (chrome.cookies), демон бота берёт их и подкладывает в свой Chrome перед встречей.
//   SCOPE: хранение кук по платформам (ktalk | dion | mtslink) с шифрованием at-rest (DPAPI), axum-роуты.
//   DEPENDS: mr_ktalk::Cipher (default_cipher), axum.
//   LINKS: M-KT-AUTH (расширение sw.js → PUT; clients/ktalk-bot/daemon.js → GET).
//   SECURITY: значения кук не логируются; файл data/auth/<platform>.cookies.enc (DPAPI CurrentUser);
//             запросы с Origin веб-страницы отклоняются (читать/писать могут только расширение и локальные
//             процессы без Origin) — сайт в браузере не утащит сессию через localhost.
// END_MODULE_CONTRACT

use std::path::PathBuf;
use std::sync::Mutex;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use mr_ktalk::Cipher;
use serde::{Deserialize, Serialize};

use crate::AppState;

pub const PLATFORMS: [&str; 3] = ["ktalk", "dion", "mtslink"];

/// Снимок кук платформы: как отдал chrome.cookies.getAll (объекты передаются как есть).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CookieSet {
    pub cookies: Vec<serde_json::Value>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

pub struct CookieVault {
    dir: PathBuf,
    cipher: Box<dyn Cipher>,
    lock: Mutex<()>,
}

impl CookieVault {
    pub fn new(dir: PathBuf, cipher: Box<dyn Cipher>) -> Self {
        Self { dir, cipher, lock: Mutex::new(()) }
    }

    fn path(&self, platform: &str) -> PathBuf {
        self.dir.join(format!("{platform}.cookies.enc"))
    }

    pub fn put(&self, platform: &str, set: &CookieSet) -> std::io::Result<()> {
        let _g = self.lock.lock().unwrap();
        std::fs::create_dir_all(&self.dir)?;
        let sealed = self.cipher.seal(&serde_json::to_vec(set)?);
        let tmp = self.path(platform).with_extension("tmp");
        std::fs::write(&tmp, sealed)?;
        std::fs::rename(tmp, self.path(platform))
    }

    pub fn get(&self, platform: &str) -> Option<CookieSet> {
        let _g = self.lock.lock().unwrap();
        let bytes = std::fs::read(self.path(platform)).ok()?;
        serde_json::from_slice(&self.cipher.open(&bytes)).ok()
    }
}

/// Пускаем только без Origin (node-демон, curl) или из расширения; веб-страницы — нет.
fn origin_ok(headers: &HeaderMap) -> bool {
    match headers.get("origin").and_then(|v| v.to_str().ok()) {
        None => true,
        Some(o) => o.starts_with("chrome-extension://"),
    }
}

fn check(platform: &str, headers: &HeaderMap) -> Option<Response> {
    if !origin_ok(headers) {
        return Some(StatusCode::FORBIDDEN.into_response());
    }
    if !PLATFORMS.contains(&platform) {
        return Some(StatusCode::NOT_FOUND.into_response());
    }
    None
}

/// PUT /auth/cookies/:platform — расширение публикует куки ВКС из браузера пользователя.
pub async fn put_cookies(
    State(state): State<AppState>,
    Path(platform): Path<String>,
    headers: HeaderMap,
    Json(mut set): Json<CookieSet>,
) -> Response {
    if let Some(r) = check(&platform, &headers) {
        return r;
    }
    if set.cookies.is_empty() {
        return StatusCode::NO_CONTENT.into_response(); // разлогинен в браузере — прошлый снимок не затираем
    }
    set.updated_at_ms = crate::ktalk::now_ms();
    match state.cookie_vault.put(&platform, &set) {
        Ok(()) => {
            tracing::info!(target: "API", platform = %platform, count = set.cookies.len(),
                "[API][cookieVault][BLOCK_PUT] куки обновлены (значения скрыты)");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// GET /auth/cookies/:platform — демон бота берёт куки для своего Chrome.
pub async fn get_cookies(State(state): State<AppState>, Path(platform): Path<String>, headers: HeaderMap) -> Response {
    if let Some(r) = check(&platform, &headers) {
        return r;
    }
    match state.cookie_vault.get(&platform) {
        Some(set) => (StatusCode::OK, Json(set)).into_response(),
        None => (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "no_cookies" }))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Rev;
    impl Cipher for Rev {
        fn seal(&self, p: &[u8]) -> Vec<u8> {
            p.iter().rev().copied().collect()
        }
        fn open(&self, s: &[u8]) -> Vec<u8> {
            s.iter().rev().copied().collect()
        }
    }

    #[test]
    fn vault_roundtrip_sealed_on_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let v = CookieVault::new(tmp.path().to_path_buf(), Box::new(Rev));
        let set = CookieSet { cookies: vec![serde_json::json!({"name": "vc-authentication-token", "value": "SECRET"})], updated_at_ms: 1 };
        v.put("dion", &set).unwrap();
        let raw = std::fs::read(tmp.path().join("dion.cookies.enc")).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("\"SECRET\""), "на диске не plaintext");
        assert_eq!(v.get("dion").unwrap().cookies[0]["value"], "SECRET");
        assert!(v.get("ktalk").is_none());
    }

    #[test]
    fn web_origin_rejected() {
        let mut h = HeaderMap::new();
        assert!(origin_ok(&h));
        h.insert("origin", "chrome-extension://abc".parse().unwrap());
        assert!(origin_ok(&h));
        h.insert("origin", "https://evil.example".parse().unwrap());
        assert!(!origin_ok(&h));
    }
}
