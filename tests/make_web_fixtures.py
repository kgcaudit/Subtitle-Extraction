"""웹판(자바스크립트)을 대조할 기준 자료를 만든다.

파이썬판은 실제 영상으로 검증을 끝낸 구현이므로 이쪽을 '정답지'로 삼는다.
자막 파일과 영상을 만들고, 파이썬판이 해독한 그림을 픽셀 그대로 떠 놓는다.
웹 쪽 테스트가 같은 입력에서 같은 픽셀을 만들어 내는지 확인한다.

    python3 tests/make_web_fixtures.py

결과: web/test/fixtures/
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))

from pgs_writer import quantize, render_text, write_sup          # noqa: E402
from pgs_writer import quantize_together                         # noqa: E402
from vobsub_writer import write_vobsub                           # noqa: E402

from subex.bitmap import prepare_for_ocr                          # noqa: E402
from subex.ocr import TesseractEngine, recognize_many              # noqa: E402
from subex.pgs import parse_sup                                    # noqa: E402
from subex.postprocess import tidy                                 # noqa: E402
from subex.srt import Cue, render_srt                              # noqa: E402
from subex.vobsub import parse_vobsub                              # noqa: E402

FIXTURES = ROOT / "web/test/fixtures"
KOREAN_FONTS = [
    "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
    "/Library/Fonts/AppleGothic.ttf",
    "C:/Windows/Fonts/malgun.ttf",
]
TEXTS = [
    "Hello world\nsecond line",
    "안녕하세요 자막입니다",
    "Mixed 한글 with English 2026",
]


def korean_font() -> str | None:
    for path in KOREAN_FONTS:
        if Path(path).exists():
            return path
    return None


#: 음표(♪) 를 가진 글꼴. 웹판 시험이 '진짜 음표' 로 확인할 수 있게 그려 둔다.
NOTE_FONTS = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def note_line() -> dict | None:
    """'♪' 뒤에 글자가 이어지는 한 줄을 그려 둔다.

    음표 찾기는 그림을 보고 하는 일이라, 손으로 대충 그린 모양이 아니라
    진짜 글꼴이 그린 ♪ 로 시험해야 뜻이 있다. 자바스크립트 쪽에는 글꼴을
    그릴 방법이 없으므로 여기서 만들어 RGBA 로 떠 놓는다.
    """
    from PIL import Image, ImageDraw, ImageFont

    path = next((p for p in NOTE_FONTS if Path(p).exists()), None)
    if not path:
        return None

    font = ImageFont.truetype(path, 40)
    image = Image.new("RGBA", (240, 60), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    # 자막처럼 '밝은 글자 + 투명 배경'
    draw.text((10, 5), "\u266a", font=font, fill=(255, 255, 255, 255))
    draw.text((46, 5), "abc", font=font, fill=(255, 255, 255, 255))

    blob = FIXTURES / "note_line.rgba"
    blob.write_bytes(image.tobytes())
    return {"width": image.width, "height": image.height, "rgba": blob.name}


def dump_cues(name: str, cues) -> list[dict]:
    """해독한 그림을 RGBA 원본 그대로 떠 놓는다."""
    records = []
    for index, cue in enumerate(cues):
        image = cue.image.convert("RGBA")
        blob = FIXTURES / f"{name}.{index}.rgba"
        blob.write_bytes(image.tobytes())
        records.append(
            {
                "startMs": cue.start,
                "endMs": cue.end,
                "width": image.width,
                "height": image.height,
                "rgba": blob.name,
            }
        )
    return records


def ocr_sup(path) -> list:
    """.sup 파일을 파이썬판으로 끝까지 처리한다(그림 해독 → 문자 인식 → 다듬기)."""
    cues = parse_sup(path)
    images = [prepare_for_ocr(cue.image) for cue in cues]
    texts = recognize_many(images, TesseractEngine(language="kor+eng"))
    return tidy([Cue(cue.start, cue.end, text) for cue, text in zip(cues, texts)],
                strip_styling=False)


def main() -> None:
    FIXTURES.mkdir(parents=True, exist_ok=True)
    font = korean_font()
    texts = TEXTS if font else [line for line in TEXTS if line.isascii()]

    # --- 자막 원본 만들기 ---
    srt = FIXTURES / "sample.srt"
    srt.write_text(
        "".join(
            f"{index + 1}\n"
            f"00:00:0{index * 3 + 1},000 --> 00:00:0{index * 3 + 3},500\n{text}\n\n"
            for index, text in enumerate(texts)
        ),
        encoding="utf-8",
    )

    pgs_entries = []
    vob_entries = []
    for index, text in enumerate(texts):
        start = 1000 + index * 3000
        pgs_entries.append((start, start + 2500, render_text(text, 44, font), (120, 900)))
        small = render_text(text, 28, font)
        plane, _ = quantize(small)
        vob_entries.append((start, start + 2500, plane, small.width, small.height, (40, 330)))

    sup = FIXTURES / "sample.sup"
    write_sup(sup, pgs_entries, canvas=(1920, 1080))
    idx, sub = FIXTURES / "sample.idx", FIXTURES / "sample.sub"
    write_vobsub(idx, sub, vob_entries, size=(720, 480))

    # --- 세 종류 자막이 든 영상 ---
    mkv = FIXTURES / "sample.mkv"
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x203040:s=640x360:d=12:r=5",
            "-i", str(srt), "-i", str(sup), "-i", str(idx),
            "-map", "0:v", "-map", "1:s", "-map", "2:s", "-map", "3:s",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:s", "copy",
            "-metadata:s:s:0", "language=eng",
            "-metadata:s:s:1", "language=kor",
            "-metadata:s:s:2", "language=kor",
            "-disposition:s:2", "forced",
            str(mkv),
        ],
        check=True,
    )

    # --- 자막 트랙이 많은 영상 ---
    # 실제 블루레이 리믹스에는 자막이 스무 개 넘게 붙어 있다. 그런 파일에서
    # 고르는 화면이 쓸 만한지 보려고, 여덟 언어짜리 글자 자막을 넣어 둔다.
    # (글자 자막만 넣어 파일을 작게 유지한다.)
    many = FIXTURES / "many.mkv"
    languages = ["eng", "kor", "jpn", "fra", "deu", "spa", "chi", "und"]
    command = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "color=c=0x203040:s=320x180:d=12:r=5",
        "-i", str(srt),
    ]
    command += ["-map", "0:v"]
    for _ in languages:
        command += ["-map", "1:s"]
    command += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:s", "copy"]
    for index, language in enumerate(languages):
        command += [f"-metadata:s:s:{index}", f"language={language}"]
    # 실제 리믹스처럼 이름과 종류 표시를 붙여 둔다 — 영어 자막이 여럿일 때
    # 무엇이 무엇인지 가릴 수 있어야 한다. 한글 이름도 하나 넣어 본다.
    command += [
        "-metadata:s:s:0", "title=English SDH", "-disposition:s:0", "hearing_impaired",
        "-metadata:s:s:1", "title=한국어 (오역 수정)", "-disposition:s:1", "default",
        "-metadata:s:s:2", "title=Forced (Signs)", "-disposition:s:2", "forced",
    ]
    command.append(str(many))
    subprocess.run(command, check=True)

    # --- 이름은 .mkv 인데 속은 MP4 인 파일 ---
    # 실제로 이런 배포본이 있다. 이름만 믿으면 MKV 전용 기능이 말없이 사라져
    # 고장으로 보인다. 우리는 이름이 아니라 앞머리 내용을 보고 가린다.
    shutil.copy(FIXTURES / "sample.mp4", FIXTURES / "mislabelled.mkv")

    # --- 자막이 하나도 없는 영상 ---
    # '자막이 없다' 와 '우리가 못 읽었다' 는 다른 일이고, 자막이 없다고 해서
    # 영상 자르기 칸까지 사라지면 안 된다. 실제로 그런 일이 있었다.
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x203040:s=160x90:d=12:r=5",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=12:sample_rate=8000",
            "-map", "0:v", "-map", "1:a",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-crf", "40",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "16k",
            str(FIXTURES / "nosubs.mkv"),
        ],
        check=True,
    )

    # --- 덩어리가 여럿인 영상 (앞부분 자르기 시험용) ---
    # 자르기는 덩어리 경계에서만 일어나므로, 덩어리가 하나뿐인 자료로는 아무것도
    # 확인할 수 없다. 30초짜리로 만들어 여러 덩어리가 생기게 한다. 챕터도 넣어
    # 두는데, 잘린 만큼 같이 당겨져야 하기 때문이다.
    clips = FIXTURES / "clips.mkv"
    for name, step in (("ko", 0), ("en", 1)):
        (FIXTURES / f"cut_{name}.srt").write_text(
            "".join(
                f"{i + 1}\n00:00:{i * 5 + step:02d},000 --> 00:00:{i * 5 + step + 2:02d},000\n"
                f"{name} {i + 1} ({i * 5 + step}s)\n\n"
                for i in range(6)
            ),
            encoding="utf-8",
        )
    (FIXTURES / "cut_chapters.txt").write_text(
        ";FFMETADATA1\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=10000\ntitle=첫째 장\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=10000\nEND=30000\ntitle=둘째 장\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x203040:s=160x90:d=30:r=5",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=30:sample_rate=8000",
            "-i", str(FIXTURES / "cut_ko.srt"), "-i", str(FIXTURES / "cut_en.srt"),
            "-i", str(FIXTURES / "cut_chapters.txt"),
            "-map", "0:v", "-map", "1:a", "-map", "2:s", "-map", "3:s", "-map_chapters", "4",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-crf", "40",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "16k", "-c:s", "copy",
            "-metadata:s:s:0", "language=kor", "-metadata:s:s:1", "language=eng",
            "-metadata", "title=자르기 시험",
            str(clips),
        ],
        check=True,
    )
    # --- 앞부분 자르기 시험용 MP4 ---
    # MP4 는 자르는 방법이 MKV 와 전혀 다르다(조각 표를 통째로 다시 짠다).
    # 키프레임이 여럿이고 자막도 든 30초짜리를 만들어 둔다. 자막은 mov_text 로
    # 넣는데, 자막 조각이 '덩이 한가운데' 놓이는 일을 재현하기 위해서다.
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=s=160x90:d=30:r=10",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
            "-i", str(FIXTURES / "cut_ko.srt"),
            "-map", "0:v", "-map", "1:a", "-map", "2:s",
            "-c:v", "libx264", "-preset", "ultrafast", "-g", "10", "-crf", "40",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "32k",
            "-c:s", "mov_text", "-metadata:s:s:0", "language=kor",
            str(FIXTURES / "clips.mp4"),
        ],
        check=True,
    )

    # --- 조각으로 쪼개진 MP4 (자를 수 없다고 분명히 말해야 한다) ---
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y", "-i", str(FIXTURES / "clips.mp4"),
            "-c", "copy", "-movflags", "+frag_keyframe+empty_moov",
            str(FIXTURES / "fragmented.mp4"),
        ],
        check=True,
    )

    # --- 속이 꽉 찬 파일: 제목·이름 붙은 트랙·챕터·첨부·태그 ---
    #
    # 「이 파일에 뭐가 들었나」를 시험하려면 그 모든 것이 실제로 든 파일이
    # 있어야 한다. 첨부 글꼴은 20KB 로 잘라 쓴다 — 구조만 읽을 때 알맹이를
    # 건드리지 않았는지 재는 잣대로 쓰이므로, 작아도 '읽은 양'보다는 커야 한다.
    #
    # LC_ALL 을 꼭 준다. 로케일이 없으면 **mkvmerge 가 argv 의 한글을 버린다** —
    # 제목도 트랙 이름도 빈 채로 들어가, 읽개가 멀쩡한데 시험이 깨진다.
    utf8 = {**os.environ, "LC_ALL": "C.UTF-8"}

    (FIXTURES / "loaded_chapters.xml").write_text(
        """<?xml version="1.0" encoding="UTF-8"?>
