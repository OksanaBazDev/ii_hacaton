//! START_MODULE_CONTRACT
//!   PURPOSE: CaptureBundle — единый нормализованный артефакт, шов capture↔transcription.
//!   SCOPE: типы и (де)сериализация serde; версия схемы; валидация. Без сети и IO.
//!   DEPENDS: serde
//!   LINKS: M-KT-CONTRACT, V-M-KT-CONTRACT, docs/capture-bundle.schema.json
//! END_MODULE_CONTRACT

use serde::{Deserialize, Serialize};

/// Версия контракта. Несовпадение — управляемый отказ валидации, не паника.
pub const SCHEMA_VERSION: &str = "1.0";

/// Источник захвата. Определяет ветку транскрипции (имена из Jitsi vs диаризация микса).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// Браузерное расширение (Модель 1).
    Ext,
    /// Headless-бот (Модель 2).
    Bot,
    /// Завершённая запись Толка, скачанная по API (Модель 3).
    Recording,
}

/// Вид дорожки. per_speaker — звук одного участника (имя из сигналинга, без диаризации).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackKind {
    /// Отдельная дорожка одного удалённого участника.
    PerSpeaker,
    /// Серверный микс всех (fallback; диаризация на воркере).
    Mixed,
    /// Собственный микрофон пользователя («Вы»).
    #[serde(rename = "self")]
    SelfTrack,
}

/// Тип события на таймлайне встречи.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    Join,
    Leave,
    DominantSpeaker,
}

/// Участник встречи. `key` совпадает с `createdBy.key` в API записей Толка.
/// display_name — полное ФИО (Фамилия Имя Отчество) из presence user-info; post/department
/// — должность/отдел для привязки к реальным людям (почты в presence нет — только через API).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Participant {
    pub key: String,
    pub display_name: String,
    /// MUC-resource endpoint id из presence (ce639804 и т.п.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub department: Option<String>,
    /// Email из /api/Users|contacts (резолвится по key расширением; в presence его нет).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

/// Аудиодорожка в составе bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Track {
    pub track_id: String,
    /// Привязка к участнику; None до прихода AudioSourcesMap или для mixed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participant_key: Option<String>,
    pub kind: TrackKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssrc: Option<u64>,
    /// Когда пришёл первый звук дорожки (часы сервера, unix ms). Дорожки стартуют в разное время
    /// (микрофон включили позже, переподключение) — воркер сдвигает фразы на разницу.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_unix_ms: Option<u64>,
}

/// Событие таймлайна (join/leave/смена активного спикера).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    pub t_ms: u64,
    pub kind: EventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participant_key: Option<String>,
    /// Если задан — `t_ms` это смещение внутри аудио этой дорожки (а не часы клиента): так воркер
    /// режет общий микс по говорящим (Dion: VAD SFU → позиция в mixed-дорожке).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track_id: Option<String>,
}

/// Нормализованный артефакт захвата одной встречи — единственный шов между ярусами.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureBundle {
    pub schema_version: String,
    /// Уникальный id встречи (room). Хранится как external_id встречи.
    pub meeting_id: String,
    pub source: Source,
    /// Платформа ВКС: "ktalk" (по умолчанию, если None) | "dion".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// RFC3339.
    pub started_at: String,
    #[serde(default)]
    pub participants: Vec<Participant>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub events: Vec<Event>,
}

/// Ошибка валидации контракта (не паника — управляемый отказ).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BundleError {
    UnsupportedSchema(String),
    EmptyMeetingId,
}

impl std::fmt::Display for BundleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BundleError::UnsupportedSchema(v) => {
                write!(f, "unsupported schema_version: {v} (ожидается {SCHEMA_VERSION})")
            }
            BundleError::EmptyMeetingId => write!(f, "meeting_id пустой"),
        }
    }
}

impl std::error::Error for BundleError {}

impl CaptureBundle {
    /// Пустой bundle текущей версии схемы — отправная точка для живого источника.
    pub fn new(meeting_id: impl Into<String>, source: Source, started_at: impl Into<String>) -> Self {
        Self {
            schema_version: SCHEMA_VERSION.to_string(),
            meeting_id: meeting_id.into(),
            source,
            platform: None,
            title: None,
            started_at: started_at.into(),
            participants: Vec::new(),
            tracks: Vec::new(),
            events: Vec::new(),
        }
    }

