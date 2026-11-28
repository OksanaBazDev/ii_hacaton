use mr_app_lib::ApiClient;
use mr_config::AppConfig;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

#[tokio::test(flavor = "multi_thread")]
async fn latest_meeting_id_from_index() {
  let server = MockServer::start().await;
  Mock::given(method("GET"))
    .and(path("/meetings"))
    .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
      "meetings": [
        {
          "id": "00000000-0000-0000-0000-000000000001",
          "title": "A",
          "status": "ready"
        },
        {
          "id": "00000000-0000-0000-0000-000000000002",
          "title": "B",
          "status": "ready"
        }
      ]
    })))
    .mount(&server)
    .await;

  let mut cfg = AppConfig::default();
  cfg.api.port = server.address().port();
  let id = tokio::task::spawn_blocking(move || {
    let client = ApiClient::from_config(&cfg);
    client.latest_meeting_id().unwrap().unwrap()
  })
  .await
  .unwrap();
  assert_eq!(
    id.to_string(),
    "00000000-0000-0000-0000-000000000002"
  );
}
