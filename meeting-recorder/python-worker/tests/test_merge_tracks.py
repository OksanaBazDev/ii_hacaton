from meeting_recorder.transcript import build_merged, filter_mic_bleed


def seg(start, end, text, track="mic"):
    return {"start_sec": start, "end_sec": end, "text": text, "track": track}


def test_bleed_echo_of_system_removed():
    mic = [seg(10.2, 12.4, "Давайте обсудим релиз"), seg(20, 21, "Да, согласен")]
    system = [seg(10.0, 12.5, "давайте обсудим релиз", "system")]
    kept, dropped = filter_mic_bleed(mic, system)
    assert dropped == 1
    assert [s["text"] for s in kept] == ["Да, согласен"]


def test_bleed_keeps_own_speech_overlapping_in_time():
    mic = [seg(10, 12, "у меня другой вопрос по срокам")]
    system = [seg(10, 12, "давайте обсудим релиз", "system")]
    kept, dropped = filter_mic_bleed(mic, system)
    assert dropped == 0 and len(kept) == 1


def test_build_merged_orders_and_labels_speakers():
    merged = build_merged(
        {
            "mic": [(0.5, 2.0, "Добрый день."), (8.0, 9.0, "Хорошо.")],
            "system": [(3.0, 6.0, "Привет, начнём с релиза")],
        }
    )
    speakers = [s["speaker"] for s in merged["segments"]]
    assert speakers == ["Вы", "Собеседник", "Вы"]
    assert merged["segments"][1]["text"] == "Привет, начнём с релиза"
    assert merged["speakers"] == ["Вы", "Собеседник"]


def test_build_merged_joins_paragraphs_of_same_speaker():
    merged = build_merged({"mic": [(0, 2, "Первое"), (2.5, 4, "второе."), (20, 21, "Потом")], "system": []})
    texts = [s["text"] for s in merged["segments"]]
    assert texts == ["Первое. второе.", "Потом"]
    assert merged["segments"][0]["end_sec"] == 4
    assert merged["raw_segment_count"] == 3


def test_build_merged_empty():
    merged = build_merged({"mic": [], "system": []})
    assert merged["segments"] == [] and merged["segment_count"] == 0
