use mr_cli::{Cli, Commands, ConfigAction, DetectAction, MeetingsAction};
use tempfile::TempDir;

#[test]
fn cli_health_reports_app_not_running() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = mr_config::AppConfig::default();
  cfg.api.port = 9; // discard: гарантированно никто не слушает
  mr_config::save_config(tmp.path(), &cfg).unwrap();
  let err = mr_cli::run(Cli { command: Commands::Health }, tmp.path()).unwrap_err();
  assert!(err.to_string().contains("не запущено"), "{err}");
}

#[test]
fn cli_meetings_list_empty() {
  let tmp = TempDir::new().unwrap();
  mr_cli::run(
    Cli {
      command: Commands::Meetings {
        action: MeetingsAction::List,
      },
    },
    tmp.path(),
  )
  .unwrap();
}

#[test]
fn cli_config_set_detection() {
  let tmp = TempDir::new().unwrap();
  mr_cli::run(
    Cli {
      command: Commands::Config {
        action: ConfigAction::Set {
          key: "detection.auto_start".into(),
          value: "true".into(),
        },
      },
    },
    tmp.path(),
  )
  .unwrap();
  let cfg = mr_config::load_config(tmp.path()).unwrap();
  assert!(cfg.detection.auto_start);
}

#[test]
fn cli_detect_test() {
  let tmp = TempDir::new().unwrap();
  mr_cli::run(
    Cli {
      command: Commands::Detect {
        action: mr_cli::DetectAction::Test,
      },
    },
    tmp.path(),
  )
  .unwrap();
}
