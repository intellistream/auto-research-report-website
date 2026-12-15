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
        assert len([x for x in doc.namelist() if re.fullmatch(r"ppt/slides/slide\d+.xml", x)]) == 16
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
        for i in range(1, 17):
            slide = doc.read(f"ppt/slides/slide{i}.xml").decode()
            assert "a:tbl" in slide and f"{i} / 16" in slide
            assert "未视觉复核" in doc.read(f"ppt/notesSlides/notesSlide{i}.xml").decode()
    assert not list(tmp_path.iterdir())


def test_overflow():
    source = "\n".join(
        f"## 研究章节 {i}\n"
        + "\n".join(
            f"在模型、负载与 SLO 固定条件下，实验结果 {n} 的吞吐提高 3.7×，需要回查对照条件。[材料:长稿 p.123]\n"
            * 3
            for n in range(9)
        )
        for i in range(14)
    )
    assert len(source) > 19000
    pages = slides.plan(source)
    assert 12 <= len(pages) <= 16
    assert all(p.claim.strip() and len(p.bullets) <= 3 for p in pages)
    assert slides.generate(source).startswith(b"PK")
    assert len(slides.plan("字" * 20000)) <= 16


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
    assert body == ["甲" * length]
    assert "材料1 · ABC" in notes
    assert cell == "材料1 p.12"


def test_same_page_distinct_sources():
    ((body, cell, notes),) = exported_pages("对比结果[材料:甲&A p.12][材料:乙<B p.12]")
    assert body == ["对比结果"]
    assert cell == "材料1 p.12 · 材料2 p.12"
    assert "材料1 · 甲&A" in notes and "材料2 · 乙<B" in notes


def test_only_sources_used_on_each_slide():
    source = (
        "## 第一章\n"
        + "甲" * 210
        + "[材料:A p.123]\n## 第二章\n"
        + "乙" * 220
        + "[材料:B p.9]\n## 第三章\n"
        + "丙" * 230
        + "[材料:A p.1234]"
    )
    pages = list(exported_pages(source))
    assert len(pages) >= 3
    seen = []
    for body, cell, notes in pages:
        refs = [line.removeprefix("原页 · ") for line in notes if line.startswith("原页 · ")]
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
    ((body, cell, notes),) = exported_pages(
        "实验结果\n" + "\n".join(f"[材料:A p.{n}]" for n in numbers)
    )
    expected = [f"材料1 p.{n}" for n in numbers]
    assert body == ["实验结果"]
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


def test_markdown_table_rows_keep_headers_and_clean_markup():
    source = """# 精读报告
## 实验对照
| 模型 | 基线 | 性能与条件 |
|---|:---:|---:|
| **Yi-34B** | `vLLM` | 同负载容量 3.7× [材料:论文 A p.123] |
| Mistral | Orca | 固定 SLO 与预算 |
[sid]
### 结论
- **保持比较条件**，未视觉复核。[材料:论文 A p.1234]
```research
{"claims": [broken appendix
"""
    pages = slides.plan(source)
    assert 1 <= len(pages) <= 16
    body, cell, notes = next(exported_pages(source))
    assert "模型：Yi-34B；基线：vLLM；性能与条件：同负载容量 3.7×" in body
    assert cell == "材料1 p.123"
    assert "材料1 · 论文 A" in notes
    for p in pages:
        assert not re.search(
            r"\*\*|`|\|---|\[sid\]|claims|broken appendix|^#",
            "\n".join([p.title, p.claim, *p.bullets, p.notes]),
        )


@pytest.mark.parametrize("source", ["", "### 标题\n[sid]\n|---|---|\n123", "[材料:A p.123]"])
def test_rejects_empty_or_reference_only_slides(source):
    with pytest.raises(ValueError, match="empty_slides"):
        slides.plan(source)


def test_detail_and_full_page_ranges_remain_in_notes():
    detail = "条件" * 300 + "特有的完整尾句。"
    (p,) = slides.plan(detail + " [材料:资料 p.123-1234]")
    assert "特有的完整尾句" in p.notes
    assert p.citations[0].locator == "p.123-1234"
    assert "原页 · 材料1 p.123-1234" in p.speaker_notes()
    assert slides.width(p.claim) <= 176


def test_heading_citation_is_preserved_with_the_chapter():
    (p,) = slides.plan("### 条件与结果 [材料:论文甲 p.1234]\n保持模型与基线相同。")
    assert p.title == "条件与结果"
    assert "材料1 · 论文甲" in p.speaker_notes()
    assert "原页 · 材料1 p.1234" in p.speaker_notes()


def test_data_overview_prefers_measurements_to_generic_performance_prose():
    source = (
        "## 性能指标\n吞吐与尾延迟是不同的指标。\n"
        + "\n".join(f"## 章节 {n}\n机制与条件需要回查。" for n in range(8))
        + "\n## 核心发现\n相同模型、负载与 SLO 下，容量 3.7× [材料:论文 p.123]"
    )
    data = next(p for p in slides.plan(source) if p.title == "关键数据与实验对照")
    assert "3.7×" in data.claim
    assert "容量 3.7×" in data.notes
