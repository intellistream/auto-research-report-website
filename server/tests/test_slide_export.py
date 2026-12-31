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
            cell = slide.findall(f".//{{{slides.A}}}tc")[-1]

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
    assert slides.width(p.claim) <= slides.BODY_WIDTH
    assert p.claim.startswith("条件" * 20) and p.claim.endswith("…")
    assert "见演讲者备注" not in p.claim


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


@pytest.mark.parametrize(
    "value",
    [
        "实验条件 1 < batch < 8 且吞吐 > 10，收益 2 * 3 = 6。",
        "约束 1 <= batch <= 8 且吞吐 >= 10，收益 2*3=6。",
        "约束 1<batch<8，吞吐>10，乘积 a*b*c 与 2**3**4 保持不变。",
        "收益 2 *3 + 4* 5 = 26，乘积 2 **3** 4 保持不变。",
        "输入 1<batch 且 throughput>10",
        "条件 x<y && z>0",
        "条件 x<y 且 z>0",
        "条件 x<i && z>0",
        "条件 x<var 且 z>0",
        "> 10",
        ">= 10",
        "< 8",
        "<= 8",
    ],
)
def test_math_conditions_are_identical_in_body_and_notes(value):
    ((body, _, notes),) = exported_pages("## 实验条件\n" + value)
    assert body == [value]
    assert notes[0] == value


def test_actual_html_emphasis_and_code_are_cleaned_without_changing_math():
    source = (
        '<span class="condition">**条件**</span>：__吞吐__与*收益*；`2 * 3 < 8` 和 `__init__`。'
    )
    expected = "条件：吞吐与收益；2 * 3 < 8 和 __init__。"
    ((body, _, notes),) = exported_pages(source)
    assert body == [expected]
    assert notes[0] == expected


@pytest.mark.parametrize(
    "marked",
    [
        "<b>完整条件</b><br/>",
        '<SPAN class="condition" data-label="中文">完整条件</SPAN>',
        "<span title='固定 > 0'>完整条件</span>",
        '<span hidden="hidden" data-count=3>完整条件</span>',
    ],
)
def test_known_html_tags_with_legal_attributes_are_cleaned(marked):
    expected = "完整条件"
    ((body, _, notes),) = exported_pages(marked)
    assert body == [expected] and notes[0] == expected


@pytest.mark.parametrize(
    "value",
    [
        "条件 0<i and var>1",
        "条件 0<var and i>1",
        "条件 0<i or x>1",
        "0<i and var>1",
        "0<a and b>1",
        "0<p or q>1",
        "0<u and v>1",
        "0<b given x>1",
        "0<i>1",
        "0<i data-count=3>1",
        '0<a href="example.org">1',
        "0</i>1",
        "正文 <span hidden data-count=3>完整条件</span>",
        "正文 <span class=x>未闭合",
        "正文 <br and x> 保留",
        "正文 <hr data-count=3> 保留",
        "正文 <img and x> 保留",
        "正文 <img src=x hidden> 保留",
        "正文 <img> 保留",
        "正文 <span/> 保留",
    ],
)
def test_unpaired_or_invalid_html_like_text_is_identical_in_body_and_notes(value):
    # Includes the standalone expression that used to fail export entirely.
    ((body, _, notes),) = exported_pages(value)
    assert body == [value]
    assert notes[0] == value


@pytest.mark.parametrize(
    "source,expected",
    [
        ('<a href="example.org">完整条件</a>', "完整条件"),
        ("<DIV class=x><b>固定</b>与<i>条件</i></DIV>", "固定与条件"),
        ("<b>外层<b>内层</b>结论</b>", "外层内层结论"),
        ("<b>完整`code`条件</b>", "完整code条件"),
        ("`<b>完整条件</b>`", "<b>完整条件</b>"),
        ("<b>未闭合<i>完整条件</i>", "<b>未闭合完整条件"),
        ("0<i and var>1；<i>完整条件</i>", "0<i and var>1；完整条件"),
        ("0<i `and var`>1</i>", "0<i and var>1</i>"),
        ("正文<br>条件<hr />完整", "正文条件完整"),
        ('正文<img src="example.org/a.png" alt=图像/>完整', "正文完整"),
    ],
)
def test_only_structurally_paired_tags_and_strict_void_elements_are_removed(source, expected):
    ((body, _, notes),) = exported_pages(source)
    assert body == [expected]
    assert notes[0] == expected


