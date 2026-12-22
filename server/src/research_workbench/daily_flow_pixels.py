"""Portable geometric ink checks for the approved fixed SVG renderer profile.

Advance widths below are the approved Heiti SC Light face at 40px, bound to its
font digest. No runtime system fonts, rasterizer or platform pixel equality.
"""

import io
import json
import re
from functools import lru_cache
from pathlib import Path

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


def normalized_glyph(mask):
    from PIL import Image

    bounds = mask.getbbox()
    require(bounds is not None, "flow.png", "空编号字符")
    shape = (
        mask.crop(bounds)
        .resize((20, 32), Image.Resampling.BILINEAR)
        .point(lambda p: 255 if p >= 96 else 0)
    )
    return shape, bounds[2] - bounds[0], bounds[3] - bounds[1]


@lru_cache(maxsize=1)
def glyph_templates():
    from PIL import Image

    data = json.loads(
        Path(__file__).with_name("daily_flow_glyphs.json").read_text(encoding="utf-8")
    )
    require(
        data["schemaVersion"] == 1
        and data["fontSha256"] == PROFILE["fonts"][0]["sha256"]
        and data["family"] == PROFILE["sans_serif_family"]
        and data["size"] == 40
        and data["height"] == 50
        and data["baseline"] == 42
        and set(data["glyphs"]) == set(ADVANCES) - {" "},
        "flow glyphs",
        "字形资源与批准配置不一致",
    )
    result = {}
    for char, glyph in data["glyphs"].items():
        advance = ADVANCES[char]
        require(
            glyph["advance"] == advance and len(glyph["rows"]) == 50,
            "flow glyphs",
            "字形度量不一致",
        )
        mask = Image.frombytes(
            "L",
            (advance, 50),
            bytes(255 if row & (1 << x) else 0 for row in glyph["rows"] for x in range(advance)),
        )
        result[char] = normalized_glyph(mask)
    return result


def glyph_scores(mask):
    from PIL import ImageChops

    shape, width, height = normalized_glyph(mask)
    ink = shape.histogram()[255]
    scores = {}
    for char, (reference, _, _) in glyph_templates().items():
        overlap = ImageChops.multiply(shape, reference).histogram()[255]
        scores[char] = 2 * overlap / (ink + reference.histogram()[255])
    return scores, width, height


def verify_glyph(mask, expected, location):
    scores, width, height = glyph_scores(mask)
    _, ref_width, ref_height = glyph_templates()[expected]
    alternatives = max(score for char, score in scores.items() if char != expected)
    require(
        abs(width - ref_width) <= 3
        and abs(height - ref_height) <= 3
        and scores[expected] >= 0.72
        and scores[expected] >= alternatives + 0.04,
        location,
        f"字形不匹配：期望 {expected}，最相近 {max(scores, key=scores.get)}",
    )


def verify_row_glyphs(mask, text, location):
    # Segment real columns to avoid accumulating rounded font-advance errors.
    spans = []
    for column, occupied in enumerate(mask.getprojection()[0]):
        if occupied:
            if spans and spans[-1][1] == column:
                spans[-1][1] += 1
            else:
                spans.append([column, column + 1])
    expected = [
        (char, token.group())
        for token in re.finditer(r"[AVP][1-9][0-9]*|–", text)
        for char in token.group()
    ]
    require(len(spans) == len(expected), location, "编号字形数量或间隔不一致")
    require(
        spans and abs((spans[0][0] + spans[-1][1]) / 2 - mask.width / 2) <= 12,
        location,
        "编号行偏离固定居中槽位",
    )
    for (left, right), (char, label) in zip(spans, expected):
        verify_glyph(mask.crop((left, 0, right, mask.height)), char, location + "." + label)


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
    gray = image.convert("L")
    ink = gray.point(lambda p: 255 if p < 140 else 0)
    light = gray.point(lambda p: 255 if p >= 230 else 0)
    total = image.width * image.height
    require(
        light.histogram()[255] >= total * 0.95 and 10000 <= ink.histogram()[255] <= total * 0.04,
        "flow.png",
        "浅色底图占比或文案对比度异常",
    )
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
        region = (x - width / 2, y - size, x + width / 2, y + 8)
        area = (int(region[2]) - int(region[0])) * (int(region[3]) - int(region[1]))
        require(
            amount(light, region) >= area * 0.6 and amount(ink, region) <= area * 0.35,
            "flow.png",
            "阶段标题缺少清晰浅底深字对比",
        )
    frames = gray.point(lambda p: 255 if 160 <= p <= 225 else 0)
    for node in svg.findall(
        ".//{http://www.w3.org/2000/svg}g[@id='fixed-nodes']/{http://www.w3.org/2000/svg}rect"
    ):
        x, y, width, height = (int(node.get(key)) for key in ("x", "y", "width", "height"))
        bands = (
            (x + 25, y - 2, x + width - 25, y + 3),
            (x + 25, y + height - 2, x + width - 25, y + height + 3),
            (x - 2, y + 25, x + 3, y + height - 25),
            (x + width - 2, y + 25, x + width + 3, y + height - 25),
        )
        for region in bands:
            area = (region[2] - region[0]) * (region[3] - region[1])
            require(amount(frames, region) >= area * 0.15, "flow.png", "固定阶段框线分布异常")
    for stage, (x, ys, width) in slots.items():
        node = svg.find(f".//*[@id='ids-{stage}']")
        rows = {int(child.get("y")): child.text for child in node}
        for y in ys:
            text = rows.get(y, "")
            region = (x - width / 2, y - 42, x + width / 2, y + 8)
            if not text:
                require(amount(blue_ink, region) == 0, "flow.png." + stage, "空编号槽存在残留墨迹")
                continue

            verify_row_glyphs(blue_ink.crop(tuple(map(int, region))), text, "flow.png." + stage)
    return image
