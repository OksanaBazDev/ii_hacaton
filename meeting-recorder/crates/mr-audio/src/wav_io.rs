//! START_MODULE_CONTRACT
//!   PURPOSE: Минимальное чтение/запись PCM WAV для self-test и mock-источника.
//!   SCOPE: read_wav_mono_f32 (s16/f32, любые каналы, ресемплинг к нужной частоте), write_wav_i16.
//!   DEPENDS: resample
//!   LINKS: M-AUDIO, RW-104
//! END_MODULE_CONTRACT

use std::io::{Error, ErrorKind, Write};
use std::path::Path;

use crate::resample::Resampler;

pub fn write_wav_i16(path: &Path, samples: &[i16], sample_rate: u32) -> std::io::Result<()> {
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent)?;
  }
  let data_len = (samples.len() * 2) as u32;
  let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
  f.write_all(b"RIFF")?;
  f.write_all(&(36 + data_len).to_le_bytes())?;
  f.write_all(b"WAVEfmt ")?;
  f.write_all(&16u32.to_le_bytes())?;
  f.write_all(&1u16.to_le_bytes())?;
  f.write_all(&1u16.to_le_bytes())?;
  f.write_all(&sample_rate.to_le_bytes())?;
  f.write_all(&(sample_rate * 2).to_le_bytes())?;
  f.write_all(&2u16.to_le_bytes())?;
  f.write_all(&16u16.to_le_bytes())?;
  f.write_all(b"data")?;
  f.write_all(&data_len.to_le_bytes())?;
  for s in samples {
    f.write_all(&s.to_le_bytes())?;
  }
  f.flush()
}

fn bad(msg: &str) -> Error {
  Error::new(ErrorKind::InvalidData, msg.to_string())
}

// START_FUNCTION_read_wav_mono_f32
pub fn read_wav_mono_f32(path: &Path, out_rate: u32) -> std::io::Result<Vec<f32>> {
  let bytes = std::fs::read(path)?;
  if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
    return Err(bad("not a RIFF/WAVE file"));
  }
  let mut pos = 12;
  let (mut format, mut channels, mut rate, mut bits) = (0u16, 0u16, 0u32, 0u16);
  let mut data: Option<&[u8]> = None;
  while pos + 8 <= bytes.len() {
    let id = &bytes[pos..pos + 4];
    let len = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
    let body_start = pos + 8;
    let body_end = (body_start + len).min(bytes.len());
    let body = &bytes[body_start..body_end];
    if id == b"fmt " && body.len() >= 16 {
      format = u16::from_le_bytes([body[0], body[1]]);
      channels = u16::from_le_bytes([body[2], body[3]]);
      rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
      bits = u16::from_le_bytes([body[14], body[15]]);
      if format == 0xFFFE && body.len() >= 26 {
        format = u16::from_le_bytes([body[24], body[25]]);
      }
    } else if id == b"data" {
      data = Some(body);
    }
    pos = body_start + len + (len & 1);
  }
  let data = data.ok_or_else(|| bad("no data chunk"))?;
  let ch = channels.max(1) as usize;
  let mono: Vec<f32> = match (format, bits) {
    (1, 16) => data
      .chunks_exact(2 * ch)
      .map(|fr| {
        fr.chunks_exact(2)
          .map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0)
          .sum::<f32>()
          / ch as f32
      })
      .collect(),
    (3, 32) => data
      .chunks_exact(4 * ch)
      .map(|fr| {
        fr.chunks_exact(4)
          .map(|s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]))
          .sum::<f32>()
          / ch as f32
      })
      .collect(),
    _ => return Err(bad("unsupported WAV format (need PCM16 or float32)")),
  };
  if rate == out_rate {
    return Ok(mono);
  }
  let mut r = Resampler::new(rate, out_rate);
  let mut out = Vec::with_capacity(mono.len() * out_rate as usize / rate.max(1) as usize + 16);
  r.process(&mono, &mut out);
  Ok(out)
}
// END_FUNCTION_read_wav_mono_f32

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn wav_roundtrip_i16() {
    let dir = std::env::temp_dir().join(format!("mr_wav_io_{}", std::process::id()));
    let p = dir.join("t.wav");
    let samples: Vec<i16> = (0..1600).map(|i| ((i % 200) as i16 - 100) * 100).collect();
    write_wav_i16(&p, &samples, 16_000).unwrap();
    let back = read_wav_mono_f32(&p, 16_000).unwrap();
    assert_eq!(back.len(), samples.len());
    for (a, b) in back.iter().zip(&samples) {
      assert!((a - *b as f32 / 32768.0).abs() < 1e-6);
    }
    let _ = std::fs::remove_dir_all(dir);
  }
}
