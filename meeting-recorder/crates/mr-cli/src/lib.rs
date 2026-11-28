//! START_MODULE_CONTRACT
//!   PURPOSE: CLI meeting-recorder (tech_task §14).
//!   LINKS: M-CLI, V-M-CLI
//! END_MODULE_CONTRACT

use std::path::Path;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use std::sync::Arc;
use std::time::Duration;

use mr_config::{apply_config_patch, load_config, resolve_home, save_config, AppConfig};
use mr_core::{PostJob, PostProcessQueue, QueueOptions, RealWorker};
use mr_storage::{MeetingStatus, MeetingStorage};
use uuid::Uuid;

#[derive(Parser, Debug)]
#[command(name = "meeting-recorder")]
pub struct Cli {
  #[command(subcommand)]
  pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
  Health,
  Record {
    #[command(subcommand)]
    action: RecordAction,
  },
  Meetings {
    #[command(subcommand)]
    action: MeetingsAction,
  },
  Transcribe {
    path: std::path::PathBuf,
    #[arg(long)]
    title: Option<String>,
  },
  Summarize {
    id: Uuid,
    #[arg(long)]
    template: Option<String>,
  },
  Retranscribe {
    id: Uuid,
  },
  Config {
    #[command(subcommand)]
    action: ConfigAction,
  },
  Detect {
    #[command(subcommand)]
    action: DetectAction,
  },
}

#[derive(Subcommand, Debug)]
pub enum RecordAction {
  Start {
    #[arg(long)]
    title: Option<String>,
  },
  Pause,
  Resume,
  Stop,
}

#[derive(Subcommand, Debug)]
pub enum MeetingsAction {
  List,
  Show { id: Uuid },
}

#[derive(Subcommand, Debug)]
pub enum ConfigAction {
  Show,
  Set { key: String, value: String },
}

#[derive(Subcommand, Debug)]
pub enum DetectAction {
  Test,
}

pub fn run_cli<I, T>(args: I, home: Option<&Path>) -> Result<(), String>
where
  I: IntoIterator<Item = T>,
  T: Into<std::ffi::OsString> + Clone,
{
  let cli = Cli::try_parse_from(
    std::iter::once(std::ffi::OsString::from("meeting-recorder")).chain(
      args.into_iter().map(|a| a.into()),
    ),
  )
  .map_err(|e| e.to_string())?;
  let home = resolve_home(home);
  run(cli, &home).map_err(|e| e.to_string())
}

/// REST API запущенного приложения (tray или service).
struct Api {
  base: String,
  http: reqwest::blocking::Client,
}

impl Api {
  fn new(cfg: &AppConfig) -> Self {
    Self {
      base: format!("http://{}:{}", cfg.api.host, cfg.api.port),
      http: reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("http client"),
    }
  }

  fn online(&self) -> bool {
    self
      .http
      .get(format!("{}/health", self.base))
      .timeout(Duration::from_secs(2))
      .send()
      .is_ok_and(|r| r.status().is_success())
  }

  fn call(&self, method: &str, path: &str, body: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
    let url = format!("{}{path}", self.base);
    let req = match method {
      "GET" => self.http.get(&url),
      _ => self.http.post(&url).json(&body.unwrap_or_else(|| serde_json::json!({}))),
    };
    let resp = req
      .send()
      .map_err(|_| "приложение Meeting Recorder не запущено (нет ответа на 127.0.0.1)".to_string())?;
    let status = resp.status();
    let json: serde_json::Value = resp.json().unwrap_or(serde_json::Value::Null);
    if status.is_success() {
      Ok(json)
    } else {
      Err(json["message"].as_str().or(json["error"].as_str()).unwrap_or(status.as_str()).to_string())
    }
  }
}

/// Без запущенного приложения: та же очередь обработки в этом процессе, ждём завершения.
fn run_local(home: &Path, cfg: &AppConfig, job: PostJob) -> Result<MeetingStatus, Box<dyn std::error::Error>> {
  let id = job.meeting_id();
  let c = cfg.clone();
  let queue = PostProcessQueue::start(
    home.to_path_buf(),
    Arc::new(move || c.clone()),
    Arc::new(RealWorker::new(home, cfg)),
    QueueOptions::default(),
  );
  queue.enqueue(job);
  while !queue.is_idle() {
    if let Some(p) = queue.snapshot() {
      eprint!("\r{:?} {}%   ", p.stage, p.progress);
    }
    std::thread::sleep(Duration::from_millis(500));
  }
  eprintln!();
  queue.shutdown();
  let (_, rec) = MeetingStorage::new(cfg, home).get_meeting(id)?;
  if rec.status == MeetingStatus::Error {
    return Err(rec.errors.join("; ").into());
  }
  Ok(rec.status)
}

