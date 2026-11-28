//! START_MODULE_CONTRACT
//!   PURPOSE: Модель 3 — завершённые записи Толка (API) → аудио → CaptureBundle(source=recording).
//!   SCOPE: клиент /api/recordings + /recording-blob (range), парсинг, маппинг в bundle, ffmpeg extract, дедуп по key.
//!   DEPENDS: M-KT-CONTRACT, M-KT-AUTH (токен), reqwest(blocking), serde
//!   LINKS: M-KT-REC, V-M-KT-REC, docs/ktalk-design-detail.xml, docs/ktalk-integration-plan.xml#KT-2
//!   NOTE: Живой list/download/E2E (P9-923) требуют валидного sessionToken из брокера.
//! END_MODULE_CONTRACT

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Deserialize;

use crate::bundle::{CaptureBundle, Participant, Source, Track, TrackKind};

#[derive(Debug, Clone, Deserialize)]
pub struct RecUser {
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub firstname: Option<String>,
    #[serde(default)]
    pub surname: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecParticipant {
    #[serde(rename = "userInfo", default)]
    pub user_info: Option<RecUser>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecQuality {
    pub name: String,
    #[serde(rename = "fileUrl", default)]
    pub file_url: Option<String>,
}

/// Запись из GET /api/recordings (поля — как в живом ответе your-company.ktalk.ru).
#[derive(Debug, Clone, Deserialize)]
pub struct Recording {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(rename = "createdDate", default)]
    pub created_date: Option<String>,
    #[serde(default)]
    pub duration: Option<i64>,
    #[serde(rename = "hasAudioRecord", default)]
    pub has_audio: bool,
    #[serde(default)]
    pub participants: Vec<RecParticipant>,
    #[serde(default)]
    pub qualities: Vec<RecQuality>,
}

#[derive(Debug, Deserialize)]
struct RecordingsPage {
    #[serde(default)]
    recordings: Vec<Recording>,
}

/// Отредактировать reqwest-ошибку: убрать URL (в нём ?sessionToken=…), оставить суть.
fn redact(e: reqwest::Error) -> anyhow::Error {
    let kind = if e.is_timeout() {
        "таймаут"
    } else if e.is_connect() {
        "ошибка соединения"
    } else if e.is_status() {
        "HTTP-статус ошибки"
    } else {
        "сетевая ошибка"
    };
    anyhow::anyhow!("запрос к API Толка не удался: {kind} (URL с токеном скрыт)")
}

/// Разобрать ответ /api/recordings (управляемая ошибка).
pub fn parse_recordings(json: &str) -> serde_json::Result<Vec<Recording>> {
    Ok(serde_json::from_str::<RecordingsPage>(json)?.recordings)
}

fn full_name(u: &RecUser) -> Option<String> {
    let key = u.key.clone()?;
    let name = format!(
        "{} {}",
        u.firstname.clone().unwrap_or_default(),
        u.surname.clone().unwrap_or_default()
    )
    .trim()
    .to_string();
    Some(if name.is_empty() { key } else { name })
}

// START_FUNCTION_recording_to_bundle
/// Запись → CaptureBundle(source=recording): участники из карточки, один микс-трек.
pub fn recording_to_bundle(rec: &Recording) -> CaptureBundle {
    let mut b = CaptureBundle::new(
        rec.id.clone(),
        Source::Recording,
        rec.created_date.clone().unwrap_or_default(),
    );
    b.title = rec.title.clone();
    for p in &rec.participants {
        if let Some(u) = &p.user_info {
            if let (Some(key), Some(display)) = (u.key.clone(), full_name(u)) {
                b.participants.push(Participant { key, display_name: display, endpoint_id: None, ..Default::default() });
            }
        }
    }
    // Запись отдаётся общим миксом → одна дорожка kind=mixed (диаризация на воркере — fallback).
    b.tracks.push(Track {
        track_id: format!("recording-{}", rec.id),
        participant_key: None,
        kind: TrackKind::Mixed,
        ssrc: None,
        start_unix_ms: None,
    });
    b
}
// END_FUNCTION_recording_to_bundle

/// Выбор качества для скачивания: предпочесть «audio», иначе первое доступное.
pub fn pick_quality(rec: &Recording) -> Option<&RecQuality> {
    rec.qualities
        .iter()
        .find(|q| q.name.to_lowercase().contains("audio"))
        .or_else(|| rec.qualities.first())
}

/// Клиент записей Толка (blocking). Токен — из брокера M-KT-AUTH.
pub struct RecordingsClient {
    base_url: String,
    token: String,
    http: reqwest::blocking::Client,
}

impl RecordingsClient {
    pub fn new(base_url: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            token: token.into(),
            http: reqwest::blocking::Client::new(),
        }
    }

