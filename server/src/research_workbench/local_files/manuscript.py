"""Validate bounded, original-only PaperGuard sources. No rendering, links or indexing."""

import io
import re
import stat
import struct
import xml.etree.ElementTree as ET
import zipfile
import zlib
from urllib.parse import urlsplit

from .errors import fail

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
FORMATS = {"docx": {DOCX}, "tex": {"text/plain", "text/x-tex", "application/x-tex"}}
LIMITS = {"docx": ("pdf", 20 << 20), "tex": ("txt", 2 << 20)}
_CONTENT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
_WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def _check(ok):
    if not ok:
        raise ValueError


def _xml(data):
    # Only UTF-8, no DTDs or entities. Never invoke Office or resolve a target.
    _check(len(data) <= 4 << 20 and b"\0" not in data and b"<!DOCTYPE" not in data)
    return ET.fromstring(data.decode("utf-8-sig"))


def _relationships(data, root):
    tree = _xml(data)
    _check(tree.tag == _REL + "Relationships")
    documents = []
    for rel in tree:
        _check(rel.tag == _REL + "Relationship")
        kind, target = rel.attrib["Type"], rel.attrib["Target"]
        _check(
            not re.search(r"vba|oleObject|package$|aFChunk|control|attachedTemplate", kind, re.I)
        )
        if rel.get("TargetMode", "Internal") == "External":
            parsed = urlsplit(target)
            _check(
                kind == _OFFICE + "hyperlink"
                and parsed.scheme in {"https", "http"}
                and parsed.hostname
                and not parsed.username
            )
        else:
            _check(
                rel.get("TargetMode", "Internal") == "Internal"
                and ":" not in target
                and not target.startswith("//")
                and "\\" not in target
            )
            if kind == _OFFICE + "officeDocument":
                documents.append(target.removeprefix("/"))
    if root:
        _check(documents == ["word/document.xml"])


def _docx(raw):
    # Bound the central directory itself before allocating ZipInfo objects.
    _check(raw.startswith(b"PK\x03\x04") and raw[-22:-18] == b"PK\x05\x06")
    disk, start, here, count, size, offset, comment = struct.unpack_from(
        "<4H2IH", raw, len(raw) - 18
    )
    _check(
        not (disk or start or comment)
        and here == count <= 512
        and size <= 128 << 10
        and size + offset == len(raw) - 22
        and raw[-42:-38] != b"PK\x06\x07"
    )
    with zipfile.ZipFile(io.BytesIO(raw)) as package:
        entries = package.infolist()
        _check(len(entries) == count and sum(p.file_size for p in entries) <= 40 << 20)
        seen = set()
        for part in entries:
            name = part.filename
            key = name.lower()
            _check(
                name == part.orig_filename
                and re.fullmatch(r"[\w./\[\]-]{1,256}", name)
                and all(p not in {"", ".", ".."} for p in name.split("/"))
                and key not in seen
                and not part.flag_bits & 0x41
                and stat.S_IFMT(part.external_attr >> 16) in {0, stat.S_IFREG}
                and part.compress_type in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}
                and part.file_size <= min(12 << 20, 200 * part.compress_size)
            )
            seen.add(key)
            _check(not any(t in key for t in ("vbaproject", "activex", "embeddings", "customui")))
            data = package.read(part)
            if name == "[Content_Types].xml":
                types = _xml(data)
                _check(types.tag == _CONTENT + "Types")
                _check(
                    all(
                        not re.search(
                            r"macro|vba|activex|oleobject|embedded", t.attrib["ContentType"], re.I
                        )
                        for t in types
                    )
                )
                _check(
                    [
                        t.get("ContentType")
                        for t in types
                        if t.tag == _CONTENT + "Override"
                        and t.get("PartName") == "/word/document.xml"
                    ]
                    == [DOCX + ".main+xml"]
                )
            elif key.endswith(".rels"):
                _relationships(data, name == "_rels/.rels")
            elif key.endswith(".xml"):
                tree = _xml(data)
                if name == "word/document.xml":
                    _check(tree.tag == _WORD + "document" and tree.find(_WORD + "body") is not None)
                _check(
                    not any(
                        n.tag.rsplit("}", 1)[-1].lower()
                        in {"oleobject", "altchunk", "control", "object"}
                        for n in tree.iter()
                    )
                )
                fields = "".join(n.text or "" for n in tree.iter(_WORD + "instrText"))
                fields += " ".join(
                    n.get(_WORD + "instr", "") for n in tree.iter(_WORD + "fldSimple")
                )
                _check(
                    not re.search(
                        r"\b(?:DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE|LINK)\b", fields, re.I
                    )
                )
            else:
                _check(
                    (key.endswith(".png") and data.startswith(b"\x89PNG\r\n\x1a\n"))
                    or (key.endswith((".jpg", ".jpeg")) and data.startswith(b"\xff\xd8\xff"))
                )
        _check(
            {"[Content_Types].xml", "_rels/.rels", "word/document.xml"} <= set(package.namelist())
        )


def _tex_line(line):
    """Keep escaped percent signs when inspecting static document markers."""
    for match in re.finditer("%", line):
        start = match.start()
        while start and line[start - 1] == "\\":
            start -= 1
        if (match.start() - start) % 2 == 0:
            return line[: match.start()]
    return line


def validate(raw, fmt):
    try:
        _check(fmt in FORMATS and 0 < len(raw) <= LIMITS[fmt][1])
        if fmt == "docx":
            _docx(raw)
        else:
            text = raw.decode("utf-8-sig")
            _check(not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", text))
            # These are static markers, not a TeX interpreter. Read no dependencies.
            text = "\n".join(_tex_line(line) for line in text.splitlines())
            _check(
                re.search(r"(?m)^[ \t]*\\documentclass\b", text)
                and 0 < text.find(r"\begin{document}") < text.rfind(r"\end{document}")
            )
    except (
        ValueError,
        EOFError,
        KeyError,
        RuntimeError,
        struct.error,
        ET.ParseError,
        zipfile.BadZipFile,
        zlib.error,
    ):
        raise fail("invalid_content") from None