<Chapters>
  <EditionEntry>
    <ChapterAtom><ChapterTimeStart>00:00:00.000</ChapterTimeStart>
      <ChapterDisplay><ChapterString>여는 장면</ChapterString>
      <ChapterLanguage>kor</ChapterLanguage></ChapterDisplay></ChapterAtom>
    <ChapterAtom><ChapterTimeStart>00:00:02.000</ChapterTimeStart>
      <ChapterDisplay><ChapterString>가운데</ChapterString>
      <ChapterLanguage>kor</ChapterLanguage></ChapterDisplay></ChapterAtom>
    <ChapterAtom><ChapterTimeStart>00:00:04.500</ChapterTimeStart>
      <ChapterDisplay><ChapterString>끝맺음</ChapterString>
      <ChapterLanguage>kor</ChapterLanguage></ChapterDisplay></ChapterAtom>
  </EditionEntry>
</Chapters>
""",
        encoding="utf-8",
    )
    (FIXTURES / "loaded_tags.xml").write_text(
        """<?xml version="1.0" encoding="UTF-8"?>
<Tags>
  <Tag><Targets><TargetTypeValue>50</TargetTypeValue></Targets>
    <Simple><Name>TITLE</Name><String>속이 꽉 찬 시험본</String></Simple>
    <Simple><Name>ARTIST</Name><String>감사팀</String></Simple>
  </Tag>