    /// GET /api/recordings?sessionToken=… (P9-920). 401 → вызвать refresh-hint у брокера.
    /// Ошибки редактируются (не светим токен из URL в сообщении/логах).
    pub fn list(&self) -> anyhow::Result<Vec<Recording>> {
        let url = format!("{}/api/recordings?sessionToken={}", self.base_url, self.token);
        let resp = self.http.get(url).send().map_err(redact)?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            anyhow::bail!("401: токен протух — нужен refresh-hint брокеру");
        }
        let text = resp.error_for_status().map_err(redact)?.text().map_err(redact)?;
        Ok(parse_recordings(&text)?)
    }

    /// Скачать blob записи (range-стрим) на диск (P9-920). Возвращает число байт.
    pub fn download_blob(&self, key: &str, quality: &str, out: &Path) -> anyhow::Result<u64> {
        let url = format!("{}/recording-blob/{}/{}?sessionToken={}", self.base_url, key, quality, self.token);
        let mut resp = self.http.get(url).send().map_err(redact)?.error_for_status().map_err(redact)?;
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = std::fs::File::create(out)?;
        let n = resp.copy_to(&mut file)?;
        file.flush()?;
        Ok(n)
    }
}

// START_FUNCTION_ffmpeg_extract_args
/// Аргументы ffmpeg для извлечения моно-дорожки 48к из mp4 (P9-921).
pub fn ffmpeg_extract_args(input: &Path, out_wav: &Path) -> Vec<String> {
    vec![
        "-y".into(),
        "-i".into(),
        input.to_string_lossy().into_owned(),
        "-vn".into(),
        "-ac".into(),
        "1".into(),
        "-ar".into(),
        "48000".into(),
        "-f".into(),
        "wav".into(),
        out_wav.to_string_lossy().into_owned(),
    ]
}
// END_FUNCTION_ffmpeg_extract_args

/// Извлечь аудио из mp4 в wav через ffmpeg (P9-921). ffmpeg должен быть в PATH.
pub fn extract_audio(input: &Path, out_wav: &Path) -> anyhow::Result<()> {
    let status = Command::new("ffmpeg").args(ffmpeg_extract_args(input, out_wav)).status()?;
    if !status.success() {
        anyhow::bail!("ffmpeg завершился с ошибкой: {status}");
    }
    Ok(())
}

/// Индекс обработанных записей (дедуп по recording key) — P9-922.
pub struct ProcessedIndex {
    path: PathBuf,
    keys: BTreeSet<String>,
}

