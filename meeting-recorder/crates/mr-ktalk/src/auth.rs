//! START_MODULE_CONTRACT
//!   PURPOSE: Брокер учётки Толка — один писатель (расширение) → много читателей (ingest-мета, recordings, bot).
//!   SCOPE: хранение текущего sessionToken + expiresAt, stale-флаг, персист через Cipher (at-rest), axum-роуты.
//!   DEPENDS: serde, serde_json, axum, tokio, tracing
//!   LINKS: M-KT-AUTH, V-M-KT-AUTH, docs/ktalk-design-detail.xml#PROTO-AUTH
//!   SECURITY: токен НЕ логируется; боевой Cipher — Windows DPAPI CurrentUser (DpapiCipher, default_cipher);
//!             IdentityCipher — только тесты/не-Windows. Файл пишется атомарно во временный + rename.
//! END_MODULE_CONTRACT

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Шифр at-rest. Боевой — DPAPI (CurrentUser). Тесты/dev — Identity/Reverse.
pub trait Cipher: Send + Sync {
    fn seal(&self, plain: &[u8]) -> Vec<u8>;
    fn open(&self, sealed: &[u8]) -> Vec<u8>;
}

/// Без шифрования (dev-режим; на Windows подменяется DPAPI).
pub struct IdentityCipher;
impl Cipher for IdentityCipher {
    fn seal(&self, plain: &[u8]) -> Vec<u8> {
        plain.to_vec()
    }
    fn open(&self, sealed: &[u8]) -> Vec<u8> {
        sealed.to_vec()
    }
}

/// Windows DPAPI (CurrentUser): расшифровать может только эта учётка Windows на этой машине.
/// open() нерасшифровываемого (старый plaintext-файл, чужая учётка) → пусто: секрет просто
/// переопубликуется писателем.
#[cfg(windows)]
pub struct DpapiCipher;

#[cfg(windows)]
impl DpapiCipher {
    fn run(input: &[u8], protect: bool) -> Option<Vec<u8>> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };
        let inb = CRYPT_INTEGER_BLOB { cbData: input.len() as u32, pbData: input.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: входной буфер жив на время вызова; выходной выделяет DPAPI, освобождаем LocalFree.
        unsafe {
            let ok = if protect {
                CryptProtectData(&inb, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&inb, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            Some(v)
        }
    }
}

#[cfg(windows)]
impl Cipher for DpapiCipher {
    fn seal(&self, plain: &[u8]) -> Vec<u8> {
        Self::run(plain, true).unwrap_or_default()
    }
    fn open(&self, sealed: &[u8]) -> Vec<u8> {
        Self::run(sealed, false).unwrap_or_default()
    }
}

/// Боевой шифр at-rest для секретов учёток (токен Толка, куки ВКС).
pub fn default_cipher() -> Box<dyn Cipher> {
    #[cfg(windows)]
    {
        Box::new(DpapiCipher)
    }
    #[cfg(not(windows))]
    {
        Box::new(IdentityCipher)
    }
}

/// Содержимое токена, как его публикует писатель (расширение).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenRecord {
    pub session_token: String,
    /// epoch millis окончания валидности (из localStorage.session.data.expiresAt).
    pub expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_url: Option<String>,
}

/// Что получает читатель: токен + признак устаревания.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenView {
    pub session_token: String,
    pub expires_at_ms: u64,
    pub stale: bool,
}

/// Брокер: хранит текущий токен в памяти + персист на диск через Cipher.
pub struct TokenBroker {
    path: PathBuf,
    cipher: Box<dyn Cipher>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    record: Option<TokenRecord>,
    forced_stale: bool,
}

impl TokenBroker {
    pub fn new(path: PathBuf, cipher: Box<dyn Cipher>) -> Self {
        let mut broker = Self { path, cipher, state: Mutex::new(State::default()) };
        broker.load();
        broker
    }

    fn load(&mut self) {
        let Ok(bytes) = std::fs::read(&self.path) else { return };
        let plain = self.cipher.open(&bytes);
        if let Ok(rec) = serde_json::from_slice::<TokenRecord>(&plain) {
            self.state.get_mut().unwrap().record = Some(rec);
        }
    }

    // START_METHOD_set
    /// Писатель публикует свежий токен. Персист атомарный (tmp + rename), токен не логируется.
    pub fn set(&self, rec: TokenRecord) -> std::io::Result<()> {
        let plain = serde_json::to_vec(&rec).expect("serialize token");
        let sealed = self.cipher.seal(&plain);
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = self.path.with_extension("tmp");
        std::fs::write(&tmp, &sealed)?;
        std::fs::rename(&tmp, &self.path)?;
        let mut st = self.state.lock().unwrap();
        st.record = Some(rec);
        st.forced_stale = false;
        tracing::info!(target: "mr_ktalk", "[KtalkAuth][broker][BLOCK_TOKEN_SET] published");
        Ok(())
    }
    // END_METHOD_set