@pytest.mark.parametrize(
    "source,heading,expected",
    [
        (
            "## 条件A\n固定模型与实验条件\n## 条件B\n提高1%\n## 条件C\n下降2%",
            "条件A",
            ["固定模型与实验条件", "条件B：提高1%", "条件C：下降2%"],
        ),
        (
            "## 条件B\n提高1%\n## 条件C\n下降2%\n## 条件A\n固定模型与实验条件",
            "条件A",
            ["条件B：提高1%", "条件C：下降2%", "固定模型与实验条件"],
        ),
    ],
)
def test_merged_short_sections_keep_each_conditions_result(source, heading, expected):
    (page,) = slides.plan(source)
    assert page.title == heading
    ((body, _, notes),) = exported_pages(source)
    assert body == expected
    assert notes[: len(expected)] == expected
    assert f"章节：{heading}" in notes


@pytest.mark.parametrize("wide_table", [False, True])
def test_single_chapter_long_documents_skip_agenda_even_when_body_is_split(wide_table):
    source = "# 试验\n" + "中" * 4000
    if wide_table:
        source += "\n" + "\n".join(
            [
                "|" + "|".join(f"条件{n}" for n in range(12)) + "|",
                "|" + "---|" * 12,
                "|" + "固定模型与 SLO|" * 12,
                "保持实验负载相同，吞吐提高20%。",
            ]
        )
    pages = slides.plan(source)
    if wide_table:
        assert 4 <= len(pages) <= 16
    else:
        assert len(pages) == 1
    assert not any(p.title == "议程与核心发现" for p in pages)
    assert pages[0].title == "试验"
    assert pages[0].claim.startswith("中" * 50) and pages[0].claim.endswith("…")
    assert "见演讲者备注" not in pages[0].claim
    exported = list(exported_pages(source))
    assert len(exported) == len(pages)
    assert all(body != ["试验"] for body, _, _ in exported)
    assert any("中" * 4000 in notes for _, _, notes in exported)


def test_agenda_requires_distinct_chapters_and_ignores_synthetic_subdivisions():
    source = "\n".join("## 相同章节\n保持模型、负载与实验条件一致。" for _ in range(8))
    assert not any(p.title == "议程与核心发现" for p in slides.plan(source))
    agenda = next(
        p
        for p in slides.plan(source + "\n## 不同章节\n核对另一项实验结果。")
        if p.title == "议程与核心发现"
    )
    assert [agenda.claim, *agenda.bullets] == ["相同章节", "不同章节"]


@pytest.mark.parametrize(
    "fence,language",
    [
        ("```", "json"),
        ("```", "python"),
        ("```", ""),
        ("~~~", "json"),
        ("````", "research example"),
    ],
)
def test_closed_code_examples_never_drop_later_conclusions(fence, language):
    source = f"前文说明\n{fence}{language}\n{{}}\n{fence}\n## 核心结论\n提升 20% [材料:甲 p.123]"
    pages = list(exported_pages(source))
    assert any(body == ["提升 20%"] and cell == "材料1 p.123" for body, cell, _ in pages)
    conclusion = next(notes for body, _, notes in pages if body == ["提升 20%"])
    assert "提升 20%" in conclusion and "材料1 · 甲" in conclusion
    assert "原页 · 材料1 p.123" in conclusion
    assert not any("{}" in line for body, _, notes in pages for line in body + notes)


@pytest.mark.parametrize("ending", ["", "\n```", "\n```\n"])
def test_truncated_or_closed_machine_appendix_stays_opaque(ending):
    source = '正文结论 [材料:甲 p.123]\n```research extra appendix\n{"claims": [incomplete' + ending
    ((body, cell, notes),) = exported_pages(source)
    assert body == ["正文结论"] and cell == "材料1 p.123"
    assert not any("claims" in v or "incomplete" in v for v in notes)


@pytest.mark.parametrize(
    "prefix",
    [
        "# 试验 [材料:甲 p.123]\n## 条件",
        "## 结论\n[材料:甲 p.123]",
        "[材料:甲 p.123]\n# 试验\n## 条件",
        "# 试验 [材料:甲 p.123]\n## 条件 [材料:乙 p.1234]\n[材料:丙 p.12345]",
    ],
)
def test_leading_citations_cross_empty_headings_and_reach_body(prefix):
    ((body, cell, notes),) = exported_pages(prefix + "\n这里是正文")
    assert body == ["这里是正文"]
    assert "材料1 p.123" in cell
    assert "材料1 · 甲" in notes and "原页 · 材料1 p.123" in notes
    if "材料:乙" in prefix:
        assert "材料2 · 乙" in notes and "原页 · 材料2 p.1234" in notes
        assert "材料3 · 丙" in notes and "原页 · 材料3 p.12345" in notes


@pytest.mark.parametrize(
    "value", ["a" * 2000, "https://example.org/experiments/" + "segment" * 300]
)
def test_unbroken_tokens_have_readable_prefixes_and_complete_notes(value):
    ((body, _, notes),) = exported_pages(value)
    assert len(body[0]) > 100 and body[0].endswith("…")
    assert body[0].startswith(value[:60])
    assert notes[0] == value