    // START_METHOD_validate
    /// Проверяет версию схемы и обязательные поля. Неизвестная версия → управляемый отказ.
    pub fn validate(&self) -> Result<(), BundleError> {
        if self.schema_version != SCHEMA_VERSION {
            return Err(BundleError::UnsupportedSchema(self.schema_version.clone()));
        }
        if self.meeting_id.trim().is_empty() {
            return Err(BundleError::EmptyMeetingId);
        }
        Ok(())
    }
    // END_METHOD_validate

    /// Имя спикера по participant_key (для разметки транскрипта без диаризации).
    pub fn display_name(&self, key: &str) -> Option<&str> {
        self.participants
            .iter()
            .find(|p| p.key == key)
            .map(|p| p.display_name.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> CaptureBundle {
        let mut b = CaptureBundle::new("room-abc", Source::Ext, "2026-10-25T11:46:40Z");
        b.title = Some("Груминг Оркестратора 2.0".to_string());
        b.participants.push(Participant {
            key: "dd7123a8-44c6-4035-8e72-97456f4745c7".to_string(),
            display_name: "Иван Котельников".to_string(),
            endpoint_id: Some("52a653cc".to_string()),
            ..Default::default()
        });
        b.tracks.push(Track {
            track_id: "remote-audio-1".to_string(),
            participant_key: Some("dd7123a8-44c6-4035-8e72-97456f4745c7".to_string()),
            kind: TrackKind::PerSpeaker,
            ssrc: Some(475_129_556),
            start_unix_ms: None,
        });
        b.tracks.push(Track {
            track_id: "self-mic".to_string(),
            participant_key: None,
            kind: TrackKind::SelfTrack,
            ssrc: None,
            start_unix_ms: None,
        });
        b.events.push(Event {
            t_ms: 15_000,
            kind: EventKind::DominantSpeaker,
            participant_key: Some("dd7123a8-44c6-4035-8e72-97456f4745c7".to_string()),
            track_id: None,
        });
        b
    }

    #[test]
    fn bundle_roundtrip() {
        let b = sample();
        let json = serde_json::to_string(&b).expect("serialize");
        let back: CaptureBundle = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(b, back, "roundtrip должен быть без потерь");
        back.validate().expect("валидный bundle");
    }

    #[test]
    fn bundle_enum_wire_format() {
        // Проверяем стабильные строковые представления на проводе.
        let json = serde_json::to_value(sample()).unwrap();
        assert_eq!(json["source"], "ext");
        assert_eq!(json["tracks"][0]["kind"], "per_speaker");
        assert_eq!(json["tracks"][1]["kind"], "self");
        assert_eq!(json["events"][0]["kind"], "dominant_speaker");
    }

    #[test]
    fn bundle_optional_fields_omitted() {
        // Пустой bundle не должен сериализовать None/пустые как мусор, но default при чтении — ок.
        let b = CaptureBundle::new("m1", Source::Recording, "2026-10-25T00:00:00Z");
        let json = serde_json::to_string(&b).unwrap();
        assert!(!json.contains("\"title\""), "title=None опускается");
        let back: CaptureBundle = serde_json::from_str("{\"schema_version\":\"1.0\",\"meeting_id\":\"m1\",\"source\":\"recording\",\"started_at\":\"x\"}").unwrap();
        assert!(back.participants.is_empty() && back.tracks.is_empty());
    }

    #[test]
    fn bundle_rejects_unknown_schema() {
        let mut b = sample();
        b.schema_version = "9.9".to_string();
        assert!(matches!(b.validate(), Err(BundleError::UnsupportedSchema(_))));
    }

    #[test]
    fn display_name_by_key() {
        let b = sample();
        assert_eq!(b.display_name("dd7123a8-44c6-4035-8e72-97456f4745c7"), Some("Иван Котельников"));
        assert_eq!(b.display_name("nope"), None);
    }
}
