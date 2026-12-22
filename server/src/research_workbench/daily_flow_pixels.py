"""Portable geometric ink checks for the approved fixed SVG renderer profile.

Advance widths below are the approved Heiti SC Light face at 40px, bound to its
font digest. No runtime system fonts, rasterizer or platform pixel equality.
"""

import io
import re

from .daily_report_contract import require

PROFILE = {
    "schema_version": "daily-diagram-render/1",
    "renderer": "resvg-py",
    "version": "0.5.0",
    "canvas": [2200, 2100],
    "fonts": [
        {
            "name": "msyh.ttc",
            "sha256": "c2ce69631a8100d77e8174da0f719ceff8c6196b9b2abba35e8feb4114138cc5",
        }
    ],
    "sans_serif_family": "Heiti SC",
    "skip_system_fonts": True,
}
ADVANCES = {**dict.fromkeys("0123456789", 22), "A": 30, "V": 28, "P": 24, " ": 10, "–": 20}


def verify_pixels(raw, svg, slots):
    from PIL import Image, ImageChops

    try:
        with Image.open(io.BytesIO(raw)) as image:
            require(
                image.format == "PNG" and image.size == (2200, 2100) and image.n_frames == 1,
                "flow.png",
                "须为完整单帧 2200x2100 PNG",
            )
            image.verify()
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            rgba = image.convert("RGBA")
            require(rgba.getchannel("A").getextrema()[1] > 0, "flow.png", "全透明流程图")
            image = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert(
                "RGB"
            )
    except (OSError, SyntaxError, Image.DecompressionBombError) as error:
        raise ValueError("flow.png: 无效或截断 PNG") from error
    ink = image.convert("L").point(lambda p: 255 if p < 140 else 0)
    require(ink.histogram()[255] >= 10000, "flow.png", "缺少基本底图/文案密度")
    red, green, blue = image.split()
    blue_ink = ImageChops.multiply(
        ImageChops.subtract(blue, red).point(lambda p: 255 if p > 20 else 0),
        ImageChops.subtract(green, red).point(lambda p: 255 if p > 10 else 0),
    )
    blue_ink = ImageChops.multiply(
        blue_ink, ImageChops.subtract(blue, green).point(lambda p: 255 if p > 10 else 0)
    )

    def amount(mask, box):
        return mask.crop(tuple(map(int, box))).histogram()[255]

    # Every fixed title must have real dark ink in its own region, in addition
    # to global density. The SVG has already matched the controlled master.
    for node in svg.findall(
        ".//{http://www.w3.org/2000/svg}g[@id='fixed-text']/{http://www.w3.org/2000/svg}text"
    ):
        size = {"title": 48, "branch-title": 44}.get(node.get("class"), 42)
        x, y = float(node.get("x")), float(node.get("y"))
        width = sum(size if ord(c) > 127 else size * 0.66 for c in node.text or "") + 24
        require(
            amount(ink, (x - width / 2, y - size, x + width / 2, y + 8)) >= 30,
            "flow.png",
            "缺少固定阶段标题墨迹",
        )
    for stage, (x, ys, width) in slots.items():
        node = svg.find(f".//*[@id='ids-{stage}']")
        rows = {int(child.get("y")): child.text for child in node}
        for y in ys:
            text = rows.get(y, "")
            region = (x - width / 2, y - 42, x + width / 2, y + 8)
            if not text:
                require(amount(blue_ink, region) == 0, "flow.png." + stage, "空编号槽存在残留墨迹")
                continue

            def length(value):
                return sum(ADVANCES[c] for c in value)

            start = x - length(text) / 2
            expected_ink = 0
            for token in re.finditer(r"[AVP][1-9][0-9]*", text):
                left = start + length(text[: token.start()])
                right = start + length(text[: token.end()])
                require(
                    amount(blue_ink, (left, y - 42, right, y + 8)) >= 30
                    and amount(blue_ink, (left + (right - left) * 2 / 3, y - 42, right, y + 8))
                    >= 12,
                    "flow.png." + stage,
                    "缺少独立编号字迹 " + token.group(),
                )
                expected_ink += 30
            require(amount(blue_ink, region) >= expected_ink, "flow.png." + stage, "编号槽墨迹不足")
    return image