def test_mixed_content_never_splits_a_label_or_url_into_a_shell_page():
    table = "\n".join(
        [
            "|" + "|".join(f"条件{n}" for n in range(12)) + "|",
            "|" + "---|" * 12,
            "|" + "固定模型与 SLO|" * 12,
        ]
    )
    url = "https://example.org/experiments/" + "segment" * 300
    source = "\n".join(
        [
            "# 混合样本",
            "## 数据表",
            table,
            "## 嵌套列表",
            "- 外层",
            "  - 内层实验条件相同",
            "## 长段落",
            "中" * 4000,
            "## 单独网址",
            url,
            "## 核心结论",
            "提升 20% [材料:甲 p.123]",
        ]
    )
    pages = list(exported_pages(source))
    for body, _, _ in pages:
        assert body not in (["外层"], ["内层"], ["…"], ["https:…"])
        assert any(
            len(re.findall(r"[^\W_]", value)) >= 4 and not value.startswith("https://")
            for value in body
        )
    notes = [v for _, _, notes in pages for v in notes]
    assert "单独网址：" + url in notes and "中" * 4000 in notes
    assert all(any(f"条件{n}" in v for v in notes) for n in range(12))
    assert "原页 · 材料1 p.123" in notes


@pytest.mark.parametrize("token", ["[sid]", "[ SID ]", "[\tSiD\t]", "[\u00a0sid\u3000]"])
def test_horizontal_space_placeholders_are_removed_from_body_and_notes(token):
    ((body, _, notes),) = exported_pages(f"正文 {token} [sid] **")
    assert body == ["正文"] and notes[0] == "正文"
    assert not any(re.search(r"sid|\*\*", v, re.I) for v in body + notes)


@pytest.mark.parametrize("count", [12, 13, 16])
def test_five_part_outline_preserves_pages_and_material_anchors(count):
    lines, titles = [], []
    parts = iter(enumerate(slides.PAPER_PARTS, 1))
    for n in range(1, count + 1):
        if n in (1, 4, 6, 8, count - 1):
            index, part = next(parts)
            lines.append(f"## （{index}）{part}")
        sep = "｜|:：—-"[n % 6]
        ref = "[材料:a.pdf p.1]" if n % 2 else ""
        lines.extend([f"### 第 {n} 页{sep}观点{n}", f"- 对照场景{n} {ref}", "- 同硬件固定负载"])
        titles.append(f"{part} · 观点{n}")
    source = "\n".join(lines)
    assert [p.title for p in slides.plan(source)] == titles
    pages = list(exported_pages(source))
    assert len(pages) == count
    for n, (body, cell, notes) in enumerate(pages, 1):
        assert body == [f"对照场景{n}", "同硬件固定负载"]
        assert cell == ("材料1 p.1" if n % 2 else "页码待核对")
        assert ("原页 · 材料1 p.1" in notes) == bool(n % 2)
        assert ("页码待核对" in notes) == (n % 2 == 0)
        assert slides.PENDING in notes
        assert not re.search(r"第\s*\d+\s*页|[｜|]", "".join(notes + body))


def test_generic_summary_and_questions_do_not_promote_slide_numbers():
    source = "\n".join(
        f"### 第{i}页｜实验结论{i}\n固定负载吞吐提高 3.7× [材料:论文 p.37–38]" for i in range(1, 17)
    )
    pages = slides.plan(source)
    assert pages[-1].title == "总结与局限"
    for page in pages:
        assert all(ref.label == "材料1 p.37–38" for ref in page.citations)
        assert not re.search(r"第\d+页|｜", page.title + page.notes)
    question = "请说明第 3 页与 p.9 的实验区别。"
    ((body, cell, notes),) = exported_pages("## 出题\n" + question)
    assert body == [question] and question in notes
    assert cell == "页码待核对" and not any(v.startswith("原页 · ") for v in notes)


def test_reading_sections_split_real_content_only():
    lines = []
    for part in slides.PAPER_PARTS:
        lines.extend([f"## {part}", "仅有一项已知条件。"])
    assert [p.title for p in slides.plan("\n".join(lines))] == list(slides.PAPER_PARTS)
    lines[3] = "- 请求级调度没有工作流信息\n- 容器编排无法看到推理状态。"
    lines[5] = "\n".join(f"### 设计{n}\n真实机制{n} [材料:论文 p.{n}]" for n in range(1, 18))
    pages = slides.plan("\n".join(lines))
    assert len(pages) == 16
    assert pages[1].claim.endswith("工作流信息")
    assert pages[2].claim.startswith("容器编排")
    assert [ref.locator for p in pages for ref in p.citations] == [f"p.{n}" for n in range(1, 18)]


