"""영상에서 고른 자막 트랙을 빼고 다시 저장한다.

영상·소리는 **다시 압축하지 않는다**(`-c copy`). 자막 트랙만 빼고 그대로 옮겨
담으므로 화질이 떨어지지 않고, 걸리는 시간은 파일을 읽고 쓰는 시간이 전부다.

원본은 건드리지 않는다. 늘 새 파일로 쓴다.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from subex.ffmpeg import run
from subex.probe import SubtitleTrack

__all__ = ["RemovalPlan", "plan_removal", "build_remove_command", "remove_tracks"]

#: 기본 출력 이름에 붙이는 꼬리표. 한글을 쓰지 않는 이유는 파일 이름이 시스템
#: 인코딩을 타는 환경이 아직 있기 때문이다.
SUFFIX = "subs-removed"


@dataclass
class RemovalPlan:
    """무엇을 빼고 무엇을 남기는지. 실행 전에 보여 주고 확인받기 위한 것."""

    remove: list[SubtitleTrack]
    keep: list[SubtitleTrack]

    @property
    def removes_everything(self) -> bool:
        return bool(self.remove) and not self.keep


def plan_removal(tracks: list[SubtitleTrack], selected: list[SubtitleTrack]) -> RemovalPlan:
    """고른 트랙을 빼는 계획을 세운다."""
    chosen = {track.sub_index for track in selected}
    return RemovalPlan(
        remove=[track for track in tracks if track.sub_index in chosen],
        keep=[track for track in tracks if track.sub_index not in chosen],
    )


def default_target(source: Path, outdir: Path | None = None) -> Path:
    directory = outdir if outdir else source.parent
    return directory / f"{source.stem}.{SUFFIX}{source.suffix}"


#: ffmpeg 이 `-disposition` 으로 받아 주지 않는 이름. 자막에는 붙지 않는
#: 표시지만, 혹시 섞여 들어오면 명령 전체가 실패하므로 걸러 낸다.
UNSETTABLE_FLAGS = frozenset({"multilayer"})


def build_remove_command(source: Path, plan: RemovalPlan, target: Path) -> list[str]:
    """ffmpeg 명령을 짓는다. 실제로 돌리지 않고도 시험할 수 있게 따로 두었다.

    `-map 0` 으로 전부 담은 뒤 뺄 자막만 `-map -0:s:N` 으로 덜어 낸다. 남길 것을
    하나씩 적는 방식이 아니라 이렇게 해야 영상·소리·챕터·첨부 글꼴처럼 우리가
    목록에 올리지 않는 것들이 저절로 따라온다.

    까다로운 두 가지를 같이 처리한다. 둘 다 실제 파일로 재어 보고 찾은 것이다.

    `-copyts` — 이게 없으면 ffmpeg 이 '가장 이른 스트림이 0 초에서 시작하도록'
    전체를 옮겨 버린다. AAC 소리는 앞에 23밀리초짜리 준비 구간이 있어서, 그냥
    복사하면 영상이 0.000 이 아니라 0.023 에서 시작하고 **챕터가 전부 23밀리초씩
    밀린다.** `-copyts` 를 주면 시작 시각이 원본 그대로 남는다.

    `-disposition` — 남는 자막의 표시를 하나씩 다시 적어 준다. 적지 않으면
    ffmpeg 이 '기본 자막이 하나도 없네' 하고 **첫 자막을 멋대로 기본으로
    만든다.** 그러면 원본에서 꺼져 있던 자막이 재생하자마자 화면에 뜬다.
    (마트로스카 머크서 옵션 `-default_mode passthrough` 로는 막지 못했다.)
    """
    command = ["ffmpeg", "-v", "error", "-y", "-i", str(source), "-map", "0"]
    for track in plan.remove:
        command += ["-map", f"-0:s:{track.sub_index}"]
    # 코덱은 그대로 복사한다 — 다시 압축하지 않는다.
    command += ["-c", "copy", "-copyts"]
    for position, track in enumerate(plan.keep):
        flags = [name for name in track.flags if name not in UNSETTABLE_FLAGS]
        command += [f"-disposition:s:{position}", "+".join(flags) if flags else "0"]
    command.append(str(target))
    return command


def remove_tracks(source: Path, plan: RemovalPlan, target: Path) -> Path:
    """자막을 뺀 영상을 `target` 에 쓴다."""
    if not plan.remove:
        raise ValueError("뺄 자막 트랙이 없습니다.")
    target.parent.mkdir(parents=True, exist_ok=True)
    run(build_remove_command(source, plan, target), capture=True)
    return target
