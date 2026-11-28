//! Live-проверка загрузчика записей (P9-920): токен берётся из брокера, НЕ печатается.
//! Запуск: cargo run -p mr-ktalk --example ktalk_list -- https://your-company.ktalk.ru
//! Требует: recorder на 127.0.0.1:17340 и опубликованный токен (зайти в Толк с расширением).
use mr_ktalk::RecordingsClient;

fn main() -> anyhow::Result<()> {
    let base = std::env::args().nth(1).unwrap_or_else(|| "https://your-company.ktalk.ru".to_string());
    let broker = std::env::var("KTALK_BROKER").unwrap_or_else(|_| "http://127.0.0.1:17340".to_string());

    // Токен из брокера (не печатаем его).
    let resp = reqwest::blocking::get(format!("{broker}/ktalk/auth/token"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        eprintln!("В брокере нет токена. Зайди в Толк с загруженным расширением (оно опубликует токен), затем повтори.");
        std::process::exit(2);
    }
    let v: serde_json::Value = resp.error_for_status()?.json()?;
    let token = v.get("session_token").and_then(|t| t.as_str()).unwrap_or_default().to_string();
    if v.get("stale").and_then(|s| s.as_bool()).unwrap_or(false) {
        eprintln!("ВНИМАНИЕ: токен помечен stale (возможно протух) — пробую всё равно.");
    }
    if token.is_empty() {
        eprintln!("Пустой токен в брокере.");
        std::process::exit(2);
    }

    let client = RecordingsClient::new(base, token);
    let recs = client.list()?;
    println!("Записей доступно: {}", recs.len());
    for r in &recs {
        println!(
            "  {:24} audio={:5} dur={:>6} {}",
            r.id,
            r.has_audio,
            r.duration.unwrap_or(0),
            r.title.clone().unwrap_or_default()
        );
    }
    Ok(())
}