def test_setext_parts_preserve_sparse_outline_and_unpaged_material():
    source = "\n".join(
        f"{part}\n---\n### 第{i}页｜观察{i}\n- 模型负载不变\n- 缺失页码 [材料:a.pdf]"
        for i, part in enumerate(slides.PAPER_PARTS, 1)
    )
    pages = slides.plan(source)
    assert [p.title for p in pages] == [
        f"{part} · 观察{i}" for i, part in enumerate(slides.PAPER_PARTS, 1)
    ]
    assert all(not p.citations and "页码待核对" in p.speaker_notes() for p in pages)


def test_outline_heading_with_source_and_four_points():
    source = "### 第16页｜实验对照 [材料:论文 p.16]\n" + "\n".join(
        f"- 负载条件{i}" for i in range(4)
    )
    ((body, cell, notes),) = exported_pages(source)
    assert body == [f"负载条件{i}" for i in range(4)]
    assert cell == "材料1 p.16" and "原页 · 材料1 p.16" in notes
    assert "章节：实验对照" in notes


@pytest.mark.parametrize(
    "value",
    [
        "已有方案的适用前提是：只有在全部请求共享同一段上下文时，才能保证重算代价不超过给定上限。",
        "已有方案的适用前提是：如果请求之间存在高度复用，而显存不足以驻留全部状态，就需要跟踪程序级局部性。",
        "两类系统的共同缺口：请求级调度看不到复用，\n容器级调度不掌握状态，均缺少统一视图。",
        "评估结果分为两个方面：吞吐提升依赖同一硬件预算；端到端延迟仍需在相同负载下复测。",
    ],
)
def test_compact_paper_never_splits_a_paragraph(value):
    source = "\n".join(
        f"## {part}\n" + (value if i == 1 else "一条独立材料。")
        for i, part in enumerate(slides.PAPER_PARTS)
    )
    pages = list(exported_pages(source))
    assert len(pages) == 5
    body, cell, notes = pages[1]
    expected = value.replace("\n", " ")
    assert body == [expected] and notes[0] == expected
    assert cell == "页码待核对" and any("仅保留一页" in n for n in notes)


def test_independent_paper_entries_keep_local_sources():
    source = "\n".join(
        f"## {part}\n"
        + (
            "- 第一项独立约束 [材料:甲 p.5]\n- 第二项独立约束 [材料:乙 p.8]"
            if i == 1
            else "一条独立材料。"
        )
        for i, part in enumerate(slides.PAPER_PARTS)
    )
    pages = list(exported_pages(source))
    assert len(pages) == 6
    for n, ref in enumerate(["材料1 p.5", "材料2 p.8"], 1):
        body, cell, notes = pages[n]
        assert body == [notes[0]] and cell == ref
        assert [v for v in notes if v.startswith("原页 ·")] == ["原页 · " + ref]
        assert not any("仅保留一页" in v for v in notes)


@pytest.mark.parametrize("prefix", ["## 普通评审\n", "### 第3页｜实验条件\n- "])
@pytest.mark.parametrize("length", [10, 100])
def test_long_conditional_entries_are_excerpted_with_complete_notes(prefix, length):
    text = "固定负载下，" + "对照同一模型和硬件，" * length + "仅当预算相同时才有可比性。"
    source = prefix + text + " [材料:甲 p.18]"
    ((body, cell, notes),) = exported_pages(source)
    assert notes[0] == text and cell == "材料1 p.18"
    if length == 10:
        assert body == [text]
    else:
        assert len(body) == 1 and body[0].endswith("…")
        assert body[0].startswith("固定负载下，") and "见演讲者备注" not in body[0]
        assert slides.width(body[0]) <= slides.BODY_WIDTH
    conditions = slides.plan(source)[0].conditions
    assert conditions and conditions.startswith("固定负载下，") and conditions.endswith("…")
    assert "见演讲者备注" not in conditions and slides.width(conditions) <= 86


@pytest.mark.parametrize("outline", [False, True])
def test_five_parts_keep_comparisons_with_each_claim(outline):
    lines = []
    first = "模型甲仅在同预算 90%、批量 32 时吞吐为基线的 70.5%。"
    second = "模型乙批量 256 时延迟增加 33.6%，未核线上负载。"
    long = "仅核对文字。" * 60 + "未读取原图，不能判断收益。"
    n = 0
    for part, size in zip(slides.PAPER_PARTS, (2, 2, 2, 4, 2), strict=True):
        lines.append(f"## {part}")
        for _ in range(size):
            n += 1
            lines.append(f"### 第{n}页｜观察{n}" if outline else f"### 观察{n}")
            values = {7: [first, second], 8: [long]}.get(n, ["只介绍研究背景。"])
            lines.extend(f"- {value} [材料:论文 p.8]" for value in values)
    source = "\n".join(lines)
    with zipfile.ZipFile(io.BytesIO(slides.generate(source))) as doc:
        for i in range(1, 13):
            slide = ET.fromstring(doc.read(f"ppt/slides/slide{i}.xml"))
            notes = ET.fromstring(doc.read(f"ppt/notesSlides/notesSlide{i}.xml"))
            body = [v.text for v in slide.findall(".//{*}sp")[1].findall(".//{*}t")]
            table = [v.text for v in slide.findall(".//{*}tbl//{*}t")]
            detail = [v.text for v in notes.findall(".//{*}t")]
            assert table == ["原页", "材料1 p.8"]
            assert len(slide.findall(".//{*}gridCol")) == len(slide.findall(".//{*}tc")) == 1
            assert "本栏不单列条件" not in "".join(slide.itertext()) + "".join(notes.itertext())
            assert slides.PENDING in detail and "原页 · 材料1 p.8" in detail
            if i == 7:
                assert body == detail[:2] == [first, second]
            elif i == 8:
                assert len(body) == 1 and body[0].endswith("…")
                assert body[0].startswith("仅核对文字。") and "见演讲者备注" not in body[0]
                assert slides.width(body[0]) <= slides.BODY_WIDTH
                assert detail[0] == long
            else:
                assert body == ["只介绍研究背景。"]
                assert first not in detail and second not in detail


