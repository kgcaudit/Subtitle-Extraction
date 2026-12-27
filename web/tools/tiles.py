#!/usr/bin/env python3
"""OLO 세계관의 타일 글리프를 웹용으로 옮긴다.

OLO-Design(`kgcaudit/OLO-Design`)의 `icons/svg/` 에 든 그림을, 같은 저장소의
`icons/build_from_svg.py` 가 쓰는 **그대로의 규칙** 으로 흰색 두 톤으로 바꿔
`web/src/tiles.js` 에 박아 넣는다.

규칙(OLO 쪽 FIGURE_BELOW · GROUND_ALPHA 를 그대로 가져왔다):

    밝기 = (0.299R + 0.587G + 0.114B) / 255
    밝기 < 0.62  →  꽉 찬 흰색          (그림의 주인공)
    밝기 ≥ 0.62  →  55% 흰색           (바탕 노릇을 하는 면)

색은 손대지 않는다 — 타일의 **색은 종류(hue)가 정하고** 글리프는 언제나 흰색
두 톤이라는 것이 OLO 의 못이다. 안드로이드 쪽은 이것을 `tint = Unspecified` 로
그리고, 웹에서는 그냥 흰색을 그대로 박으면 된다.

왜 받아 쓰지 않고 박아 넣나: 웹판은 파일이 바깥으로 나가지 않는 것이 뼈대라
그림 하나 받자고 바깥을 두드리고 싶지 않다. 글리프는 몇 백 바이트뿐이다.

쓰는 법:

    python3 web/tools/tiles.py --olo /경로/olo-design

세계관이 바뀌면 다시 돌린다. 손으로 고치지 않는다.
"""
from __future__ import annotations

import argparse
import pathlib
import sys
import xml.etree.ElementTree as ET

NS = "{http://www.w3.org/2000/svg}"

# 밝기가 이 아래면 '주인공' 이라 꽉 찬 흰색이 된다. OLO 쪽 FIGURE_BELOW.
FIGURE_BELOW = 0.62

# 바탕 노릇을 하는 면이 얼마나 비치나. OLO 쪽 GROUND_ALPHA.
GROUND_ALPHA = 0.55

# 어느 그림을 어느 종류에 쓰나.
#
# 색(hue)은 OLO 의 tiles 표에서 그대로 가져오므로 여기서 정하지 않는다. 여기서
# 정하는 것은 **글리프** 뿐이다. 'attachment' 가 상자(045)가 아니라 클립(032)인
# 까닭은, 영상에 붙은 첨부는 압축 파일이 아니라 말 그대로 '붙어 있는 것' 이기
# 때문이다 — 색은 archive 오커를 그대로 타므로, COMIC 이 archive 색에 다른
# 글리프를 얹은 것과 같은 수다.
GLYPHS = {
    "video": "099.동영상",
    "audio": "039.사운드",
    "document": "001.문서,글",
    "image": "100.카메라,사진촬영",
    "chapters": "120.시간,기록",
    "attachment": "032.첨부",
    "other": "001.문서,글",
}


def channels(colour: str) -> tuple[int, int, int]:
    text = colour.lstrip("#")
    if len(text) == 3:
        text = "".join(ch * 2 for ch in text)
    if len(text) == 8:          # #AARRGGBB 가 아니라 #RRGGBBAA 로 적힌 것
        text = text[:6]
    if len(text) != 6:
        raise SystemExit(f"알 수 없는 색: {colour}")
    return int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16)


def lightness(colour: str) -> float:
    red, green, blue = channels(colour)
    return (0.299 * red + 0.587 * green + 0.114 * blue) / 255


WHITE = {"white", "#fff", "#ffffff"}


def is_white(fill: str) -> bool:
    return (fill or "").strip().lower() in WHITE


