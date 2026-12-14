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