def test_five_part_notice_and_legacy_condition_projection():
    warning = "引用的项目判断已变更或需复核，仅供追溯。"
    value = "固定模型与基线，仅核对离线实验。"
    source = "\n".join(f"## {part}\n{value}" for part in slides.PAPER_PARTS)
    pages = slides.plan(warning + "\n\n" + source)
    assert any(warning in page.notes for page in pages)
    assert all(page.conditions is None for page in pages)
    assert slides.plan("## 旧版报告\n" + value)[0].conditions == value
    assert slides.plan("## 旧版报告\n研究背景")[0].conditions is None


def test_legacy_condition_table_retains_both_columns():
    source = "## 旧版报告\n模型甲仅在相同预算下可比。[材料:论文 p.9]"
    with zipfile.ZipFile(io.BytesIO(slides.generate(source))) as doc:
        slide = ET.fromstring(doc.read("ppt/slides/slide1.xml"))
        assert [v.text for v in slide.findall(".//{*}tbl//{*}t")] == [
            "比较条件",
            "模型甲仅在相同预算下可比。",
            "原页",
            "材料1 p.9",
        ]
        assert len(slide.findall(".//{*}gridCol")) == len(slide.findall(".//{*}tc")) == 2


@pytest.mark.parametrize("count", [1, 3, 4])
def test_method_scope_before_all_entries(count):
    entries = [
        "先核对环境。",
        "已完成实测，时延下降三成。",
        "未观察到吞吐提升。",
        "没有复现实验现象。",
    ][:count]
    source = "## 未核实的收益\n" + "\n".join("- " + s for s in entries)
    data = slides.generate(source, method_notice="系统未执行实验。")
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        root = ET.fromstring(doc.read("ppt/slides/slide2.xml"))
        strings = [t.text for t in root.findall(".//{*}t")]
        assert strings[1 : 2 + count] == [
            slides.METHOD_SCOPE,
            *[f"〔1.{i}〕{v}" for i, v in enumerate(entries, 1)],
        ]
        assert strings.count(slides.METHOD_SCOPE) == 1
        assert "收益" not in strings[0]
        assert slides.METHOD_SCOPE not in "".join(
            ET.fromstring(doc.read("ppt/slides/slide1.xml")).itertext()
        )


def test_method_continuations_and_limit_keep_sources():
    text = "稳定负载下仍未观察到等待时间下降。" * 42
    source = "## 对照\n" + text + " [材料:测量记录 p.8]"
    pages = slides.plan(source, method_notice="系统未执行实验。")[1:]
    assert len(pages) > 1 and text in pages[0].notes
    assert "".join(p.claim for p in pages) == text
    for page in pages:
        assert page.method_excerpt and page.citations[0].label == "材料1 p.8"
        assert "章节：对照" in page.notes
    data = slides.generate(source, method_notice="系统未执行实验。")
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        for n in range(2, len(pages) + 2):
            visible = "".join(ET.fromstring(doc.read(f"ppt/slides/slide{n}.xml")).itertext())
            assert visible.count(slides.METHOD_SCOPE) == 1 and "材料1 p.8" in visible
    many = source + "".join(
        f"\n## 第{i}节\n未复现第{i}项。 [材料:测量记录 p.{i}]" for i in range(1, 26)
    )
    limited = slides.plan(many + "\n- 仍未复现。", method_notice="系统未执行实验。")
    assert len(limited) == slides.MAX_PAGES
    assert limited[-1].notes.count("章节：第25节") == 1 and "仍未复现。" in limited[-1].notes
    assert "未复现第25项" in limited[-1].notes and limited[-1].citations[-1].locator == "p.25"
    assert not any(p.method_excerpt for p in slides.plan(source))


