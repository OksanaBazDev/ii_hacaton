//! START_MODULE_CONTRACT
//!   PURPOSE: HTTP-клиент tray/overlay к локальному API :17340.
//!   SCOPE: health, record/*, meetings, summarize; таймаут 5 с.
//!   DEPENDS: M-CONFIG
//!   LINKS: M-UI, M-API
//! END_MODULE_CONTRACT

use mr_config::AppConfig;
use serde_json::Value;
use uuid::Uuid;

pub struct ApiClient {
  base: String,
  http: reqwest::blocking::Client,
}

impl ApiClient {
  pub fn from_config(cfg: &AppConfig) -> Self {
    let base = format!("http://{}:{}", cfg.api.host, cfg.api.port);
    Self {
      base,
      // API отвечает мгновенно (тяжёлое — в очереди); долгий таймаут только морозил tray.
      http: reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .expect("http client"),
    }
  }

  pub fn health(&self) -> Result<Value, String> {
    self.get("/health")
  }

  pub fn get_config(&self) -> Result<Value, String> {
    self.get("/config")
  }

  pub fn list_meetings(&self) -> Result<Value, String> {
    self.get("/meetings")
  }

  pub fn latest_meeting_id(&self) -> Result<Option<Uuid>, String> {
    let v = self.list_meetings()?;
    let Some(meetings) = v.get("meetings").and_then(|m| m.as_array()) else {
      return Ok(None);
    };
    let entry = meetings.last().or(meetings.first());
    let Some(id_str) = entry.and_then(|e| e.get("id")).and_then(|id| id.as_str()) else {
      return Ok(None);
    };
    Uuid::parse_str(id_str).map(Some).map_err(|e| e.to_string())
  }

  pub fn put_config(&self, patch: &Value) -> Result<(), String> {
    let url = format!("{}/config", self.base);
    let resp = self
      .http
      .put(&url)
      .json(patch)
      .send()
      .map_err(|e| e.to_string())?;
    if resp.status().is_success() {
      Ok(())
    } else {
      Err(format!("PUT /config {}", resp.status()))
    }
  }

  pub fn record_start(&self, title: Option<&str>) -> Result<Uuid, String> {
    let url = format!("{}/record/start", self.base);
    let body = serde_json::json!({ "title": title });
    let resp = self
      .http
      .post(&url)
      .json(&body)
      .send()
      .map_err(|e| e.to_string())?;
    if resp.status() == reqwest::StatusCode::CREATED {
      parse_id_response(resp)
    } else {
      Err(format!("POST /record/start {}", resp.status()))
    }
  }

  pub fn record_pause(&self) -> Result<(), String> {
    self.post_ok("/record/pause")
  }

  pub fn record_resume(&self) -> Result<(), String> {
    self.post_ok("/record/resume")
  }

  pub fn record_stop(&self) -> Result<Uuid, String> {
    let url = format!("{}/record/stop", self.base);
    let resp = self
      .http
      .post(&url)
      .send()
      .map_err(|e| e.to_string())?;
    if resp.status() == reqwest::StatusCode::ACCEPTED {
      parse_id_response(resp)
    } else {
      Err(format!("POST /record/stop {}", resp.status()))
    }
  }

  pub fn retranscribe_meeting(&self, id: Uuid) -> Result<(), String> {
    let path = format!("/meetings/{}/retranscribe", id);
    self.post_accept(&path)
  }

  pub fn summarize_meeting(&self, id: Uuid) -> Result<(), String> {
    let path = format!("/meetings/{}/summarize", id);
    self.post_accept(&path)
  }

  fn get(&self, path: &str) -> Result<Value, String> {
    let url = format!("{}{}", self.base, path);
    let resp = self.http.get(&url).send().map_err(|e| e.to_string())?;
    if resp.status().is_success() {
      resp.json().map_err(|e| e.to_string())
    } else {
      Err(format!("GET {} {}", path, resp.status()))
    }
  }

  fn post_ok(&self, path: &str) -> Result<(), String> {
    let url = format!("{}{}", self.base, path);
    let resp = self.http.post(&url).send().map_err(|e| e.to_string())?;
    if resp.status().is_success() {
      Ok(())
    } else {
      Err(format!("POST {} {}", path, resp.status()))
    }
  }

  fn post_accept(&self, path: &str) -> Result<(), String> {
    let url = format!("{}{}", self.base, path);
    let resp = self.http.post(&url).send().map_err(|e| e.to_string())?;
    if resp.status().is_success() || resp.status() == reqwest::StatusCode::ACCEPTED {
      Ok(())
    } else {
      Err(format!("POST {} {}", path, resp.status()))
    }
  }
}

fn parse_id_response(resp: reqwest::blocking::Response) -> Result<Uuid, String> {
  let v: Value = resp.json().map_err(|e| e.to_string())?;
  let id = v
    .get("id")
    .and_then(|x| x.as_str())
    .ok_or_else(|| "missing id".to_string())?;
  Uuid::parse_str(id).map_err(|e| e.to_string())
}
