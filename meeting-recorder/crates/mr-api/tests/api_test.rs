use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use mr_api::{build_state, router};
use mr_config::{save_config, AppConfig};
use tempfile::TempDir;
use tower::ServiceExt;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

async fn body_json(response: axum::response::Response) -> serde_json::Value {
  let bytes = response.into_body().collect().await.unwrap().to_bytes();
  serde_json::from_slice(&bytes).unwrap_or(serde_json::json!({}))
}

#[tokio::test(flavor = "multi_thread")]
async fn health_config() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.llm.api_key = "secret".into();
  save_config(tmp.path(), &cfg).unwrap();
  let state = build_state(Some(tmp.path()));
  let app = router(state);

  let resp = app
    .clone()
    .oneshot(
      Request::builder()
        .uri("/health")
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(resp.status(), StatusCode::OK);
  let json = body_json(resp).await;
  assert_eq!(json["status"], "ok");

  let resp = app
    .oneshot(
      Request::builder()
        .uri("/config")
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  let json = body_json(resp).await;
  assert_eq!(json["llm"]["api_key"], "***");
}

#[tokio::test(flavor = "multi_thread")]
async fn put_config_persists() {
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.llm.api_key = "secret-key".into();
  save_config(tmp.path(), &cfg).unwrap();
  let state = build_state(Some(tmp.path()));
  let app = router(state);

  let resp = app
    .clone()
    .oneshot(
      Request::builder()
        .method("PUT")
        .uri("/config")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"detection":{"auto_start":true}}"#))
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(resp.status(), StatusCode::OK);
  let loaded = mr_config::load_config(tmp.path()).unwrap();
  assert!(loaded.detection.auto_start);
  assert_eq!(loaded.llm.api_key, "secret-key");
}

#[tokio::test(flavor = "multi_thread")]
async fn recovery_incomplete_list() {
  let tmp = TempDir::new().unwrap();
  let cfg = AppConfig::default();
  let storage = mr_storage::MeetingStorage::new(&cfg, tmp.path());
  let meeting = storage
    .create_meeting(Some("R"), "manual", &cfg)
    .unwrap();
  storage
    .update_status(meeting.id, mr_storage::MeetingStatus::Recording)
    .unwrap();
  let state = build_state(Some(tmp.path()));
  let app = router(state);
  let resp = app
    .oneshot(
      Request::builder()
        .uri("/recovery/incomplete")
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(resp.status(), StatusCode::OK);
  let json = body_json(resp).await;
  assert!(json["incomplete"].as_array().unwrap().len() >= 1);
}

async fn mount_worker(server: &MockServer) {
  let job = |state: &str| serde_json::json!({ "id": "j1", "kind": "transcribe", "meeting_dir": "x",
    "state": state, "progress": 100, "message": "", "error": null, "result": null });
  Mock::given(method("GET")).and(path("/health"))
    .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"status":"ok"})))
    .mount(server).await;
  Mock::given(method("POST")).and(path("/jobs/transcribe"))
    .respond_with(ResponseTemplate::new(202).set_body_json(job("queued")))
    .mount(server).await;
  Mock::given(method("GET")).and(path("/jobs/j1"))
    .respond_with(ResponseTemplate::new(200).set_body_json(job("done")))
    .mount(server).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn record_flow_and_meetings() {
  std::env::set_var("MR_SKIP_WORKER_SPAWN", "1");
  std::env::set_var("MR_AUDIO_MOCK", "1");
  let server = MockServer::start().await;
  mount_worker(&server).await;
  let tmp = TempDir::new().unwrap();
  let mut cfg = AppConfig::default();
  cfg.api.open_worker_port = server.address().port();
  save_config(tmp.path(), &cfg).unwrap();
  cfg.stt.enabled = true;
  save_config(tmp.path(), &cfg).unwrap();
  let state = build_state(Some(tmp.path()));
  let state_for_wait = state.clone();
  let app = router(state);

  let resp = app
    .clone()
    .oneshot(
      Request::builder()
        .method("POST")
        .uri("/record/start")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"title":"API test"}"#))
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(resp.status(), StatusCode::CREATED);

  let resp = app
    .clone()
    .oneshot(
      Request::builder()
        .method("POST")
        .uri("/record/stop")
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  assert_eq!(resp.status(), StatusCode::ACCEPTED);

  let resp = app
    .oneshot(
      Request::builder()
        .uri("/meetings")
        .body(Body::empty())
        .unwrap(),
    )
    .await
    .unwrap();
  let json = body_json(resp).await;
  let meetings = json["meetings"].as_array().unwrap().clone();
  assert_eq!(meetings.len(), 1);
  // Очередь доводит встречу до ready (воркер — заглушка), API при этом не блокируется.
  let id: uuid::Uuid = meetings[0]["id"].as_str().unwrap().parse().unwrap();
  let st = state_for_wait.clone();
  let ready = tokio::task::spawn_blocking(move || {
    st.queue.wait_idle(std::time::Duration::from_secs(10));
    let cfg = mr_config::load_config(&st.home).unwrap();
    mr_storage::MeetingStorage::new(&cfg, &st.home).get_meeting(id).unwrap().1.status
  }).await.unwrap();
  assert_eq!(ready, mr_storage::MeetingStatus::Ready);
  std::env::remove_var("MR_SKIP_WORKER_SPAWN");
  
}
