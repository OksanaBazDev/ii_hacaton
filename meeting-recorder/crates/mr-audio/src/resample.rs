//! START_MODULE_CONTRACT
//!   PURPOSE: Потоковый band-limited ресемплер mono f32 (любая частота устройства → 16 kHz).
//!   SCOPE: Resampler::new, process (блоками любой длины, фаза сохраняется между вызовами).
//!   DEPENDS: нет
//!   LINKS: M-AUDIO, RW-101, docs/core-rework-plan.xml#D-3
//! END_MODULE_CONTRACT
//!
//! START_MODULE_MAP
//!   Resampler        — windowed-sinc (Kaiser) интерполятор с таблицей фаз
//!   kaiser_window    — окно Кайзера
//!   bessel_i0        — модифицированная функция Бесселя I0 (ряд)
//! END_MODULE_MAP
//!
//! Позиция выходного отсчёта во входной шкале ведётся рационально (целая часть + числитель
//! дроби по out_rate), поэтому дрейфа накопления нет и фазы берутся из заранее посчитанной
//! таблицы (для 48k→16k фаза одна, для 44.1k→16k — 160).

/// Доля полосы Найквиста выхода, которую пропускаем (остальное — переходная полоса).
const PASSBAND: f64 = 0.90;
/// Полуширина ядра в «нулях» sinc на полосе выхода.
const ZERO_CROSSINGS: f64 = 16.0;
const KAISER_BETA: f64 = 9.0;
/// Выше этого числа фаз таблицу не строим — коэффициенты считаются на лету.
const MAX_TABLE_PHASES: u64 = 4096;

// START_CLASS_Resampler
pub struct Resampler {
  in_rate: u64,
  out_rate: u64,
  step_int: usize,
  step_rem: u64,
  gcd: u64,
  half: usize,
  cutoff: f64,
  /// phases × taps (taps = 2*half), нормированные к единичному усилению по DC.
  table: Option<Vec<f32>>,
  buf: Vec<f32>,
  /// Индекс опорного входного отсчёта внутри buf.
  ipos: usize,
  /// Дробная часть позиции: fnum / out_rate.
  fnum: u64,
}

impl Resampler {
  // START_METHOD_new
  pub fn new(in_rate: u32, out_rate: u32) -> Self {
    let in_rate = in_rate.max(1) as u64;
    let out_rate = out_rate.max(1) as u64;
    let g = gcd(in_rate, out_rate);
    let ratio = out_rate as f64 / in_rate as f64;
    let cutoff = ratio.min(1.0) * PASSBAND;
    let half = (ZERO_CROSSINGS / cutoff).ceil() as usize;
    let phases = out_rate / g;
    let mut r = Self {
      in_rate,
      out_rate,
      step_int: (in_rate / out_rate) as usize,
      step_rem: in_rate % out_rate,
      gcd: g,
      half,
      cutoff,
      table: None,
      // Предзаполнение нулями: первый выходной отсчёт соответствует входному t=0.
      buf: vec![0.0; half],
      ipos: half,
      fnum: 0,
    };
    if phases <= MAX_TABLE_PHASES {
      let taps = 2 * half;
      let mut table = Vec::with_capacity(phases as usize * taps);
      for p in 0..phases {
        let frac = (p * g) as f64 / out_rate as f64;
        table.extend(r.kernel(frac));
      }
      r.table = Some(table);
    }
    r
  }
  // END_METHOD_new

  /// Коэффициенты для входных отсчётов ipos-half+1 ..= ipos+half при дробном сдвиге frac.
  fn kernel(&self, frac: f64) -> Vec<f32> {
    let taps = 2 * self.half;
    let mut w = Vec::with_capacity(taps);
    let mut sum = 0.0f64;
    for i in 0..taps {
      let m = i as f64 - (self.half as f64 - 1.0);
      let x = m - frac;
      let v = self.cutoff * sinc(self.cutoff * x) * kaiser_window(x / self.half as f64);
      sum += v;
      w.push(v);
    }
    w.into_iter().map(|v| (v / sum) as f32).collect()
  }

  pub fn in_rate(&self) -> u32 {
    self.in_rate as u32
  }

  pub fn out_rate(&self) -> u32 {
    self.out_rate as u32
  }