def test_method_negation_stays_with_result_on_continuation():
    lead = "甲" * 157 + "。"
    result = "并未观察到吞吐量提升或端到端等待时间缩短。"
    source = "## 对照\n" + lead + result + " [材料:记录 p.2]"
    first, second = slides.plan(source, method_notice="待核")[1:]
    assert first.claim == lead and second.claim == result
    assert lead + result in first.notes and result in second.notes
    assert first.citations == second.citations and "（续）" in second.title


@pytest.mark.parametrize(
    "value",
    [
        "a" * 156 + " not observed in the U.S. study.",
        "记录" + "1234567890.1234567890 " * 12 + "结束。",
        "重复" * 400,
        "首句。" + "持续运行，" * 100 + "并未改善。",
    ],
)
def test_method_indivisible_entry_only_in_notes(value):
    (page,) = slides.plan("## 结果\n" + value + " [材料:报告 p.7]", method_notice="待核")[1:]
    assert "演讲者备注" in page.claim and value[:10] not in page.claim
    assert value in page.notes and page.citations[0].locator == "p.7"


def test_method_english_list_paginates_only_between_items():
    entries = [f"Run {i} did not improve latency at 3.14 ms." for i in range(6)]
    source = "## Results\n" + "\n".join("- " + s for s in entries)
    pages = slides.plan(source, method_notice="待核")[1:]
    assert len(pages) > 1
    assert [s for p in pages for s in (p.claim, *p.bullets)] == entries


@pytest.mark.parametrize(
    "left,right",
    [("“", "”"), ('"', '"'), ("‘", "’"), ("（「", "」）"), ("(", ")"), ("『", ""), ("", "”")],
)
def test_method_keeps_attribution_with_nested_or_unbalanced_quote(left, right):
    text = "仅为引述：" + left + "逐项复核。" * 35 + "可推广。" + right
    source = "## 对照\n" + text.replace("可推广", "\n可推广") + " [材料:报告 p.3]"
    (page,) = slides.plan(source, method_notice="待核")[1:]
    assert page.claim == slides.METHOD_NOTE and page.method_items == ("〔1.1〕",)
    assert text.replace("可推广", " 可推广") in page.notes
    assert "〔1.1〕 第1条 · 材料1 p.3" in page.notes


@pytest.mark.parametrize("length", [280, 760, 1600, 3200])
def test_method_long_notes_are_separate_and_addressable(length):
    items = ["长" * length + f"第{i}条。" for i in range(1, 5)]
    source = "## 记录\n" + "\n".join(
        f"- {item} [材料:报告 p.{i}]" for i, item in enumerate(items, 1)
    )
    pages = slides.plan(source, method_notice="待核")[1:]
    assert len(pages) == 4
    for i, page in enumerate(pages, 1):
        assert page.method_items == (f"〔1.{i}〕",)
        assert f"〔1.{i}〕 第{i}条 · 材料1 p.{i}" in page.notes
        assert "章节：记录" in page.notes
        if length < 800:
            assert items[i - 1] in page.notes
        else:
            assert "Markdown" in page.claim and "Markdown" in page.notes
            assert items[i - 1] in source and len(page.notes) < 200


def test_method_excess_notes_direct_to_first_omitted_item():
    source = "## 记录\n" + ("- " + "长" * 500 + "。\n") * 30
    pages = slides.plan(source, method_notice="待核")
    assert len(pages) == slides.MAX_PAGES
    assert pages[-1].method_items == ("〔1.15〕",)
    assert "Markdown" in pages[-1].claim and "〔1.15〕" in pages[-1].notes


@pytest.mark.parametrize("close", ["」”", ""])
def test_method_group_keeps_intro_lists_and_paragraphs(close):
    source = (
        "## 节\n以下记录不可采信：\n\n“原文「\n- 数值 [材料:甲 p.2]\n\n末段"
        + close
        + " [材料:乙 p.3]"
    )
    (page,) = slides.plan(source, method_notice="提示")[1:]
    assert page.claim == slides.METHOD_NOTE
    assert "Markdown 第4–9行" in page.notes
    assert source.split("\n", 1)[1].replace("\n\n", "\n") in page.notes
    assert [r.locator for r in page.citations] == ["p.2", "p.3"]


def test_method_line_spans_include_download_prefix_and_numeric_items():
    repeated = "字" * 851 + " [材料:甲 p.2]"
    source = f"## 同名\n- 记录\n- 20261229\n- {repeated}\n- {repeated}\n## 同名\n- {repeated}"
    notice = "提示\n第二行"
    first, *pages = slides.plan(source, method_notice=notice)[1:]
    assert first.bullets == ["20261229"]
    markdown = (slides.method_prefix(notice) + source).splitlines()
    for page, line, identity in zip(pages, [7, 8, 10], ["1.3", "1.4", "2.1"], strict=True):
        assert page.method_items == (f"〔{identity}〕",)
        assert f"第{line}行" in page.claim and f"第{line}行" in page.notes
        assert markdown[line - 1] == "- " + repeated


