"""Воркер в Docker: пути хоста из recorder → пути контейнера (MR_PATH_MAP)."""

from meeting_recorder.main import map_host_path

MAP = "C:/Users/me/meeting-recorder/data=/data"


def test_windows_path_mapped_to_container():
    got = map_host_path(r"C:\Users\me\meeting-recorder\data\meetings\2026-10-28_x", MAP)
    assert got == "/data/meetings/2026-10-28_x"


def test_dot_segment_from_recorder_join():
    # home.join("./data/meetings") в recorder
    got = map_host_path(r"C:\Users\me\meeting-recorder\./data/meetings\2026-10-28_x", MAP)
    assert got == "/data/meetings/2026-10-28_x"


def test_prefix_match_is_case_insensitive_and_exact_segment():
    assert map_host_path(r"c:\users\ME\meeting-recorder\data", MAP) == "/data"
    # data2 — другая папка, не подменять
    assert map_host_path(r"C:\Users\me\meeting-recorder\data2\x", MAP) == r"C:\Users\me\meeting-recorder\data2\x"


def test_no_mapping_returns_path_unchanged():
    assert map_host_path(r"C:\x\y", "") == r"C:\x\y"
    assert map_host_path("/data/meetings/a", MAP) == "/data/meetings/a"


def test_several_pairs():
    m = "D:/rec=/rec;" + MAP
    assert map_host_path(r"D:\rec\m1", m) == "/rec/m1"
