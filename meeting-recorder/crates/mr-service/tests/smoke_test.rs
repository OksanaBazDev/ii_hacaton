//! Smoke: headless service module wiring (P4-417).

#[test]
fn service_crate_links_api() {
  // Компиляция теста с dev-dep гарантирует связность mr-api + mr-config.
  let _ = std::any::type_name::<mr_api::AppState>();
}
