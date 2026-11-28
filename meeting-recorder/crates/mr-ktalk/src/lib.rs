//! START_MODULE_CONTRACT
//!   PURPOSE: Интеграция с Контур.Толк (Jitsi) как источником аудио + спикеров.
//!   SCOPE: CaptureBundle (контракт) сейчас; ingest WS/REST, брокер учётки, загрузчик записей — далее.
//!   DEPENDS: serde (сейчас); M-CORE, M-STORAGE, M-RECORDER, axum, reqwest — на следующих шагах.
//!   LINKS: M-KT-CONTRACT, M-KT-INGEST, M-KT-AUTH, M-KT-REC, V-M-KT-CONTRACT
//!   PLAN: docs/ktalk-integration-plan.xml, docs/ktalk-design-detail.xml
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   bundle - CaptureBundle: нормализованный шов capture↔transcription (P9-900)
//!   ingest - приём живого потока (WS: JSON-контроль + бинарный PCM), сессия, sink (P9-901)
//!   auth   - брокер учётки: публикация/выдача sessionToken, stale, at-rest Cipher (P9-904)
//!   recordings - Модель 3: клиент записей Толка → CaptureBundle(recording), ffmpeg, дедуп (P9-920..922)
//! END_MODULE_MAP
//!
//! START_CHANGE_SUMMARY
//!   LAST_CHANGE: v0.1.0 - Phase-KT-0 (контракт/ingest/host/auth) + KT-2 recordings client
//! END_CHANGE_SUMMARY

pub mod auth;
pub mod bundle;
pub mod ingest;
pub mod recordings;

pub use auth::{default_cipher, Cipher, IdentityCipher, TokenBroker, TokenRecord, TokenView};
pub use bundle::{CaptureBundle, Event, EventKind, Participant, Source, Track, TrackKind, SCHEMA_VERSION};
pub use ingest::{AudioFrame, ControlMsg, HelloMeta, IngestHost, IngestSession, IngestTarget, TrackSink};
pub use recordings::{parse_recordings, recording_to_bundle, ProcessedIndex, Recording, RecordingsClient};
