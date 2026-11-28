use mr_ipc::WorkerClient;
use wiremock::matchers::{body_partial_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn job(state: &str, error: Option<&str>) -> serde_json::Value {
  serde_json::json!({ "id": "j1", "kind": "transcribe", "meeting_dir": "C:/m", "state": state,
    "progress": 42, "message": "распознавание: mic", "error": error, "result": null })
}

#[tokio::test(flavor = "multi_thread")]
async fn transcribe_job_submit_and_status() {
  let server = MockServer::start().await;
  Mock::given(method("POST"))
    .and(path("/jobs/transcribe"))
    .and(body_partial_json(serde_json::json!({ "meeting_dir": "C:/m", "variant": "gigaam-v3-e2e-rnnt" })))
    .respond_with(ResponseTemplate::new(202).set_body_json(job("queued", None)))
    .mount(&server)
    .await;
  Mock::given(method("GET"))
    .and(path("/jobs/j1"))
    .respond_with(ResponseTemplate::new(200).set_body_json(job("running", None)))
    .mount(&server)
    .await;
  let base = server.uri();
  tokio::task::spawn_blocking(move || {
    let client = WorkerClient::with_base_url(base);
    let j = client.start_transcribe_job("C:/m", Some("gigaam-v3-e2e-rnnt")).unwrap();
    assert_eq!(j.id, "j1");
    assert!(!j.is_finished());
    let s = client.job_status("j1").unwrap().unwrap();
    assert_eq!((s.state.as_str(), s.progress), ("running", 42));
    // Неизвестная задача (воркер перезапущен) — Ok(None), а не ошибка.
    assert!(client.job_status("nope").unwrap().is_none());
  })
  .await
  .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn job_submit_rejected_is_error_with_detail() {
  let server = MockServer::start().await;
  Mock::given(method("POST"))
    .and(path("/jobs/summarize"))
    .respond_with(ResponseTemplate::new(400).set_body_string("meeting_dir not found"))
    .mount(&server)
    .await;
  let base = server.uri();
  tokio::task::spawn_blocking(move || {
    let client = WorkerClient::with_base_url(base);
    let err = client.start_summarize_job("C:/x", Some("default"), None).unwrap_err();
    assert!(err.to_string().contains("meeting_dir not found"), "{err}");
  })
  .await
  .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn unreachable_worker_fails_fast() {
  tokio::task::spawn_blocking(|| {
    let t = std::time::Instant::now();
    let client = WorkerClient::with_base_url("http://127.0.0.1:9".into());
    assert!(client.health().is_err());
    assert!(t.elapsed() < std::time::Duration::from_secs(11));
  })
  .await
  .unwrap();
}
