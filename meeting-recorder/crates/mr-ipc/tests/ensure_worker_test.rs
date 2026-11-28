use mr_config::AppConfig;
use mr_ipc::ensure_worker;
use tempfile::TempDir;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[tokio::test(flavor = "multi_thread")]
async fn ensure_worker_no_spawn_when_healthy() {
  std::env::set_var("MR_SKIP_WORKER_SPAWN", "1");
  let server = MockServer::start().await;
  Mock::given(method("GET"))
    .and(path("/health"))
    .respond_with(
      ResponseTemplate::new(200).set_body_json(serde_json::json!({ "status": "ok" })),
    )
    .mount(&server)
    .await;

  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.api.open_worker_port = server.address().port();
  let home = tmp.path().to_path_buf();
  let api = cfg.api.clone();
  tokio::task::spawn_blocking(move || ensure_worker(&home, &api).unwrap())
    .await
    .unwrap();
  std::env::remove_var("MR_SKIP_WORKER_SPAWN");
}