def opacity_of(fill: str, *, inverted: bool, alone: bool) -> float:
    """그림의 한 면이 꽉 찬 흰색이 되나, 반투명한 바탕이 되나.

    바탕은 OLO 의 밝기 잣대(FIGURE_BELOW)다. 거기에 두 가지를 덧붙였는데,
    둘 다 짐작이 아니라 그림첩을 재어 보고 나온 것이다.

    **하나, 면이 하나뿐인 그림은 그 면이 주인공이다.** 가릴 바탕이 없으니
    밝기를 볼 까닭도 없다. 클립(032.첨부)이 밝은 회색 한 면으로만 그려져
    있어, 밝기만 보면 통째로 55% 가 되어 **클립이 흐릿하게 사라졌다.**

    **둘, 흰색 면이 있는 그림은 뒤집는다.** 그런 그림은 어두운 덩어리에서
    자국을 파낸 꼴이라, 밝기 잣대가 정확히 거꾸로 읽는다 — OLO 도 같은
    까닭으로 `INVERTED` 를 두었다. 손으로 적는 대신 '흰색 면이 있나' 로
    가려낸다. 그림첩을 다 재어 보니 **OLO 가 INVERTED 로 꼽은 078.개발,코딩
    에는 흰색 면이 있고, 꼽지 않은 타일 그림에는 하나도 없다.** (072.챗봇 ·
    095.메모리카드 는 흰색 대신 옅은 색으로 자국을 그려 이 잣대에 안 걸린다 —
    우리가 쓰지 않는 그림이고, 걸러 내지 못하는 경우가 있다는 뜻으로 적어 둔다.)

    시계(120.시간,기록)가 바로 이 꼴이다. 뒤집지 않으면 원반도 바늘도 꽉 찬
    흰색이 되어 **바늘 없는 흰 동그라미** 가 나온다. 실제로 그렇게 나왔다.
    """
    if alone:
        return 1.0
    if inverted:
        return 1.0 if is_white(fill) else GROUND_ALPHA
    return 1.0 if lightness(fill) < FIGURE_BELOW else GROUND_ALPHA


def read_paths(path: pathlib.Path) -> list[dict]:
    """그림 하나에서 길(path)들을 차례대로 뽑는다.

    `<defs>` 안쪽은 건너뛴다. 거기 든 것은 그려지는 모양이 아니라 잘라 내는
    틀(clipPath)이라, 세어 넣으면 '면이 하나뿐인가' 를 잘못 센다.
    """
    root = ET.parse(path).getroot()
    inside_defs = {id(node) for defs in root.iter(f"{NS}defs") for node in defs.iter()}

    drawn = [
        element
        for element in root.iter(f"{NS}path")
        if id(element) not in inside_defs
        and element.get("d")
        and (element.get("fill") or "#000000") != "none"
    ]
    if not drawn:
        raise SystemExit(f"{path.name} 에서 길을 하나도 못 찾았습니다.")

    inverted = any(is_white(element.get("fill", "")) for element in drawn)
    alone = len(drawn) == 1

    out: list[dict] = []
    for element in drawn:
        entry = {
            "d": " ".join(element.get("d").split()),
            "o": opacity_of(element.get("fill", "#000000"), inverted=inverted, alone=alone),
        }
        if element.get("fill-rule") == "evenodd":
            entry["e"] = True
        out.append(entry)
    return out


def render(glyphs: dict[str, list[dict]], source: str) -> str:
    lines = [
        "// OLO 세계관의 타일 글리프. **손으로 고치지 않는다** —",
        "// `python3 web/tools/tiles.py --olo <OLO-Design 경로>` 가 만든다.",
        "//",
        f"// 바탕: {source}",
        "//",
        "// 흰색 두 톤인 까닭은 OLO 의 못 때문이다. 타일의 **색은 종류가 정하고**,",
        "// 글리프는 어느 종류에서나 흰색이다 — 그래야 아홉 가지 색이 글리프를 읽기",
        "// 전에 먼저 눈에 들어온다. 안드로이드 쪽은 이것을 `tint = Unspecified` 로",
        "// 그린다. 반투명한 쪽(55%)은 바탕 노릇을 하는 면이다.",
        "",
        "export const TILE_GLYPHS = {",
    ]
    for name, paths in glyphs.items():
        lines.append(f"  {name}: [")
        for entry in paths:
            bits = [f"d: {entry['d']!r}"]
            if entry["o"] != 1.0:
                bits.append(f"o: {entry['o']}")
            if entry.get("e"):
                bits.append("e: true")
            lines.append("    { " + ", ".join(bits) + " },")
        lines.append("  ],")
    lines.append("};")
    lines.append("")
    return "\n".join(lines).replace("'", "'")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--olo", required=True, help="OLO-Design 저장소를 받아 둔 자리")
    parser.add_argument(
        "--out",
        default=str(pathlib.Path(__file__).resolve().parents[1] / "src/tiles.js"),
    )
    args = parser.parse_args()

    svg = pathlib.Path(args.olo) / "icons/svg"
    if not svg.is_dir():
        raise SystemExit(f"{svg} 가 없습니다. OLO-Design 을 먼저 받아 주세요.")

    glyphs = {name: read_paths(svg / f"{stem}.svg") for name, stem in GLYPHS.items()}
    text = render(glyphs, "kgcaudit/OLO-Design icons/svg")
    pathlib.Path(args.out).write_text(text, encoding="utf-8")
    total = sum(len(paths) for paths in glyphs.values())
    print(f"{args.out} — 글리프 {len(glyphs)}가지, 길 {total}개", file=sys.stderr)


if __name__ == "__main__":
    main()