    // START_METHOD_get
    /// Читатель запрашивает текущий токен. `now_ms` — для детерминизма в тестах.
    pub fn get(&self, now_ms: u64) -> Option<TokenView> {
        let st = self.state.lock().unwrap();
        let rec = st.record.as_ref()?;
        let stale = st.forced_stale || now_ms >= rec.expires_at_ms;
        Some(TokenView { session_token: rec.session_token.clone(), expires_at_ms: rec.expires_at_ms, stale })
    }
    // END_METHOD_get

    /// Читатель получил 401 → пометить токен устаревшим, чтобы писатель перевыпустил.
    pub fn mark_stale(&self) {
        let mut st = self.state.lock().unwrap();
        st.forced_stale = true;
        tracing::info!(target: "mr_ktalk", "[KtalkAuth][broker][BLOCK_TOKEN_STALE] refresh-hint");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// Тестовый шифр: инверсия байт — доказывает, что Cipher реально применяется (на диске не plaintext).
    struct ReverseCipher;
    impl Cipher for ReverseCipher {
        fn seal(&self, p: &[u8]) -> Vec<u8> {
            p.iter().rev().copied().collect()
        }
        fn open(&self, s: &[u8]) -> Vec<u8> {
            s.iter().rev().copied().collect()
        }
    }

    fn rec(tok: &str, exp: u64) -> TokenRecord {
        TokenRecord { session_token: tok.into(), expires_at_ms: exp, space_url: None }
    }

    #[test]
    fn auth_broker_get_after_set() {
        let tmp = tempfile::tempdir().unwrap();
        let b = TokenBroker::new(tmp.path().join("token.enc"), Box::new(IdentityCipher));
        assert!(b.get(0).is_none(), "пусто до set");
        b.set(rec("Ghh1F0UX5njMUDqXFRVx", 10_000)).unwrap();
        let v = b.get(5_000).unwrap();
        assert_eq!(v.session_token, "Ghh1F0UX5njMUDqXFRVx");
        assert!(!v.stale, "до expiry не stale");
    }

    #[test]
    fn auth_broker_expiry_marks_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let b = TokenBroker::new(tmp.path().join("token.enc"), Box::new(IdentityCipher));
        b.set(rec("t", 1_000)).unwrap();
        assert!(!b.get(999).unwrap().stale);
        assert!(b.get(1_000).unwrap().stale, "на/после expiry → stale");
    }

    #[test]
    fn auth_broker_refresh_hint_marks_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let b = TokenBroker::new(tmp.path().join("token.enc"), Box::new(IdentityCipher));
        b.set(rec("t", u64::MAX)).unwrap();
        assert!(!b.get(0).unwrap().stale);
        b.mark_stale();
        assert!(b.get(0).unwrap().stale, "refresh-hint → stale даже если не истёк");
    }

    #[test]
    fn auth_broker_cipher_applied_on_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("token.enc");
        let b = TokenBroker::new(path.clone(), Box::new(ReverseCipher));
        b.set(rec("SECRET_TOKEN_VALUE", 9)).unwrap();
        let raw = std::fs::read(&path).unwrap();
        assert!(!raw.windows(b"SECRET_TOKEN_VALUE".len()).any(|w| w == b"SECRET_TOKEN_VALUE"),
            "сырой токен не должен лежать plaintext на диске при активном Cipher");
        // и читается обратно новым инстансом (персист + open)
        let b2 = TokenBroker::new(path, Box::new(ReverseCipher));
        assert_eq!(b2.get(0).unwrap().session_token, "SECRET_TOKEN_VALUE");
    }

    #[test]
    fn auth_broker_persists_across_instances() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("sub/token.enc");
        let b = TokenBroker::new(path.clone(), Box::new(IdentityCipher));
        b.set(rec("persisted", 5)).unwrap();
        drop(b);
        let b2 = TokenBroker::new(path, Box::new(IdentityCipher));
        assert_eq!(b2.get(0).unwrap().session_token, "persisted");
    }

    #[test]
    fn auth_broker_thread_safe_shared() {
        let tmp = tempfile::tempdir().unwrap();
        let b = Arc::new(TokenBroker::new(tmp.path().join("t.enc"), Box::new(IdentityCipher)));
        b.set(rec("x", u64::MAX)).unwrap();
        let b2 = b.clone();
        std::thread::spawn(move || {
            b2.mark_stale();
        })
        .join()
        .unwrap();
        assert!(b.get(0).unwrap().stale);
    }
}

#[cfg(all(test, windows))]
mod dpapi_tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_and_garbage() {
        let c = DpapiCipher;
        let sealed = c.seal(b"secret-cookie");
        assert!(!sealed.is_empty() && sealed != b"secret-cookie");
        assert_eq!(c.open(&sealed), b"secret-cookie");
        assert!(c.open(b"{\"plain\":1}").is_empty(), "старый plaintext не расшифровывается → пусто");
    }
}
