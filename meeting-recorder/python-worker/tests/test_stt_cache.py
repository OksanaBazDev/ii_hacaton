"""Инкрементальное распознавание окнами: повтор распознаёт только новый звук, память не зависит от длины (stt_cache)."""

from pathlib import Path

import numpy as np
import soundfile as sf

from meeting_recorder import stt_cache
from meeting_recorder.stt_cache import TAIL_SEC, open_track, transcribe_incremental
from meeting_recorder.stt_engine import Segment


class SpanEngine:
    """Фраза на каждые 10 с поданного окна: [k*10+1, k*10+8] от его начала. Запоминает длину каждого вызова (с)."""

    def __init__(self):
        self.calls: list[float] = []

    def transcribe_track(self, samples, on_progress=None):
        sec = len(samples) / 100
        self.calls.append(round(sec, 3))
        return [Segment(k * 10 + 1, k * 10 + 8, f"фраза{k}") for k in range(int(sec // 10))]


def reader(rate: int = 100):
    return lambda a, b: np.zeros(int(round((b - a) * rate)), dtype=np.float32)


def run(engine, tmp: Path, sec: float, variant: str = "v3"):
    return transcribe_incremental(engine, tmp, tmp / "audio" / "t1.wav", sec, reader(), variant=variant)


def test_second_pass_transcribes_only_new_audio(tmp_path):
    eng = SpanEngine()
    first = run(eng, tmp_path, 60)
    assert len(first) == 6
    second = run(eng, tmp_path, 120)
    committed_until = max(b for _, b, _ in first if b <= 60 - TAIL_SEC)
    assert eng.calls == [60, 120 - committed_until]
    starts = [a for a, _, _ in second]
    assert starts == sorted(starts) and len(set(starts)) == len(starts), "без дублей и по порядку"
    assert second[0] == first[0]


def test_tail_is_not_committed(tmp_path):
    eng = SpanEngine()
    run(eng, tmp_path, 20)  # фразы кончаются на 8 и 18; горизонт 20-15=5 → ничего не фиксируется
    run(eng, tmp_path, 20)
    assert eng.calls == [20, 20]


def test_model_change_or_shorter_file_resets(tmp_path):
    eng = SpanEngine()
    run(eng, tmp_path, 60)
    run(eng, tmp_path, 60, variant="other")
    assert eng.calls[-1] == 60, "другая модель — с нуля"
    run(eng, tmp_path, 10, variant="other")
    assert eng.calls[-1] == 10, "файл стал короче границы — с нуля"


def test_long_track_is_read_in_windows_and_resumes(tmp_path, monkeypatch):
    monkeypatch.setattr(stt_cache, "WINDOW_SEC", 100.0)
    eng = SpanEngine()
    segs = run(eng, tmp_path, 350)
    assert max(eng.calls) <= 100, "ни одно окно не больше WINDOW_SEC"
    starts = [a for a, _, _ in segs]
    assert starts == sorted(starts) and len(set(starts)) == len(starts), "стыки окон без дублей"
    assert len(segs) >= 30
    # «упали» после всех окон — повтор того же файла распознаёт только незафиксированный хвост
    eng.calls.clear()
    run(eng, tmp_path, 350)
    assert sum(eng.calls) <= TAIL_SEC + 10


def test_open_track_reads_window_and_downsamples_48k(tmp_path):
    wav = tmp_path / "a.wav"
    t = np.arange(48000 * 3) / 48000
    sf.write(str(wav), (0.5 * np.sin(2 * np.pi * 220 * t)).astype(np.float32), 48000, subtype="PCM_16")
    total, read = open_track(wav, 16000)
    assert abs(total - 3.0) < 1e-6
    win = read(1.0, 2.0)
    assert win.dtype == np.float32 and len(win) == 16000
    assert 0.3 < float(np.abs(win).max()) <= 0.51
