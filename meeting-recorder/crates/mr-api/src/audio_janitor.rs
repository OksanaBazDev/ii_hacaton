// START_MODULE_CONTRACT
//   PURPOSE: Удаление аудио (WAV) встреч после готовой расшифровки — звук не хранится (storage.keep_audio=false).
//   SCOPE: периодический обход meetings_dir: status=ready + WAV не менялись дольше AUDIO_GRACE → удалить *.wav
//          (ktalk.json, транскрипт, md остаются). Ошибочные/идущие встречи не трогаются.
//   DEPENDS: mr-config (storage.keep_audio, meetings_dir), meeting.json (status).
//   LINKS: M-API. Почему не сразу после транскрибации: живые встречи ВКС перетранскрибируются по
//          растущему WAV каждые 30с, а переподключение дописывает в тот же WAV (окно — до 20 мин).
// END_MODULE_CONTRACT

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use mr_config::ConfigCache;

/// Сколько WAV должны «молчать», чтобы встречу считать закрытой навсегда (= TTL переподключения комнаты).
pub const AUDIO_GRACE: Duration = Duration::from_secs(20 * 60);
const SWEEP_EVERY: Duration = Duration::from_secs(5 * 60);

// START_FUNCTION_sweep
/// Один проход: возвращает (встреч очищено, байт освобождено).
pub fn sweep(meetings_dir: &Path, now: SystemTime) -> (usize, u64) {
    let mut meetings = 0;
    let mut bytes = 0;
    let Ok(entries) = std::fs::read_dir(meetings_dir) else { return (0, 0) };
    for e in entries.flatten() {
        let dir = e.path();
        let ready = std::fs::read_to_string(dir.join("meeting.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .is_some_and(|v| v["status"] == "ready");
        if !ready {
            continue;
        }
        let Ok(files) = std::fs::read_dir(dir.join("audio")) else { continue };
        let wavs: Vec<(std::path::PathBuf, std::fs::Metadata)> = files
            .flatten()
            .filter(|f| f.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("wav")))
            .filter_map(|f| f.metadata().ok().map(|m| (f.path(), m)))
            .collect();
        if wavs.is_empty() {
            continue;
        }
        let fresh = wavs.iter().any(|(_, m)| {
            m.modified().ok().and_then(|t| now.duration_since(t).ok()).map_or(true, |age| age < AUDIO_GRACE)
        });
        if fresh {
            continue; // встреча могла ещё не закончиться / возобновиться
        }
        for (path, meta) in &wavs {
            if std::fs::remove_file(path).is_ok() {
                bytes += meta.len();
            }
        }
        meetings += 1;
        tracing::info!(target: "API", folder = %dir.display(), "[API][audioJanitor][BLOCK_PURGE] аудио удалено после расшифровки");
    }
    (meetings, bytes)
}
// END_FUNCTION_sweep

/// Фоновая чистка (если есть tokio-рантайм): сразу и затем каждые SWEEP_EVERY.
pub fn spawn(home: std::path::PathBuf, config: Arc<ConfigCache>) {
    let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
    rt.spawn(async move {
        loop {
            let cfg = config.get();
            if !cfg.storage.keep_audio {
                let dir = home.join(&cfg.storage.meetings_dir);
                let (n, b) = tokio::task::spawn_blocking(move || sweep(&dir, SystemTime::now())).await.unwrap_or((0, 0));
                if n > 0 {
                    tracing::info!(target: "API", meetings = n, mb = b / 1_048_576, "[API][audioJanitor][BLOCK_SWEEP] done");
                }
            }
            tokio::time::sleep(SWEEP_EVERY).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meeting(root: &Path, name: &str, status: &str) -> std::path::PathBuf {
        let d = root.join(name);
        std::fs::create_dir_all(d.join("audio")).unwrap();
        std::fs::write(d.join("meeting.json"), format!(r#"{{"status":"{status}"}}"#)).unwrap();
        std::fs::write(d.join("audio/mixed.wav"), b"RIFF....").unwrap();
        std::fs::write(d.join("audio/ktalk.json"), b"{}").unwrap();
        d
    }

    #[test]
    fn purges_only_ready_and_quiet() {
        let tmp = tempfile::tempdir().unwrap();
        let ready = meeting(tmp.path(), "a", "ready");
        let err = meeting(tmp.path(), "b", "error");
        // «сейчас» = через 21 мин → WAV молчат дольше AUDIO_GRACE
        let later = SystemTime::now() + Duration::from_secs(21 * 60);
        assert_eq!(sweep(tmp.path(), later).0, 1);
        assert!(!ready.join("audio/mixed.wav").exists());
        assert!(ready.join("audio/ktalk.json").exists(), "sidecar остаётся");
        assert!(err.join("audio/mixed.wav").exists(), "ошибочные не трогаем (можно перезапустить)");
    }

    #[test]
    fn keeps_fresh_audio() {
        let tmp = tempfile::tempdir().unwrap();
        let ready = meeting(tmp.path(), "a", "ready");
        assert_eq!(sweep(tmp.path(), SystemTime::now()).0, 0);
        assert!(ready.join("audio/mixed.wav").exists(), "встреча могла возобновиться");
    }
}
