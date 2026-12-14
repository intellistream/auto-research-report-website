import io
import posixpath
import re
import runpy
import zipfile
from pathlib import Path
from types import SimpleNamespace
from xml.etree import ElementTree as ET

import pytest

# Load the same independent script the renderer starts with -I -S. Importing
# the server package first would require the POSIX database lock on Windows.
slides = SimpleNamespace(
    **runpy.run_path(
        str(
            Path(__file__).resolve().parents[1]
            / "src/research_workbench/agent_skills/slide_export.py"
        )
    )
)


def test_package(tmp_path, monkeypatch):
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    monkeypatch.setenv("TEMP", str(tmp_path))
    source = "\n".join(
        f"## 研究结果 {i}\n同模型与基线下，容量 3.7× [材料:A p.12]\n限制 & 反证 < 预期"
        for i in range(14)
    )
    data = slides.generate(source)
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        assert doc.testzip() is None
        assert b"theme2.xml" in doc.read("ppt/notesMasters/_rels/notesMaster1.xml.rels")
        assert b"theme1.xml" in doc.read("ppt/slideMasters/_rels/slideMaster1.xml.rels")
        assert len([x for x in doc.namelist() if re.fullmatch(r"ppt/slides/slide\d+.xml", x)]) == 14
        for name in doc.namelist():
            assert "vba" not in name.lower()
            raw = doc.read(name)
            root = ET.fromstring(raw)
            if name.endswith(".rels"):
                for link in root:
                    assert "TargetMode" not in link.attrib
                    target = link.attrib["Target"]
                    assert ":" not in target
                    assert (
                        posixpath.normpath(
                            posixpath.join(posixpath.dirname(posixpath.dirname(name)), target)
                        )
                        in doc.namelist()
                    )
        for i in range(1, 15):
            slide = doc.read(f"ppt/slides/slide{i}.xml").decode()
            assert (
                "研究结果" in slide
                and "a:tbl" in slide
                and f"{i} / 14" in slide
                and "p.12" in slide
            )
            assert "未视觉复核" in doc.read(f"ppt/notesSlides/notesSlide{i}.xml").decode()
    assert not list(tmp_path.iterdir())


def test_overflow():
    pages = slides.plan("长文" * 1100)
    assert len(pages) > 1 and all(len(p.bullets) <= 6 for p in pages)
    with pytest.raises(ValueError):
        slides.generate("字" * 20000)


def exported_pages(source):
    with zipfile.ZipFile(io.BytesIO(slides.generate(source))) as doc:
        count = sum(bool(re.fullmatch(r"ppt/slides/slide\d+\.xml", n)) for n in doc.namelist())
        for number in range(1, count + 1):
            slide = ET.fromstring(doc.read(f"ppt/slides/slide{number}.xml"))
            notes = ET.fromstring(doc.read(f"ppt/notesSlides/notesSlide{number}.xml"))
            body = slide.findall(f".//{{{slides.P}}}sp")[1]
            cell = slide.findall(f".//{{{slides.A}}}tc")[1]

            def runs(node):
                return [v.text for v in node.iter(f"{{{slides.A}}}t")]

            assert runs(cell)[0] == "原页"
            yield runs(body), runs(cell)[1], runs(notes)


@pytest.mark.parametrize("length", range(21, 29))
def test_wrap_preserves_source(length):
    ((body, cell, notes),) = exported_pages("甲" * length + " [材料:ABC p.12]")
    assert sum("[材料1 p.12]" in line for line in body) == 1
    assert "材料1 · ABC" in notes
    assert cell == "材料1 p.12"


def test_same_page_distinct_sources():
    ((body, cell, notes),) = exported_pages("[材料:甲&A p.12][材料:乙<B p.12]")
    assert "".join(body) == "[材料1 p.12][材料2 p.12]"
    assert cell == "材料1 p.12 · 材料2 p.12"
    assert "材料1 · 甲&A" in notes and "材料2 · 乙<B" in notes


def test_only_sources_used_on_each_slide():
    source = (
        "甲" * 210 + "[材料:A p.123]" + "乙" * 220 + "[材料:B p.9]" + "丙" * 230 + "[材料:A p.1234]"
    )
    pages = list(exported_pages(source))
    assert len(pages) >= 3
    seen = []
    for body, cell, notes in pages:
        refs = [ref for line in body for ref in re.findall(r"\[(材料\d+ p\.\d+)\]", line)]
        seen.extend(refs)
        assert cell == (" · ".join(refs) or "页码待核对")
        for n, name in enumerate(("A", "B"), 1):
            assert (f"材料{n} · {name}" in notes) == any(
                ref.startswith(f"材料{n} ") for ref in refs
            )
    assert seen == ["材料1 p.123", "材料2 p.9", "材料1 p.1234"]


@pytest.mark.parametrize(
    "numbers",
    [
        [11, 12, 13, 14, 123, 16],
        [98, 99, 100, 101, 999, 1000, 1234],
        [99, 123, 4567],
        [1111, 2222, 3333],
    ],
)
def test_page_cell_never_truncates_numbers(numbers):
    ((body, cell, notes),) = exported_pages("\n".join(f"[材料:A p.{n}]" for n in numbers))
    expected = [f"材料1 p.{n}" for n in numbers]
    assert body == [f"[{ref}]" for ref in expected]
    assert "材料1 · A" in notes
    assert [line for line in notes if line.startswith("原页 · ")] == [
        f"原页 · {ref}" for ref in expected
    ]
    assert len(cell) <= 32
    visible = cell.split(" …")[0].split(" · ")
    assert visible == expected[: len(visible)]
    assert cell == " · ".join(visible) + (
        f" … 等 {len(expected) - len(visible)} 处见备注" if len(visible) < len(expected) else ""
    )