  // START_METHOD_process
  /// Добавляет входной блок и дописывает в `out` все выходные отсчёты, которые уже можно вычислить.
  pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
    if self.in_rate == self.out_rate {
      out.extend_from_slice(input);
      return;
    }
    self.buf.extend_from_slice(input);
    let taps = 2 * self.half;
    // START_BLOCK_EMIT
    while self.ipos + self.half < self.buf.len() {
      let start = self.ipos + 1 - self.half;
      let window = &self.buf[start..start + taps];
      let acc = match &self.table {
        Some(table) => {
          let phase = (self.fnum / self.gcd) as usize;
          let coeffs = &table[phase * taps..(phase + 1) * taps];
          dot(window, coeffs)
        }
        None => {
          let coeffs = self.kernel(self.fnum as f64 / self.out_rate as f64);
          dot(window, &coeffs)
        }
      };
      out.push(acc);
      self.ipos += self.step_int;
      self.fnum += self.step_rem;
      if self.fnum >= self.out_rate {
        self.fnum -= self.out_rate;
        self.ipos += 1;
      }
    }
    // END_BLOCK_EMIT
    // START_BLOCK_COMPACT
    let keep_from = (self.ipos + 1).saturating_sub(self.half);
    if keep_from > 0 {
      self.buf.drain(..keep_from.min(self.buf.len()));
      self.ipos -= keep_from;
    }
    // END_BLOCK_COMPACT
  }
  // END_METHOD_process
}
// END_CLASS_Resampler

fn dot(a: &[f32], b: &[f32]) -> f32 {
  a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn sinc(x: f64) -> f64 {
  if x.abs() < 1e-12 {
    1.0
  } else {
    let px = std::f64::consts::PI * x;
    px.sin() / px
  }
}

fn kaiser_window(t: f64) -> f64 {
  if t.abs() >= 1.0 {
    return 0.0;
  }
  bessel_i0(KAISER_BETA * (1.0 - t * t).sqrt()) / bessel_i0(KAISER_BETA)
}

fn bessel_i0(x: f64) -> f64 {
  let mut sum = 1.0;
  let mut term = 1.0;
  let q = x * x / 4.0;
  for k in 1..64 {
    term *= q / (k as f64 * k as f64);
    sum += term;
    if term < sum * 1e-12 {
      break;
    }
  }
  sum
}

fn gcd(a: u64, b: u64) -> u64 {
  if b == 0 {
    a
  } else {
    gcd(b, a % b)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn sine(rate: u32, freq: f64, secs: f64) -> Vec<f32> {
    let n = (rate as f64 * secs) as usize;
    (0..n)
      .map(|i| (2.0 * std::f64::consts::PI * freq * i as f64 / rate as f64).sin() as f32)
      .collect()
  }

  fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / x.len().max(1) as f64).sqrt()
  }

  /// RMS без краевых переходных процессов.
  fn steady_rms(x: &[f32]) -> f64 {
    let skip = x.len() / 10;
    rms(&x[skip..x.len() - skip])
  }

  fn resample_all(input: &[f32], from: u32) -> Vec<f32> {
    let mut r = Resampler::new(from, 16_000);
    let mut out = Vec::new();
    r.process(input, &mut out);
    out
  }

  #[test]
  fn resample_passband_tone_keeps_amplitude() {
    for from in [48_000u32, 44_100, 32_000, 96_000] {
      let out = resample_all(&sine(from, 1000.0, 1.0), from);
      let gain_db = 20.0 * (steady_rms(&out) / (1.0 / 2f64.sqrt())).log10();
      assert!(gain_db.abs() < 0.1, "{from}: gain {gain_db:.3} dB");
      // Потоковый режим удерживает look-ahead ядра (half входных отсчётов) до прихода данных.
      let lookahead = Resampler::new(from, 16_000).half as f64 * 16_000.0 / from as f64;
      let missing = 16_000.0 - out.len() as f64;
      assert!(missing >= 0.0 && missing <= lookahead + 2.0, "{from}: len {}", out.len());
    }
  }

  #[test]
  fn resample_rejects_alias_above_nyquist() {
    // 10 кГц выше Найквиста 16k (8 кГц): прореживание без фильтра завернуло бы его в 6 кГц.
    for from in [48_000u32, 44_100] {
      let out = resample_all(&sine(from, 10_000.0, 1.0), from);
      let atten_db = 20.0 * (steady_rms(&out) / (1.0 / 2f64.sqrt())).log10();
      assert!(atten_db < -60.0, "{from}: alias only {atten_db:.1} dB down");
    }
  }

  #[test]
  fn resample_blockwise_equals_oneshot() {
    let input = sine(44_100, 440.0, 0.5);
    let whole = resample_all(&input, 44_100);
    let mut r = Resampler::new(44_100, 16_000);
    let mut parts = Vec::new();
    let sizes = [1usize, 7, 441, 4410, 13, 960];
    let mut i = 0;
    let mut k = 0;
    while i < input.len() {
      let n = sizes[k % sizes.len()].min(input.len() - i);
      r.process(&input[i..i + n], &mut parts);
      i += n;
      k += 1;
    }
    assert_eq!(whole.len(), parts.len());
    for (a, b) in whole.iter().zip(&parts) {
      assert!((a - b).abs() < 1e-6);
    }
  }

  #[test]
  fn resample_same_rate_is_passthrough() {
    let input = sine(16_000, 300.0, 0.1);
    assert_eq!(resample_all(&input, 16_000), input);
  }
}