</Tags>
""",
        encoding="utf-8",
    )
    (FIXTURES / "loaded_kor.srt").write_text(
        "1\n00:00:01,000 --> 00:00:03,000\n한국어 자막\n\n"
        "2\n00:00:04,000 --> 00:00:05,500\n둘째 줄\n",
        encoding="utf-8",
    )
    (FIXTURES / "loaded_eng.srt").write_text(
        "1\n00:00:01,000 --> 00:00:03,000\nKorean subtitle\n\n"
        "2\n00:00:04,000 --> 00:00:05,500\nSecond line\n",
        encoding="utf-8",
    )

    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=6",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-g", "10", "-c:a", "aac", "-ac", "1", "-ar", "8000",
            str(FIXTURES / "loaded_base.mkv"),
        ],
        check=True,
    )
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=orange:size=64x64:duration=1",
            "-frames:v", "1", str(FIXTURES / "loaded_cover.png"),
        ],
        check=True,
    )
    # 첨부는 '글꼴이 들어 있다' 는 자리만 메우면 되므로 아무 TrueType 앞머리나
    # 20KB 떼어 쓴다. 한글 글꼴을 쓰지 않는 까닭은, 자리에 따라 OTF(머리말이
    # 'OTTO')가 잡혀 **꺼낸 것이 TrueType 인지 보는 시험이 깨지기** 때문이다.
    font_source = Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
    if not font_source.exists():
        found = korean_font()
        if not found:
            raise SystemExit("첨부로 쓸 글꼴을 찾지 못했습니다.")
        font_source = Path(found)
    (FIXTURES / "loaded_font.ttf").write_bytes(font_source.read_bytes()[:20000])

    subprocess.run(
        [
            "mkvmerge", "-q", "-o", str(FIXTURES / "loaded.mkv"),
            "--title", "속이 꽉 찬 시험본",
            "--track-name", "0:본편 영상",
            "--language", "1:ko", "--track-name", "1:해설 음성",
            str(FIXTURES / "loaded_base.mkv"),
            "--language", "0:ko", "--track-name", "0:한국어",
            "--default-track-flag", "0:yes", str(FIXTURES / "loaded_kor.srt"),
            "--language", "0:en", "--track-name", "0:English SDH",
            "--hearing-impaired-flag", "0:yes", "--default-track-flag", "0:no",
            str(FIXTURES / "loaded_eng.srt"),
            "--chapters", str(FIXTURES / "loaded_chapters.xml"),
            "--global-tags", str(FIXTURES / "loaded_tags.xml"),
            "--attachment-name", "NotoSans.ttf",
            "--attachment-mime-type", "font/ttf",
            "--attach-file", str(FIXTURES / "loaded_font.ttf"),
            "--attachment-name", "cover.png",
            "--attachment-mime-type", "image/png",
            "--attachment-description", "표지 그림",
            "--attach-file", str(FIXTURES / "loaded_cover.png"),
        ],
        check=True,
        env=utf8,
    )

    # MP4 쪽. 챕터는 chpl 로, 표지는 udta 의 covr 로 들어간다. ffmpeg 은 챕터를
    # `text` 처리기 트랙에도 하나 만들고 `tref/chap` 으로 가리키므로, 그것을
    # 자막으로 세지 않는지까지 이 파일로 시험한다.
    (FIXTURES / "loaded_meta.txt").write_text(
        ";FFMETADATA1\ntitle=속이 꽉 찬 시험본\nartist=감사팀\n\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=여는 장면\n\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=2000\nEND=4500\ntitle=가운데\n\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=4500\nEND=6000\ntitle=끝맺음\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-i", str(FIXTURES / "loaded_base.mkv"),
            "-i", str(FIXTURES / "loaded_meta.txt"),
            "-i", str(FIXTURES / "loaded_kor.srt"),
            "-i", str(FIXTURES / "loaded_cover.png"),
            "-map_metadata", "1", "-map", "0:v", "-map", "0:a",
            "-map", "2:0", "-map", "3:0",
            "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text",
            "-c:v:1", "png", "-disposition:v:1", "attached_pic",
            "-metadata:s:s:0", "language=kor", "-metadata:s:a:0", "language=kor",
            "-metadata:s:v:0", "handler_name=본편 영상",
            str(FIXTURES / "loaded.mp4"),
        ],
        check=True,
        env=utf8,
    )

    for leftover in (
        "loaded_base.mkv", "loaded_cover.png", "loaded_font.ttf", "loaded_kor.srt",
        "loaded_eng.srt", "loaded_chapters.xml", "loaded_tags.xml", "loaded_meta.txt",
    ):
        (FIXTURES / leftover).unlink()

    # --- 소리 꺼내기 시험본: 코덱 다섯이 한 통에 (sound.mkv / sound.mp4) ---
    #
    # 소리 트랙을 꺼내는 길은 코덱마다 다르다. 그냥 이어 붙이는 것(AC-3·MP3),
    # 머리말을 앞에 한 번 붙이는 것(FLAC), 조각마다 씌우는 것(AAC), 그리고
    # 아직 못 하는 것(Opus). 네 갈래를 한 파일에 담아 두면 시험이 한 번에 된다.
    #
    # **mkvmerge 로 엮는 까닭**은 겹쌓기(lacing) 때문이다. ffmpeg 이 엮은 통에는
    # 겹쌓기가 안 걸려서 그 길이 시험되지 않는다. mkvmerge 는 MP3 를 고정
    # 겹쌓기로 묶으므로 겹쌓기 푸는 길이 같이 시험된다 — 실제로 재어 확인했다.
    sound_wave = FIXTURES / "sound_src.wav"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
         "-i", "sine=frequency=440:duration=2:sample_rate=48000",
         "-ac", "2", str(sound_wave)],
        check=True,
    )
    sound_parts = []
    for codec, name in (("aac", "aac"), ("ac3", "ac3"), ("libmp3lame", "mp3"),
                        ("flac", "flac"), ("libopus", "opus")):
        piece = FIXTURES / f"sound_{name}.{name}"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(sound_wave), "-c:a", codec, str(piece)],
            check=True,
        )
        sound_parts.append((name, piece))

    merge = ["mkvmerge", "-q", "-o", str(FIXTURES / "sound.mkv")]
    for (name, piece), language in zip(sound_parts, ("ko", "en", "ja", "fr", "de")):
        merge += ["--track-name", f"0:{name.upper()} 소리", "--language", f"0:{language}", str(piece)]
    subprocess.run(merge, check=True, env=utf8)

    # MP4 쪽은 표(stsc·stco·stsz)를 풀어 자리를 찾는 다른 길이라 따로 둔다.
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y",
         "-i", str(FIXTURES / "sound_aac.aac"), "-i", str(FIXTURES / "sound_ac3.ac3"),
         "-map", "0:a", "-map", "1:a", "-c", "copy", str(FIXTURES / "sound.mp4")],
        check=True,
    )

    sound_wave.unlink()
    for _, piece in sound_parts:
        piece.unlink()

    for leftover in ("cut_ko.srt", "cut_en.srt", "cut_chapters.txt"):
        (FIXTURES / leftover).unlink()

    # --- 영상 안의 PGS 를 다시 뽑아 해독 (웹판이 보게 될 것과 같은 시각) ---
    muxed_sup = FIXTURES / "sample.muxed.sup"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(mkv), "-map", "0:s:1", "-c:s", "copy", str(muxed_sup)],
        check=True,
    )

    # --- 실제 블루레이 자막에 가까운 PGS ---
    # 글자 가장자리가 번진(안티에일리어싱) 여러 색, 노란 자막, 그리고 두 줄을
    # 각각 다른 객체로 얹는 경우까지 넣는다. 단순한 3색 자료로는 못 밟아 보는
    # 경로들이다.
    rich_entries = []
    rich_texts = [
        "이건 안티에일리어싱이 들어간 자막입니다",
        "노란 자막도 확인합니다",
        "두 줄을 따로 얹은 경우\n아래쪽 줄입니다",
    ]
    if font:
        for index, text in enumerate(rich_texts):
            start = 1000 + index * 3000
            if index == 2:
                top = render_text(text.split("\n")[0], 42, font)
                bottom = render_text(text.split("\n")[1], 42, font)
                rich_entries.append(
                    (start, start + 2500, [(top, (200, 890)), (bottom, (240, 975))], None)
                )
            else:
                color = (255, 235, 90) if index == 1 else (255, 255, 255)
                rich_entries.append(
                    (start, start + 2500, render_text(text, 44, font, fill=color), (160, 900))
                )

        rich = FIXTURES / "rich.sup"
        write_sup(rich, rich_entries, canvas=(1920, 1080))

    # --- MP4 (글자 자막 두 개) ---
    mp4 = FIXTURES / "sample.mp4"
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x402030:s=640x360:d=12:r=5",
            "-i", str(srt), "-i", str(srt),
            "-map", "0:v", "-map", "1:s", "-map", "2:s",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:s", "mov_text",
            "-metadata:s:s:0", "language=kor",
            "-metadata:s:s:1", "language=eng",
            str(mp4),
        ],
        check=True,
    )

    # --- 자막이 아예 없는 영상 (안내 문구를 시험하려고) ---
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "color=c=black:s=320x180:d=2:r=5",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            str(FIXTURES / "nosubs.mp4"),
        ],
        check=True,
    )

    # --- 파이썬판이 이 영상에서 내는 SRT (웹 전체 흐름의 정답지) ---
    # 지우기 전에 '다시 만들 수 있는 것'만 지운다. expected.rich.srt 는 글꼴이
    # 있어야 만들어지는데(아래 `if font:`), 글꼴 없는 자리에서 돌리면 지우기만
    # 하고 못 만들어 **이미 있던 정답지가 조용히 사라진다** — 실제로 겪었다.
    for stale in FIXTURES.glob("expected.*.srt"):
        if stale.name == "expected.rich.srt" and not font:
            continue
        stale.unlink()
    expected_srt = {}
    for source, prefix in ((mkv, "expected"), (mp4, "expected.mp4")):
        subprocess.run(
            [sys.executable, "-m", "subex", str(source), "--outdir", str(FIXTURES),
             "--overwrite", "-q"],
            check=True,
            cwd=ROOT,
        )
        for produced in sorted(list(FIXTURES.glob("sample.*.srt")) + list(FIXTURES.glob("rich.*.srt"))):
            target = FIXTURES / f"{prefix}.{produced.name.split('.', 1)[1]}"
            produced.replace(target)
            expected_srt[target.name] = target.read_text(encoding="utf-8")

    if font:
        # .sup 을 명령줄로 돌리면 ffmpeg 이 시각을 0 부터로 옮겨 버린다. 웹은
        # 파일을 그대로 읽으므로, 정답지도 라이브러리로 바로 만들어 맞춘다.
        (FIXTURES / "expected.rich.srt").write_text(
            render_srt(ocr_sup(FIXTURES / "rich.sup")), encoding="utf-8", newline="\n"
        )

    golden = {
        "texts": texts,
        "expectedSrt": sorted(expected_srt),
        "hasKorean": font is not None,
        "noteLine": note_line(),
        "pgsFromSup": dump_cues("pgs_sup", parse_sup(sup)),
        "pgsFromMkv": dump_cues("pgs_mkv", parse_sup(muxed_sup)),
        "vobsubFromIdx": dump_cues("vobsub_idx", parse_vobsub(idx)),
        "vobsubFromMkv": dump_cues("vobsub_mkv", parse_vobsub(mkv, sub_index=2)),
        "richTexts": rich_texts if font else [],
        "pgsRich": dump_cues("pgs_rich", parse_sup(FIXTURES / "rich.sup")) if font else [],
    }
    muxed_sup.unlink()

    (FIXTURES / "bitmaps.json").write_text(
        json.dumps(golden, ensure_ascii=False, indent=1), encoding="utf-8"
    )

    total = sum(len(golden[key]) for key in golden if key.startswith(("pgs", "vobsub")))
    print(f"기준 자료 완료: 그림 {total}장, {FIXTURES}")


if __name__ == "__main__":
    main()
