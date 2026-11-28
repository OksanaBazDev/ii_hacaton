//! START_MODULE_CONTRACT
//!   PURPOSE: Схема config.yaml и значения по умолчанию.
//!   SCOPE: AppConfig и секции storage/audio/detection/stt/llm/summary/consent/api.
//!   DEPENDS: нет
//!   LINKS: M-CONFIG, RW-106
//! END_MODULE_CONTRACT

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    pub version: u32,
    pub storage: StorageConfig,
    pub audio: AudioConfig,
    pub detection: DetectionConfig,
    pub stt: SttConfig,
    pub llm: LlmConfig,
    pub summary: SummaryConfig,
    pub consent: ConsentConfig,
    pub api: ApiConfig,
    pub obsidian: ObsidianConfig,
    pub service: ServiceConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageConfig {
    pub meetings_dir: String,
    pub models_dir: String,
    pub templates_dir: String,
    pub logs_dir: String,
    /// false (по умолчанию): WAV удаляются после готовой расшифровки (audio_janitor); true — хранить.
    #[serde(default)]
    pub keep_audio: bool,
}

pub const CAPTURE_BACKEND_WASAPI: &str = "wasapi";

fn default_capture_backend() -> String {
    CAPTURE_BACKEND_WASAPI.into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioConfig {
    pub sample_rate: u32,
    pub sample_format: String,
    pub channels: u8,
    pub chunk_duration_sec: u32,
    /// Секунды перекрытия между соседними STT-окнами (0 = disjoint, Phase-RT-1). Phase-RT-2: hop = duration - overlap.
    #[serde(default)]
    pub chunk_overlap_sec: u32,
    pub vad: VadConfig,
    pub devices: DeviceConfig,
    /// `portaudio-kit` (Windows по умолчанию), `wasapi-canonical`/`wasapi-legacy`, `cpal-first`, `cpal-only`.
    /// Переопределяется переменной окружения `MR_CAPTURE_BACKEND`.
    #[serde(default = "default_capture_backend")]
    pub capture_backend: String,
    /// Имена процессов для application loopback (например `msedge.exe`). Пусто — встроенный список браузеров/Телемост.
    #[serde(default)]
    pub system_application_processes: Option<Vec<String>>,
    /// true: stop только останавливает захват; concat/mix — в фоне (UI не блокируется).
    #[serde(default = "default_true")]
    pub defer_finalize_on_stop: bool,
    /// false: не писать audio/mixed.wav на стопе (STT использует chunks).
    #[serde(default = "default_true")]
    pub write_mixed_wav: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VadConfig {
    pub enabled: bool,
    pub min_speech_ms: u32,
    pub max_silence_ms: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceConfig {
    pub microphone_id: Option<String>,
    pub loopback_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectionConfig {
    pub enabled: bool,
    pub mic_active_threshold_sec: u32,
    pub system_audio_check: bool,
    pub system_audio_threshold_sec: u32,
    pub auto_start: bool,
    pub auto_start_delay_sec: u32,
    pub overlay_snooze_until_process_end: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SttConfig {
    /// false — только запись WAV, без worker/STT/саммари после остановки.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// true — transcribe каждого chunk в фоне во время записи (Phase-RT-1).
    #[serde(default = "default_true")]
    pub live_transcribe_enabled: bool,
    /// Глубина очереди live STT; при переполнении — warn и drop enqueue.
    #[serde(default = "default_stt_max_queue")]
    pub max_queue_depth: u32,
    pub engine: String,
    pub model_variant: String,
    pub language_primary: String,
    pub language_secondary: String,
    pub download_on_first_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmTlsConfig {
    pub ca_cert_path: Option<String>,
    /// Использовать системное хранилище сертификатов ОС (по умолчанию да).
    #[serde(default = "default_true")]
    pub use_system_certs: bool,
    pub insecure_skip_verify: bool,
}

fn default_true() -> bool {
    true
}

fn default_stt_max_queue() -> u32 {
    64
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmConfig {
    pub enabled: bool,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    pub model: String,
    pub proxy_url: Option<String>,
    pub tls: LlmTlsConfig,
    pub streaming: bool,
    pub max_tokens: u32,
    pub temperature: f32,
    pub timeout_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SummaryConfig {
    pub auto_after_transcribe: bool,
    pub language: String,
    pub default_template: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsentConfig {
    pub enabled: bool,
    pub copy_to_clipboard_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiConfig {
    pub host: String,
    pub port: u16,
    pub open_worker_port: u16,
    /// Воркер поднят снаружи (Docker): не спавнить свой и не трогать процесс на порту.
    #[serde(default)]
    pub external_worker: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObsidianConfig {
    pub vault_subfolder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceConfig {
    pub run_without_tray: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            version: 1,
            storage: StorageConfig {
                meetings_dir: "./data/meetings".into(),
                models_dir: "./data/models".into(),
                templates_dir: "./data/templates".into(),
                logs_dir: "./data/logs".into(),
                keep_audio: false,
            },
            audio: AudioConfig {
                sample_rate: 16000,
                sample_format: "pcm_s16le".into(),
                channels: 1,
                chunk_duration_sec: 30,
                chunk_overlap_sec: 0,
                vad: VadConfig {
                    enabled: true,
                    min_speech_ms: 300,
                    max_silence_ms: 800,
                },
                devices: DeviceConfig {
                    microphone_id: None,
                    loopback_id: None,
                },
                capture_backend: default_capture_backend(),
                system_application_processes: None,
                defer_finalize_on_stop: true,
                write_mixed_wav: true,
            },
            detection: DetectionConfig {
                enabled: true,
                mic_active_threshold_sec: 5,
                system_audio_check: true,
                system_audio_threshold_sec: 5,
                auto_start: false,
                auto_start_delay_sec: 5,
                overlay_snooze_until_process_end: true,
            },
            stt: SttConfig {
                enabled: true,
                live_transcribe_enabled: false,
                max_queue_depth: 64,
                engine: "gigaam".into(),
                model_variant: "gigaam-v3-e2e-rnnt".into(),
                language_primary: "ru".into(),
                language_secondary: "en".into(),
                download_on_first_run: true,
            },
            llm: LlmConfig {
                enabled: false,
                base_url: "https://api.openai.com/v1".into(),
                api_key: String::new(),
                model: "gpt-4o-mini".into(),
                proxy_url: None,
                tls: LlmTlsConfig {
                    ca_cert_path: None,
                    use_system_certs: true,
                    insecure_skip_verify: false,
                },
                streaming: true,
                max_tokens: 4096,
                temperature: 0.3,
                timeout_sec: 120,
            },
            summary: SummaryConfig {
                auto_after_transcribe: true,
                language: "ru".into(),
                default_template: "default".into(),
            },
            consent: ConsentConfig {
                enabled: false,
                copy_to_clipboard_text:
                    "Я записываю и транскрибирую эту встречу для личных заметок.".into(),
            },
            api: ApiConfig {
                host: "127.0.0.1".into(),
                port: 17340,
                open_worker_port: 17341,
                external_worker: false,
            },
            obsidian: ObsidianConfig {
                vault_subfolder: String::new(),
            },
            service: ServiceConfig {
                run_without_tray: false,
            },
        }
    }
}
