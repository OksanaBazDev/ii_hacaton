//! START_MODULE_CONTRACT
//!   PURPOSE: Запись и склейка PCM WAV.
//!   SCOPE: write_pcm_wav, concat (с учётом старого overlap), mix_dual_wav, wav_duration_sec.
//!   DEPENDS: нет
//!   LINKS: M-RECORDER
//! END_MODULE_CONTRACT

use std::io::Write;
use std::path::Path;

/// Длительность mono/stereo PCM WAV по заголовку.
pub fn wav_duration_sec(path: &Path) -> std::io::Result<f64> {
  let data = std::fs::read(path)?;
  if data.len() < 44 {
    return Ok(0.0);
  }
  let channels = u16::from_le_bytes([data[22], data[23]]) as f64;
  let sample_rate =
    u32::from_le_bytes([data[24], data[25], data[26], data[27]]) as f64;
  let bits = u16::from_le_bytes([data[34], data[35]]);
  let data_size = u32::from_le_bytes([data[40], data[41], data[42], data[43]]) as f64;
  let bytes_per_frame = (bits as f64 / 8.0) * channels.max(1.0);
  if sample_rate <= 0.0 || bytes_per_frame <= 0.0 {
    return Ok(0.0);
  }
  Ok(data_size / bytes_per_frame / sample_rate)
}

pub fn write_pcm_wav(path: &Path, samples: &[i16], sample_rate: u32, channels: u16) -> std::io::Result<()> {
  let byte_rate = sample_rate * channels as u32 * 2;
  let block_align = channels * 2;
  let data_size = (samples.len() * 2) as u32;
  let mut file = std::fs::File::create(path)?;
  file.write_all(b"RIFF")?;
  file.write_all(&(36 + data_size).to_le_bytes())?;
  file.write_all(b"WAVEfmt ")?;
  file.write_all(&16u32.to_le_bytes())?;
  file.write_all(&1u16.to_le_bytes())?;
  file.write_all(&channels.to_le_bytes())?;
  file.write_all(&sample_rate.to_le_bytes())?;
  file.write_all(&byte_rate.to_le_bytes())?;
  file.write_all(&block_align.to_le_bytes())?;
  file.write_all(&16u16.to_le_bytes())?;
  file.write_all(b"data")?;
  file.write_all(&data_size.to_le_bytes())?;
  for s in samples {
    file.write_all(&s.to_le_bytes())?;
  }
  Ok(())
}

pub fn concat_wav_chunks(chunk_paths: &[std::path::PathBuf], out: &Path, sample_rate: u32) -> std::io::Result<()> {
  let mut all = Vec::new();
  for p in chunk_paths {
    all.extend(read_wav_pcm(p)?);
  }
  write_pcm_wav(out, &all, sample_rate, 1)
}

/// Склейка rolling chunks без удвоения overlap PCM (Phase-RT-2).
pub fn concat_hop_wav_chunks(
  chunk_paths: &[std::path::PathBuf],
  out: &Path,
  sample_rate: u32,
  overlap_sec: u32,
) -> std::io::Result<()> {
  let skip_samples = (sample_rate as u64 * overlap_sec as u64) as usize;
  let mut all = Vec::new();
  for (i, p) in chunk_paths.iter().enumerate() {
    let mut pcm = read_wav_pcm(p)?;
    if i > 0 && skip_samples > 0 && pcm.len() > skip_samples {
      pcm.drain(..skip_samples);
    }
    all.extend(pcm);
  }
  write_pcm_wav(out, &all, sample_rate, 1)
}

fn read_wav_pcm(path: &Path) -> std::io::Result<Vec<i16>> {
  let data = std::fs::read(path)?;
  if data.len() <= 44 {
    return Ok(Vec::new());
  }
  Ok(data[44..]
    .chunks_exact(2)
    .map(|c| i16::from_le_bytes([c[0], c[1]]))
    .collect())
}

/// Сводит mic + system в один mono WAV (среднее по амплитуде).
pub fn mix_dual_wav(mic: &Path, system: &Path, out: &Path, sample_rate: u32) -> std::io::Result<()> {
  let mut mic_s = read_wav_pcm(mic)?;
  let mut sys_s = read_wav_pcm(system)?;
  let len = mic_s.len().max(sys_s.len());
  mic_s.resize(len, 0);
  sys_s.resize(len, 0);
  let mixed: Vec<i16> = mic_s
    .iter()
    .zip(sys_s.iter())
    .map(|(a, b)| {
      let v = (*a as i32 + *b as i32) / 2;
      v.clamp(i16::MIN as i32, i16::MAX as i32) as i16
    })
    .collect();
  if let Some(parent) = out.parent() {
    std::fs::create_dir_all(parent)?;
  }
  write_pcm_wav(out, &mixed, sample_rate, 1)
}
