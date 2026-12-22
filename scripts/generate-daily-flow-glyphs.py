"""One-time reviewed asset generation; normal validation never loads a font."""

import argparse
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server/src"))
from research_workbench.daily_flow_pixels import ADVANCES, PROFILE


def render_proofs(directory, font):
    import xml.etree.ElementTree as ET

    import resvg_py
    from research_workbench.daily_bundle_verify import SLOTS, SVG, diagram_rows

    if resvg_py.__version__ != PROFILE["version"]:
        raise ValueError("proof renderer version is not approved")
    directory.mkdir(parents=True, exist_ok=True)
    cases = {}
    for name in ("multi", "compact"):
        numbers = {stage: [] for stage in SLOTS}
        numbers["startup"] = ["A" + str(i) for i in range(1, 13 if name == "multi" else 121)]
        numbers["decode"] = ["V" + str(i) for i in range(1, 37 if name == "multi" else 81)]
        if name == "multi":
            numbers["scheduling"] = numbers["decode"][12:24]
            numbers["speculative"] = numbers["decode"][24:]
            numbers["decode"] = numbers["decode"][:12]
        root = ET.fromstring(
            (
                Path(__file__).resolve().parents[1]
                / "server/src/research_workbench/daily_flow_master.svg"
            ).read_bytes()
        )
        for stage, (x, ys, _) in SLOTS.items():
            node = root.find(f".//*[@id='ids-{stage}']")
            for row, y in zip(diagram_rows(numbers[stage], stage), ys):
                ET.SubElement(node, SVG + "tspan", {"x": str(x), "y": str(y)}).text = "  ".join(row)
        svg = directory / (name + ".svg")
        svg.write_bytes(ET.tostring(root, encoding="utf-8"))
        (directory / (name + ".numbers.json")).write_text(json.dumps(numbers, indent=2) + "\n")
        png = directory / (name + ".png")
        png.write_bytes(
            resvg_py.svg_to_bytes(
                svg_path=str(svg),
                font_files=[str(font)],
                skip_system_fonts=True,
                sans_serif_family=PROFILE["sans_serif_family"],
            )
        )
        cases[name] = {
            suffix: hashlib.sha256((directory / (name + suffix)).read_bytes()).hexdigest()
            for suffix in (".svg", ".png", ".numbers.json")
        }
    (directory / "profile.json").write_text(
        json.dumps({"rendering": PROFILE, "cases": cases}, indent=2) + "\n"
    )


def main():
    from PIL import Image, ImageDraw, ImageFont

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "font", type=Path, help="Explicit approved font; never auto-discover system fonts"
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().parents[1]
        / "server/src/research_workbench/daily_flow_glyphs.json",
    )
    parser.add_argument(
        "--proof-directory",
        type=Path,
        help="Optional frozen real-renderer positives; generation only",
    )
    args = parser.parse_args()
    digest = hashlib.sha256(args.font.read_bytes()).hexdigest()
    if digest != PROFILE["fonts"][0]["sha256"]:
        raise ValueError("font fingerprint is not approved")
    font = ImageFont.truetype(str(args.font), 40, index=1)
    if font.getname() != ("Heiti SC", "Light"):
        raise ValueError("font face does not match the approved profile")
    glyphs = {}
    for char, advance in ADVANCES.items():
        if char == " ":
            continue
        if font.getlength(char) != advance:
            raise ValueError("font advances differ from the approved geometry")
        image = Image.new("L", (advance, 50))
        ImageDraw.Draw(image).text((0, 42), char, font=font, fill=255, anchor="ls")
        rows = []
        for y in range(50):
            rows.append(sum((1 << x) for x in range(advance) if image.getpixel((x, y)) >= 48))
        glyphs[char] = {"advance": advance, "rows": rows}
    args.output.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "fontSha256": digest,
                "family": PROFILE["sans_serif_family"],
                "size": 40,
                "baseline": 42,
                "height": 50,
                "glyphs": glyphs,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    if args.proof_directory:
        render_proofs(args.proof_directory, args.font)


if __name__ == "__main__":
    main()