impl ProcessedIndex {
    pub fn load(path: PathBuf) -> Self {
        let keys = std::fs::read_to_string(&path)
            .map(|s| s.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
            .unwrap_or_default();
        Self { path, keys }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.keys.contains(key)
    }

    /// Пометить ключ обработанным (идемпотентно, атомарная дозапись файла).
    pub fn mark(&mut self, key: &str) -> std::io::Result<()> {
        if !self.keys.insert(key.to_string()) {
            return Ok(());
        }
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let body = self.keys.iter().cloned().collect::<Vec<_>>().join("\n") + "\n";
        let tmp = self.path.with_extension("tmp");
        std::fs::write(&tmp, body)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

/// Отобрать новые записи для обработки: со звуком и ещё не в индексе (P9-922).
pub fn plan_new_recordings<'a>(recs: &'a [Recording], index: &ProcessedIndex) -> Vec<&'a Recording> {
    recs.iter().filter(|r| r.has_audio && !index.contains(&r.id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{"recordings":[
        {"id":"mDVGFqii8MIrvAlDHDQO","title":"запись презы","createdDate":"2026-10-23T13:01:15.058Z",
         "duration":4242,"hasAudioRecord":true,
         "participants":[{"userInfo":{"key":"dd7123a8","firstname":"Иван","surname":"Котельников"}}],
         "qualities":[{"name":"900p","fileUrl":"/recording-blob/mDVGFqii8MIrvAlDHDQO/900p"}]}
    ]}"#;

    #[test]
    fn recordings_list_parses_live_shape() {
        let recs = parse_recordings(SAMPLE).unwrap();
        assert_eq!(recs.len(), 1);
        let r = &recs[0];
        assert_eq!(r.id, "mDVGFqii8MIrvAlDHDQO");
        assert!(r.has_audio);
        assert_eq!(r.duration, Some(4242));
        assert_eq!(r.participants[0].user_info.as_ref().unwrap().key.as_deref(), Some("dd7123a8"));
        assert_eq!(pick_quality(r).unwrap().name, "900p");
    }

    #[test]
    fn rec_to_bundle_maps_participants_and_mixed_track() {
        let recs = parse_recordings(SAMPLE).unwrap();
        let b = recording_to_bundle(&recs[0]);
        assert_eq!(b.source, Source::Recording);
        assert_eq!(b.title.as_deref(), Some("запись презы"));
        assert_eq!(b.display_name("dd7123a8"), Some("Иван Котельников"));
        assert_eq!(b.tracks.len(), 1);
        assert_eq!(b.tracks[0].kind, TrackKind::Mixed);
    }

    #[test]
    fn rec_extract_ffmpeg_args() {
        let args = ffmpeg_extract_args(Path::new("in.mp4"), Path::new("out.wav"));
        assert!(args.contains(&"-vn".to_string()));
        assert_eq!(args.windows(2).find(|w| w[0] == "-ar").map(|w| w[1].clone()), Some("48000".to_string()));
        assert_eq!(args.last().unwrap(), "out.wav");
    }

    #[test]
    fn rec_dedup_persists_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("processed.txt");
        let mut idx = ProcessedIndex::load(path.clone());
        assert!(!idx.contains("rec-1"));
        idx.mark("rec-1").unwrap();
        idx.mark("rec-1").unwrap(); // идемпотентно
        assert!(idx.contains("rec-1"));
        // новый инстанс видит сохранённое
        let idx2 = ProcessedIndex::load(path);
        assert!(idx2.contains("rec-1"));
        assert!(!idx2.contains("rec-2"));
    }

    #[test]
    fn rec_dedup_plan_skips_processed_and_no_audio() {
        let json = r#"{"recordings":[
            {"id":"a","hasAudioRecord":true},
            {"id":"b","hasAudioRecord":true},
            {"id":"c","hasAudioRecord":false}
        ]}"#;
        let recs = parse_recordings(json).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let mut idx = ProcessedIndex::load(tmp.path().join("p.txt"));
        idx.mark("a").unwrap();
        let plan: Vec<_> = plan_new_recordings(&recs, &idx).iter().map(|r| r.id.clone()).collect();
        assert_eq!(plan, vec!["b".to_string()], "a обработан, c без звука → только b");
    }

    #[test]
    fn rec_to_bundle_falls_back_to_key_when_no_name() {
        let json = r#"{"recordings":[{"id":"x","participants":[{"userInfo":{"key":"k9"}}],"qualities":[]}]}"#;
        let recs = parse_recordings(json).unwrap();
        let b = recording_to_bundle(&recs[0]);
        assert_eq!(b.display_name("k9"), Some("k9"));
    }
}
