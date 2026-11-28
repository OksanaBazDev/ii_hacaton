use mr_config::AppConfig;
use mr_ipc::WorkerClient;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[tokio::test(flavor = "multi_thread")]
async fn health_ok() {
  let server = MockServer::start().await;
  Mock::given(method("GET"))
    .and(path("/health"))
    .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
      "status": "ok",
      "version": "0.1.0",
      "model_loaded": false
    })))
    .mount(&server)
    .await;

  let mut cfg = AppConfig::default();
  cfg.api.open_worker_port = server.address().port();
  let api = cfg.api.clone();
  tokio::task::spawn_blocking(move || {
    let client = WorkerClient::new(&api);
    let health = client.health().unwrap();
    assert_eq!(health.status, "ok");
  })
  .await
  .unwrap();
}
