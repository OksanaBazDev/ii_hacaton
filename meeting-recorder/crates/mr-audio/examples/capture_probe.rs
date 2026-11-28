//! Диагностика захвата: устройства, preflight, 5 с записи mic+loopback с уровнями.
//! cargo run -p mr-audio --example capture_probe
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mr_audio::{list_devices, preflight, AudioDevice, IngestFn, LiveCapture};

fn main() {
  tracing_subscriber::fmt().with_env_filter("info").init();
  let cfg = mr_config::AppConfig::default().audio;
  println!("Устройства:");
  for AudioDevice { name, kind, is_default, .. } in list_devices() {
    println!("  {:?}{} {name}", kind, if is_default { " *" } else { "" });
  }
  let p = preflight(&cfg);
  println!("preflight mic: {:?}\npreflight loopback: {:?}", p.mic, p.loopback);
  if !p.can_record() {
    std::process::exit(1);
  }
  let stats = Arc::new(Mutex::new((0usize, 0f64, 0f64)));
  let s = Arc::clone(&stats);
  let ingest: IngestFn = Arc::new(move |mic: &[i16], sys: &[i16]| {
    let mut g = s.lock().unwrap();
    g.0 += 1;
    g.1 = g.1.max(mic.iter().map(|v| v.unsigned_abs() as f64).fold(0.0, f64::max) / 32768.0);
    g.2 = g.2.max(sys.iter().map(|v| v.unsigned_abs() as f64).fold(0.0, f64::max) / 32768.0);
  });
  let cap = LiveCapture::start(&cfg, ingest).expect("start");
  println!("info: {:?}", cap.info());
  std::thread::sleep(Duration::from_secs(5));
  cap.stop();
  let (frames, mic_peak, sys_peak) = *stats.lock().unwrap();
  println!("кадров: {frames} (~{:.1} с), пик mic {mic_peak:.3}, пик system {sys_peak:.3}", frames as f64 / 10.0);
}