def test_method_oversize_group_and_spill_keep_origin():
    source = "## 记录\n" + ("- " + "长" * 180 + " [材料:甲 p.1]\n") * 14
    source += "- 以下引文：“\n- " + "长" * 900 + "\n- 不应单列。” [材料:乙 p.3]\n"
    source += ("- " + "余" * 180 + "\n") * 10
    pages = slides.plan(source, method_notice="提示")
    assert len(pages) == 16
    assert "第18行起" in pages[-1].claim and "章节：记录" in pages[-1].notes
    assert pages[-1].citations[0].source == "乙"
    assert all("不应单列" not in page.claim for page in pages)


def test_method_accumulated_notes_exact_limit():
    def last_page(size):
        text = "## 记录\n" + ("- " + "甲" * 180 + "\n") * 14
        text += "- " + "乙" * size + " [材料:首 p.2]\n- " + "丙" * 500
        pages = slides.plan(text, method_notice="提示")
        assert len(pages) == slides.MAX_PAGES
        return pages[-1]

    size = 200 + 1200 - sum(map(len, last_page(200).speaker_notes()))
    exact = last_page(size)
    assert sum(map(len, exact.speaker_notes())) == 1200
    assert "丙" * 500 in exact.notes
    beyond = last_page(size + 1)
    assert "第18行起" in beyond.claim and "章节：记录" in beyond.notes
    assert beyond.citations[0].locator == "p.2"


@pytest.mark.parametrize(
    "scope",
    [
        ("阅读范围未核实",),
        ("阅读范围受限 · 图表待核", "未选第 2–4 页；" * 20 + "图表待核第 1 页"),
        ("共 300 份材料 · " + "选中未读 100 份、" * 6, "各材料页码见原稿的「溯源与详情」。"),
    ],
)
def test_reading_scope_is_separate_from_legacy_body_and_sources(scope):
    source = "## 旧稿\n模型甲低于基线。[材料:论文 p.7]\n## 后续\n另一项独立记录。"
    with zipfile.ZipFile(io.BytesIO(slides.generate(source, reading=scope))) as doc:

        def runs(name):
            return [v.text for v in ET.fromstring(doc.read(name)).findall(".//{*}t")]

        first = runs("ppt/slides/slide1.xml")
        notes = runs("ppt/notesSlides/notesSlide1.xml")
        assert "材料1 p.7" in first and "模型甲低于基线。" in first
        assert notes[-len(scope) :] == list(scope)
        if len(scope) > 1:
            assert "见本页备注" in "".join(first)
        else:
            assert scope[0] in first
        assert "阅读范围" not in "".join(runs("ppt/slides/slide2.xml"))
        assert scope[0] not in runs("ppt/notesSlides/notesSlide2.xml")


REVIEW_SECTIONS = {
    "核心结论": [
        "本文提出 APRO-MoE 动态路由与专家预取机制，在同预算离线回放中将首字时延降低 23.4%，但仅基于摘要与作者自报数据，尚未独立复现实验设置。",
        "审稿诊断认为论文的核心主张与证据链基本自洽，但比较条件、基线强度与统计口径仍存在需要作者补充说明的缺口，当前摘要版本不足以确认线上迁移收益。",
        "从审稿角度看，最关键的优点是把专家预取与路由决策放到同一预算约束下讨论，并给出可复现的实验配置说明与失败案例边界。",
        "整体建议为大修后再审，核心原因是缺少同预算最强动态路由基线，同时统计口径与重复次数不完整，导致收益幅度可能被高估。",
    ],
    "论证漏洞与基线薄弱诊断": [
        "Major：基线仅与固定批量静态路由对比，缺少同预算的最强动态路由基线，无法证明收益来自所提机制而非专家缓存预热，这是当前论证链最薄弱的环节。",
        "Major：实验只在单一模型规模与固定负载下报告端到端时延，未给出跨模型与跨负载的敏感性分析，结论外推边界不清，不能直接推广到线上多租户场景。",
        "Minor：摘要未报告重复次数、误差范围与硬件频率，数值比较条件不完整，读者无法判断差异是否超出测量波动，建议补充均值和方差。",
        "Minor：路由策略与预取策略的贡献没有拆开，消融实验只覆盖一个组件，无法确认性能收益究竟来自哪一个机制，存在归因混合风险。",
    ],
    "正式审稿意见": [
        "Major 1：请补充与同预算动态路由基线的对照实验，并在相同模型、负载与硬件条件下报告均值、方差与重复次数，明确比较条件的完整设置。",
        "Major 2：请给出消融实验以分离预取策略与路由策略的各自贡献，并说明禁用组件后的性能退化幅度以及统计显著性判断依据。",
        "Minor 1：建议在正文明确失败案例与适用边界，避免把离线回放结果直接表述为线上部署收益，同时说明不同批量下的适用条件变化。",
        "Minor 2：请核对表格中基线吞吐数字与正文描述的一致性，并补充数据来源、测量脚本说明和硬件配置清单以便复核。",
    ],
    "回应建议": [
        "建议作者优先补齐同预算最强基线对照，至少覆盖两个模型规模与三种负载场景，并公开配置清单、随机种子与重复次数以便外部复现。",
        "对于无法在本次修订内完成的实验，应明确标注为待补充限制，而不是在结论中省略比较条件，避免读者误以为结论已经覆盖全部部署场景。",
        "建议在修订稿中新增一页比较条件汇总表，把模型、硬件、负载、批量、基线和指标口径逐项列出，并说明与已有工作的差异。",
        "如果线上实验短期无法完成，可以先给出离线回放的完整配置与可复现脚本，并在讨论中明确离线结果与线上收益之间的差距来源。",
    ],
    "适用范围与待核实": [
        "本文材料仅为摘要 Markdown，缺少正文方法细节、图表与原始实验记录，所有结果数字均待核对原文，不应作为最终审稿结论直接使用。",
        "比较条件、基线实现与统计显著性目前无法确认，组会汇报时应明确标注为待核实判断，并安排后续补读原文与图表核对页码。",
        "审稿意见中的 Major 与 Minor 分级仅依据摘要论证结构给出，若正文或附录已包含缺失对照与消融数据，应按原文修订后再判断其充分性。",
        "本报告未进行独立复现实验，也未核对代码或数据集发布情况，相关结论仅用于组会讨论与后续补证计划安排，不构成录用决定依据。",
    ],
}


