"""영상에서 고른 자막 트랙을 빼는 기능.

'자막만 빠지고 나머지는 그대로' 가 전부다. 그래서 이 시험들은 빠졌는지보다
**남은 것이 하나도 달라지지 않았는지** 를 주로 본다 — 영상·소리의 시작 시각,
챕터, 첨부 글꼴, 트랙 이름과 표시, 그리고 남은 자막의 내용까지.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from subex.ffmpeg import probe_json
from subex.probe import SubtitleTrack, probe_subtitles
from subex.remove import (
    build_remove_command,
    default_target,
    plan_removal,
    remove_tracks,
)

from conftest import needs_ffmpeg


def track(sub_index: int, language: str = "eng", flags: tuple[str, ...] = ()) -> SubtitleTrack:
    return SubtitleTrack(
        index=sub_index + 2, sub_index=sub_index, codec="subrip", language=language, title=None,
        default="default" in flags, forced="forced" in flags,
        hearing_impaired="hearing_impaired" in flags, flags=flags,
    )


# --- 계획 세우기 (ffmpeg 없이) ------------------------------------------------

def test_plan_splits_into_remove_and_keep():
    tracks = [track(0, "kor"), track(1, "eng"), track(2, "jpn")]
    plan = plan_removal(tracks, [tracks[1]])
    assert [t.sub_index for t in plan.remove] == [1]
    assert [t.sub_index for t in plan.keep] == [0, 2]
    assert not plan.removes_everything


def test_plan_knows_when_nothing_is_left():
    tracks = [track(0), track(1)]
    plan = plan_removal(tracks, tracks)
    assert plan.removes_everything


def test_command_drops_only_the_chosen_tracks():
    """`-map 0` 으로 전부 담고 뺄 것만 덜어 낸다. 남길 것을 하나씩 적는 방식이면
    우리가 목록에 올리지 않는 챕터·첨부 글꼴이 조용히 사라진다."""
    tracks = [track(0, "kor"), track(1, "eng"), track(2, "jpn")]
    plan = plan_removal(tracks, [tracks[1], tracks[2]])
    command = build_remove_command(Path("in.mkv"), plan, Path("out.mkv"))

    assert "-map" in command and command[command.index("-map") + 1] == "0"
    assert "-map -0:s:1" in " ".join(command)
    assert "-map -0:s:2" in " ".join(command)
    assert "-map -0:s:0" not in " ".join(command)
    # 다시 압축하지 않는다.
    assert command[command.index("-c") + 1] == "copy"


def test_command_keeps_the_original_timestamps():
    """-copyts 가 없으면 ffmpeg 이 '가장 이른 스트림을 0 초로' 전체를 옮겨 버려
    챕터가 23밀리초(AAC 준비 구간) 밀린다. 실제 파일로 재어 보고 찾은 것이다."""
    tracks = [track(0), track(1)]
    assert "-copyts" in build_remove_command(Path("a.mkv"), plan_removal(tracks, [tracks[0]]),
                                             Path("b.mkv"))


def test_command_spells_out_the_flags_of_every_kept_track():
    """적어 주지 않으면 ffmpeg 이 '기본 자막이 없네' 하며 첫 자막을 멋대로
    기본으로 만든다. 원본에서 꺼져 있던 자막이 재생하자마자 떠 버린다."""
    tracks = [track(0, "kor"), track(1, "eng", ("hearing_impaired",)),
              track(2, "jpn", ("forced", "default"))]
    plan = plan_removal(tracks, [tracks[1]])
    command = build_remove_command(Path("a.mkv"), plan, Path("b.mkv"))

    # 남는 것은 0번(표시 없음)과 2번(forced+default) — 출력에서는 s:0, s:1 이 된다.
    assert command[command.index("-disposition:s:0") + 1] == "0"
    assert command[command.index("-disposition:s:1") + 1] == "forced+default"


def test_command_skips_flags_ffmpeg_will_not_take():
    """ffprobe 는 알려 주지만 -disposition 으로는 줄 수 없는 이름이 있다
    (multilayer). 그대로 넘기면 명령 전체가 실패한다."""
    tracks = [track(0, "kor", ("forced", "multilayer"))]
    plan = plan_removal(tracks, [])
    plan.keep = tracks
    command = build_remove_command(Path("a.mkv"), plan, Path("b.mkv"))
    assert command[command.index("-disposition:s:0") + 1] == "forced"


def test_default_target_sits_next_to_the_source_and_keeps_the_extension():
    assert default_target(Path("/x/영화.mkv")).name == "영화.subs-removed.mkv"
    assert default_target(Path("/x/영화.mp4"), Path("/out")) == Path("/out/영화.subs-removed.mp4")


def test_removing_nothing_is_refused():
    plan = plan_removal([track(0)], [])
    with pytest.raises(ValueError):
        remove_tracks(Path("a.mkv"), plan, Path("b.mkv"))


# --- 실제 파일로 ---------------------------------------------------------------

@pytest.fixture(scope="module")
def rich(tmp_path_factory) -> Path:
    """영상·소리·자막 셋·챕터·첨부 글꼴·전체 제목이 다 든 파일."""
    if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
        pytest.skip("ffmpeg/ffprobe 없음")
    root = tmp_path_factory.mktemp("remove")
    for name, text in (("ko", "한국어 자막"), ("en", "English"), ("fo", "Forced")):
        (root / f"{name}.srt").write_text(
            f"1\n00:00:01,000 --> 00:00:03,000\n{text}\n\n", encoding="utf-8")
    (root / "chap.txt").write_text(
        ";FFMETADATA1\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=4000\ntitle=시작\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=4000\nEND=10000\ntitle=둘째 장\n",
        encoding="utf-8")
    (root / "MyFont.ttf").write_bytes(b"not really a font, but an attachment\n")

    source = root / "source.mkv"
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "color=c=0x203040:s=320x180:d=10:r=10",
        # AAC 는 앞에 23밀리초짜리 준비 구간이 생긴다 — 시각이 밀리는지 보려면
        # 이게 있어야 한다.
        "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
        "-i", str(root / "ko.srt"), "-i", str(root / "en.srt"), "-i", str(root / "fo.srt"),
        "-i", str(root / "chap.txt"),
        "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s", "-map", "4:s",
        "-map_chapters", "5",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
        "-c:s", "copy",
        "-metadata:s:s:0", "language=kor", "-metadata:s:s:0", "title=한국어",
        "-metadata:s:s:1", "language=eng", "-metadata:s:s:1", "title=English SDH",
        "-disposition:s:1", "hearing_impaired",
        "-metadata:s:s:2", "language=kor", "-metadata:s:s:2", "title=Forced (Signs)",
        "-disposition:s:2", "forced",
        "-metadata", "title=테스트 영화",
        "-attach", str(root / "MyFont.ttf"),
        "-metadata:s:t:0", "mimetype=application/x-truetype-font",
        str(source),
    ], check=True)
    return source


def streams(path: Path) -> list[dict]:
    return probe_json(["-show_streams", str(path)])["streams"]


def summary(path: Path) -> list[tuple]:
    """스트림마다 '달라지면 안 되는 것' 만 뽑는다."""
    rows = []
    for stream in streams(path):
        tags = stream.get("tags") or {}
        rows.append((
            stream["codec_type"], stream.get("codec_name"), stream.get("start_time"),
            tags.get("language"), tags.get("title") or tags.get("filename"),
            tuple(sorted(name for name, on in (stream.get("disposition") or {}).items() if on)),
        ))
    return rows


def chapters(path: Path) -> list[tuple]:
    data = probe_json(["-show_chapters", str(path)])["chapters"]
    return [(c["start_time"], c["end_time"], (c.get("tags") or {}).get("title")) for c in data]


def subtitle_text(path: Path, sub_index: int, workdir: Path) -> str:
    out = workdir / f"dump{sub_index}.srt"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(path),
                    "-map", f"0:s:{sub_index}", str(out)], check=True)
    return out.read_text(encoding="utf-8")


@needs_ffmpeg
def test_only_the_chosen_track_disappears(rich, tmp_path):
    before = summary(rich)
    tracks = probe_subtitles(rich)
    plan = plan_removal(tracks, [tracks[1]])          # English SDH 만
    target = tmp_path / "out.mkv"
    remove_tracks(rich, plan, target)

    after = summary(target)
    # 영어 자막 한 줄만 빠지고 나머지는 글자 하나 다르지 않아야 한다.
    assert after == [row for row in before if row[4] != "English SDH"]


@needs_ffmpeg
def test_chapters_do_not_move(rich, tmp_path):
    """AAC 준비 구간 때문에 전체가 23밀리초 밀리던 결함이 있었다."""
    tracks = probe_subtitles(rich)
    target = tmp_path / "out.mkv"
    remove_tracks(rich, plan_removal(tracks, [tracks[1]]), target)
    assert chapters(target) == chapters(rich)


@needs_ffmpeg
def test_the_attachment_and_the_title_survive(rich, tmp_path):
    """첨부 글꼴이 사라지면 ASS 자막의 글꼴이 바뀐다."""
    tracks = probe_subtitles(rich)
    target = tmp_path / "out.mkv"
    remove_tracks(rich, plan_removal(tracks, [tracks[1]]), target)

    kinds = [s["codec_type"] for s in streams(target)]
    assert kinds.count("attachment") == 1
    fmt = probe_json(["-show_format", str(target)])["format"]
    assert (fmt.get("tags") or {}).get("title") == "테스트 영화"


@needs_ffmpeg
def test_kept_subtitles_keep_their_content_exactly(rich, tmp_path):
    tracks = probe_subtitles(rich)
    target = tmp_path / "out.mkv"
    remove_tracks(rich, plan_removal(tracks, [tracks[1]]), target)

    # 원본의 0·2번이 결과의 0·1번이 된다.
    assert subtitle_text(target, 0, tmp_path) == subtitle_text(rich, 0, tmp_path)
    assert subtitle_text(target, 1, tmp_path) == subtitle_text(rich, 2, tmp_path)


@needs_ffmpeg
def test_removing_every_subtitle_leaves_the_video_whole(rich, tmp_path):
    tracks = probe_subtitles(rich)
    target = tmp_path / "none.mkv"
    remove_tracks(rich, plan_removal(tracks, tracks), target)

    assert probe_subtitles(target) == []
    kinds = [s["codec_type"] for s in streams(target)]
    assert kinds.count("video") == 1 and kinds.count("audio") == 1
    assert chapters(target) == chapters(rich)
    # 그림이 실제로 풀리는지까지 본다 — 목록만 멀쩡한 파일일 수 있다.
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(target), "-map", "0:v",
                    "-f", "null", "-"], check=True)


@needs_ffmpeg
def test_the_source_is_never_touched(rich, tmp_path):
    before = rich.read_bytes()
    tracks = probe_subtitles(rich)
    remove_tracks(rich, plan_removal(tracks, [tracks[0]]), tmp_path / "out.mkv")
    assert rich.read_bytes() == before