pub fn run(cli: Cli, home: &Path) -> Result<(), Box<dyn std::error::Error>> {
  mr_config::init_logging_for_home(home).ok();
  let cfg = load_config(home)?;
  let api = Api::new(&cfg);
  match cli.command {
    Commands::Health => {
      let h = api.call("GET", "/health", None)?;
      println!("{}", serde_json::to_string_pretty(&h)?);
    }
    // START_BLOCK_RECORD_VIA_API
    Commands::Record { action } => {
      let (path, body) = match &action {
        RecordAction::Start { title } => ("/record/start", Some(serde_json::json!({ "title": title }))),
        RecordAction::Pause => ("/record/pause", None),
        RecordAction::Resume => ("/record/resume", None),
        RecordAction::Stop => ("/record/stop", None),
      };
      let out = api.call("POST", path, body)?;
      match action {
        RecordAction::Start { .. } => {
          println!("started {}", out["id"].as_str().unwrap_or("?"));
          if let Some(w) = out["loopback_warning"].as_str() {
            eprintln!("внимание: {w}");
          }
        }
        RecordAction::Pause => println!("paused"),
        RecordAction::Resume => println!("resumed"),
        RecordAction::Stop => println!("stopped {} — обработка в фоне", out["id"].as_str().unwrap_or("?")),
      }
    }
    // END_BLOCK_RECORD_VIA_API
    Commands::Meetings { action } => {
      let storage = MeetingStorage::new(&cfg, home);
      match action {
        MeetingsAction::List => {
          for m in storage.list_index()?.meetings {
            println!("{} {:?} {}", m.id, m.status, m.title);
          }
        }
        MeetingsAction::Show { id } => {
          let (folder, meeting) = storage.get_meeting(id)?;
          println!("{}\n{}", folder.display(), serde_json::to_string_pretty(&meeting)?);
        }
      }
    }
    Commands::Transcribe { path, title } => {
      if !path.is_file() {
        return Err(format!("file not found: {}", path.display()).into());
      }
      let abs = std::fs::canonicalize(&path)?;
      if api.online() {
        let out = api.call(
          "POST",
          "/meetings/import",
          Some(serde_json::json!({ "path": abs.to_string_lossy(), "title": title })),
        )?;
        println!("queued {} — обработка в приложении", out["id"].as_str().unwrap_or("?"));
      } else {
        let id = mr_api::import_audio_file(&MeetingStorage::new(&cfg, home), &cfg, &abs, title.as_deref())?;
        run_local(home, &cfg, PostJob::Process { meeting_id: id, finalize: false, transcribe: true })?;
        let (folder, _) = MeetingStorage::new(&cfg, home).get_meeting(id)?;
        println!("transcribed {id}\n{}", folder.join("meeting.md").display());
      }
    }
    Commands::Summarize { id, template } => {
      if api.online() {
        api.call("POST", &format!("/meetings/{id}/summarize"), Some(serde_json::json!({ "template": template })))?;
        println!("queued summary {id}");
      } else {
        run_local(home, &cfg, PostJob::Summarize { meeting_id: id, template })?;
        println!("summarized {id}");
      }
    }
    Commands::Retranscribe { id } => {
      if api.online() {
        api.call("POST", &format!("/meetings/{id}/retranscribe"), None)?;
        println!("queued retranscribe {id}");
      } else {
        run_local(home, &cfg, PostJob::Process { meeting_id: id, finalize: false, transcribe: true })?;
        println!("retranscribed {id}");
      }
    }
    Commands::Config { action } => match action {
      ConfigAction::Show => println!("{}", serde_yaml::to_string(&mr_config::mask_config_for_api(&cfg))?),
      ConfigAction::Set { key, value } => {
        let patch = patch_from_key_value(&key, &value)?;
        save_config(home, &apply_config_patch(&cfg, &patch)?)?;
        println!("config updated: {key}");
      }
    },
    Commands::Detect { action: DetectAction::Test } => {
      println!("detector enabled={}", cfg.detection.enabled);
      let sessions = mr_audio::active_capture_sessions();
      if sessions.is_empty() {
        println!("активных сессий захвата микрофона нет");
      }
      for s in sessions {
        println!("mic in use: {} (pid {})", s.process_name, s.pid);
      }
    }
  }
  Ok(())
}

fn patch_from_key_value(key: &str, value: &str) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
  let leaf: serde_json::Value = if value == "true" {
    true.into()
  } else if value == "false" {
    false.into()
  } else if let Ok(n) = value.parse::<i64>() {
    n.into()
  } else {
    value.into()
  };
  let parts: Vec<&str> = key.split('.').collect();
  let mut v = leaf;
  for part in parts.into_iter().rev() {
    v = serde_json::json!({ part: v });
  }
  Ok(v)
}

pub fn main_result() -> ExitCode {
  match run_cli(std::env::args().skip(1), None) {
    Ok(()) => ExitCode::SUCCESS,
    Err(e) => {
      eprintln!("error: {e}");
      ExitCode::from(1)
    }
  }
}