def test_review_pptx_pages_show_real_points_not_speaker_note_placeholders():
    suffix = (
        "同时需要在修订稿中说明该判断的证据来源、适用条件与待核实事项。"
        "审稿组建议作者在回复中逐项列出修订位置、补充实验配置和统计口径，"
        "并对仍无法确认的比较条件作出明确说明，避免把离线回放结论直接外推到线上部署。"
    )
    source = "\n".join(
        f"## {heading}\n" + "\n".join(f"- {value}{suffix}" for value in values)
        for heading, values in REVIEW_SECTIONS.items()
    )
    pages = slides.plan(source, review_refs={})
    assert len(pages) >= 9 and any(p.title == "议程与核心发现" for p in pages)
    data = slides.generate(source, review_notice="审稿意见待复核", review_refs={})
    with zipfile.ZipFile(io.BytesIO(data)) as doc:
        slide_names = sorted(
            (n for n in doc.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)),
            key=lambda n: int(re.search(r"(\d+)\.xml", n)[1]),
        )
        assert len(slide_names) == len(pages)
        all_notes = []
        for page, name in zip(pages, slide_names, strict=True):
            slide = ET.fromstring(doc.read(name))
            body_shape = next(
                shape
                for shape in slide.findall(".//{*}sp")
                if shape.find(".//{*}cNvPr").get("id") == "3"
            )
            body = [v.text for v in body_shape.findall(".//{*}t")]
            table = [v.text for v in slide.findall(".//{*}tbl//{*}t")]
            assert 3 <= len(body) <= 4, (page.title, body)
            assert all(v and "见演讲者备注" not in v and "章节提炼" not in v for v in body)
            assert all(slides.width(v) > 0 for v in body)
            assert "完整比较条件见演讲者备注" not in "".join(table)
            assert "比较条件待核对" not in "".join(table)
            if page.conditions is None:
                assert table[:1] == ["原页"] and len(slide.findall(".//{*}tc")) == 1
            else:
                assert table[:2] == ["比较条件", page.conditions]
                assert "见演讲者备注" not in page.conditions
                assert slides.width(page.conditions) <= 86
            number = re.search(r"(\d+)\.xml", name)[1]
            notes = ET.fromstring(doc.read(f"ppt/notesSlides/notesSlide{number}.xml"))
            all_notes.extend(v.text or "" for v in notes.findall(".//{*}t"))
        combined = "\n".join(all_notes)
        assert suffix in combined


def test_legacy_pages_without_conditions_omit_the_placeholder_column():
    source = "## 旧版报告\n研究背景"
    with zipfile.ZipFile(io.BytesIO(slides.generate(source))) as doc:
        slide = ET.fromstring(doc.read("ppt/slides/slide1.xml"))
        table = [v.text for v in slide.findall(".//{*}tbl//{*}t")]
        assert table == ["原页", "页码待核对"]
        assert len(slide.findall(".//{*}gridCol")) == len(slide.findall(".//{*}tc")) == 1
        assert "比较条件" not in "".join(slide.itertext())
