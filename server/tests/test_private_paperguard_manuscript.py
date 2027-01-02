"""Synthetic source packages. Real accounts, authorization, file service and private stores."""

import hashlib
import io
import secrets
import sys
from types import SimpleNamespace
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from fastapi import APIRouter, HTTPException
from test_paperguard_site_auth import FILES, PG, WB, _cors, _post, _site

from research_workbench.agent_storage.control_schema import migrate_control_plane_to_v4
from research_workbench.local_files.manuscript import DOCX, validate

TEX = b"\\documentclass{article}\n\\begin{document}\\input{missing}\\end{document}\n"
MARKER = "X-PaperGuard-Manuscript"
NS = "http://schemas.openxmlformats.org/"
OFFICE = NS + "officeDocument/2006/relationships/"


def word(
    *, extra=None, kind="hyperlink", target="https://example.invalid/paper", field="", mime=DOCX
):
    parts = {
        "[Content_Types].xml": f'<Types xmlns="{NS}package/2006/content-types">'
        f'<Override PartName="/word/document.xml" ContentType="{mime}.main+xml"/></Types>',
        "_rels/.rels": f'<Relationships xmlns="{NS}package/2006/relationships">'
        f'<Relationship Id="rId1" Type="{OFFICE}officeDocument" Target="word/document.xml"/>'
        "</Relationships>",
        "word/document.xml": f'<w:document xmlns:w="{NS}wordprocessingml/2006/main">'
        f"<w:body><w:p><w:r><w:t>Original</w:t>{field}</w:r></w:p></w:body></w:document>",
        "word/_rels/document.xml.rels": f'<Relationships xmlns="{NS}package/2006/relationships">'
        f'<Relationship Id="rId2" Type="{OFFICE}{kind}" Target="{target}" TargetMode="External"/>'
        "</Relationships>",
    }
    buffer = io.BytesIO()
    with ZipFile(buffer, "w", compression=ZIP_DEFLATED) as package:
        for name, value in (parts | (extra or {})).items():
            package.writestr(name, value)
    return buffer.getvalue()


@pytest.mark.parametrize(
    "data",
    [
        b"PK\x03\x04fake",
        word(extra={"word/document.xml": "<body/>"}),
        word(extra={"word/vbaProject.bin": b"blocked"}),
        word(extra={"../word/document.xml": "invalid"}),
        word(extra={"word/embeddings/a.xml": "<blocked/>"}),
        word(extra={"word/payload.xml": "x" * 100000}),
        word(extra={"WORD/DOCUMENT.XML": "<duplicate/>"}),
        word(extra={"_rels/.rels": "<!DOCTYPE a><a/>"}),
        word(kind="image"),
        word(target="file:///not-read"),
        word(field="<w:object/>"),
        word(field="<w:instrText>DD</w:instrText><w:instrText>EAUTO</w:instrText>"),
        word(mime="application/vnd.ms-word.document.macroEnabled"),
    ],
    # ZIP members carry generation timestamps. Never use their bytes as node IDs
    # because each CI shard verifies the complete collection independently.
    ids=[
        "invalid-zip",
        "missing-document-root",
        "macro",
        "traversal",
        "embedding",
        "compression-limit",
        "duplicate-name",
        "doctype",
        "external-image",
        "local-link",
        "object",
        "split-instruction",
        "macro-type",
    ],
)
def test_docx_rejects_non_documents_active_parts_and_unsafe_packages(data):
    with pytest.raises(HTTPException) as error:
        validate(data, "docx")
    assert error.value.detail["code"] == "invalid_content"


@pytest.mark.parametrize(
    "data",
    [b"ordinary text", b"%" + TEX, TEX + b"\x00", TEX + b"\xff", word()],
    ids=["plain-text", "commented-preamble", "nul", "invalid-utf8", "docx"],
)
def test_tex_requires_static_utf8_main_file(data):
    with pytest.raises(HTTPException):
        validate(data, "tex")


@pytest.mark.parametrize("slashes", [0, 1, 2, 3, 4])
def test_tex_distinguishes_inline_percentages_from_comments(slashes):
    body = b"\\documentclass{article}\n\\begin{document}Gain 18" + b"\\" * slashes
    source = body + b"%. \\end{document}"
    if slashes % 2:
        validate(source, "tex")
    else:
        with pytest.raises(HTTPException):
            validate(source, "tex")
    validate(source + b"\n\\end{document}", "tex")


def test_tex_later_comment_still_hides_a_closing_marker():
    source = b"\\documentclass{article}\r\\begin{document}Gain 18\\% %\\end{document}"
    with pytest.raises(HTTPException):
        validate(source, "tex")
    validate(source + b"\r\\end{document}", "tex")


def register(client, origin, username):
    response = client.post(
        "/auth/local/register",
        headers=origin,
        json={"username": username, "password": secrets.token_urlsafe(24)},
    )
    assert response.status_code == 201
    return response.json()


@pytest.fixture
def account(tmp_path, monkeypatch):
    # Only the optional PaperGuard task router is absent in standalone host CI.
    monkeypatch.setitem(
        sys.modules,
        "pg_workbench.host",
        SimpleNamespace(Workspace=object, build_router=lambda **kwargs: APIRouter()),
    )
    baseline, _ = _site(tmp_path, enabled=False)
    with baseline:
        database = baseline.app.state.workbench_config.database
    migrate_control_plane_to_v4(database)
    client, _ = _site(tmp_path)
    with client:
        user = register(client, PG, "ManuscriptAuthor")
        result = client.post(
            "/api/research/studies",
            json={"name": "Synthetic study"},
            headers={**_post(PG, user), "Idempotency-Key": str(uuid4())},
        )
        assert result.status_code == 201
        yield client, user, result.json()["id"]


def upload_headers(user):
    return {
        **_post(PG, user),
        "Idempotency-Key": str(uuid4()),
        MARKER: "1",
        "Content-Type": "application/octet-stream",
    }


def test_preflight_only_for_paperguard_upload(account):
    client, _, _ = account
    headers = {
        **PG,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type, X-CSRF-Token, Idempotency-Key, " + MARKER,
    }
    accepted = client.options(FILES, headers=headers)
    _cors(accepted)
    assert accepted.status_code == 204
    assert MARKER.lower() in accepted.headers["access-control-allow-headers"]
    assert client.options("/api/research/studies", headers=headers).status_code == 403
    assert (
        client.options(
            FILES, headers={**headers, "Access-Control-Request-Method": "GET"}
        ).status_code
        == 403
    )
    foreign = client.options(FILES, headers={**headers, "Origin": "https://other.invalid"})
    assert "access-control-allow-origin" not in foreign.headers


def test_only_original_is_committed_with_immutable_project_binding(account):
    client, user, study = account
    owner = user["member"]["user_id"]
    files = client.app.state.local_files_service
    for fmt, raw in (("tex", TEX), ("docx", word())):
        headers = upload_headers(user)
        params = dict(studyId=study, filename="main." + fmt)
        accepted = client.post(FILES, params=params, headers=headers, content=raw)
        _cors(accepted)
        assert accepted.status_code == 202, accepted.text
        item = accepted.json()["file"]
        key = item["fileId"]
        assert item["state"] == "ready" and item["parseVersion"] == "v1"
        assert item["format"] == fmt and item["sha256"] == hashlib.sha256(raw).hexdigest()
        assert item["byteLength"] == len(raw)
        (binding,) = item["bindings"]
        assert binding["scope"] == "study" and binding["studyId"] == study
        retry = client.post(
            FILES,
            params=params,
            headers={**headers, "Content-Type": DOCX if fmt == "docx" else "text/plain"},
            content=raw,
        )
        assert retry.json()["reused"] and retry.json()["file"]["fileId"] == key
        read = {**PG, "X-Workspace-Binding": user["read_binding"]}
        detail = FILES + "/" + key
        assert client.get(detail, params=dict(studyId=study), headers=read).json()["file"] == item
        assert client.get(detail + "/original", headers=read).status_code == 403
        with files.kb.connection(owner) as db:
            row = files.authorize(owner, db, key, study_id=study)
            original, _ = files.original_descriptor(owner, row)
            with original:
                assert original.read() == raw
            for table in ("local_file_jobs", "local_file_locations", "agent_session_materials"):
                assert not db.execute(f"SELECT 1 FROM {table} WHERE file_id=?", (key,)).fetchone()
            assert not db.execute(
                "SELECT 1 FROM kb_sources WHERE source_type='local_file'"
            ).fetchone()
        with pytest.raises(HTTPException):
            files.bind(owner, key, {"scope": "global"})
        with pytest.raises(HTTPException):
            files.retry(owner, key)
        files.unbind(owner, key, binding["bindingId"])
        assert client.post(FILES, params=params, headers=headers, content=raw).status_code == 403
    usage = files.usage(owner)
    assert usage["usage"]["files"] == 2
    assert set(usage["limits"]["singleFileBytes"]) == {"pdf", "txt", "md", "html"}


def test_ordinary_sites_and_session_or_other_project_do_not_gain_upload(account):
    client, user, study = account
    params = dict(studyId=study, filename="main.tex")
    headers = upload_headers(user)
    ordinary = dict(headers)
    del ordinary[MARKER]
    assert client.post(FILES, params=params, headers=ordinary, content=TEX).status_code == 400
    assert (
        client.post(
            FILES, params={**params, "filename": "main.docx"}, headers=ordinary, content=word()
        ).status_code
        == 400
    )
    assert (
        client.post(
            FILES, params={**params, "filename": "main.pdf"}, headers=headers, content=TEX
        ).status_code
        == 400
    )
    assert (
        client.post(FILES, params=params, headers={**headers, MARKER: "0"}, content=TEX).status_code
        == 403
    )
    for query in (
        dict(sessionId=str(uuid4()), filename="main.tex"),
        dict(**params, referenceSessionId=str(uuid4())),
    ):
        assert client.post(FILES, params=query, headers=headers, content=TEX).status_code == 403
    assert (
        client.post(
            FILES,
            params=params,
            headers={**headers, "Content-Type": "application/pdf"},
            content=TEX,
        ).status_code
        == 400
    )
    assert client.post(FILES, params=params, headers=headers, content=b"not TeX").status_code == 400
    assert (
        client.post(
            FILES, params=params, headers=headers, content=b"x" * ((2 << 20) + 1)
        ).status_code
        == 413
    )
    service = client.app.state.local_files_service
    assert not any(service.usage(user["member"]["user_id"])["usage"].values())
    ordinary_user = register(client, WB, "OrdinaryUser")
    assert (
        client.post(
            FILES, params=params, headers={**headers, **_post(WB, ordinary_user)}, content=TEX
        ).status_code
        == 403
    )
    other = register(client, PG, "OtherManuscriptAuthor")
    assert (
        client.post(FILES, params=params, headers=upload_headers(other), content=TEX).status_code
        == 404
    )


def test_same_account_workbench_lists_hide_manuscripts_and_keep_ordinary_files(
    tmp_path, monkeypatch
):
    monkeypatch.setitem(
        sys.modules,
        "pg_workbench.host",
        SimpleNamespace(Workspace=object, build_router=lambda **kwargs: APIRouter()),
    )
    baseline, _ = _site(tmp_path, enabled=False)
    with baseline:
        database = baseline.app.state.workbench_config.database
    migrate_control_plane_to_v4(database)
    client, _ = _site(tmp_path)
    with client:
        creds = {"username": "SharedListUser", "password": secrets.token_urlsafe(24)}
        registered = client.post("/auth/local/register", headers=PG, json=creds)
        assert registered.status_code == 201, registered.text
        user = registered.json()
        logged_in = client.post("/auth/local/login", headers=WB, json=creds)
        assert logged_in.status_code == 200, logged_in.text
        work = logged_in.json()
        created = client.post(
            "/api/research/studies",
            json={"name": "Shared list study"},
            headers={**_post(WB, work), "Idempotency-Key": "shared-list-study"},
        )
        assert created.status_code == 201, created.text
        study = created.json()["id"]
        manuscript_ids = []
        for fmt, raw in (("tex", TEX), ("docx", word())):
            uploaded = client.post(
                FILES,
                params=dict(studyId=study, filename="main." + fmt),
                headers=upload_headers(user),
                content=raw,
            )
            assert uploaded.status_code == 202, uploaded.text
            manuscript_ids.append(uploaded.json()["file"]["fileId"])
        ordinary = client.post(
            FILES,
            params=dict(studyId=study, filename="literature.txt"),
            headers={
                **_post(WB, work),
                "Idempotency-Key": str(uuid4()),
                "Content-Type": "text/plain",
            },
            content=b"ordinary research note\n",
        )
        assert ordinary.status_code == 202, ordinary.text
        ordinary_id = ordinary.json()["file"]["fileId"]
        read = {**WB, "X-Workspace-Binding": work["read_binding"]}
        for params in (dict(studyId=study), {}):
            listed = client.get(FILES, params=params, headers=read)
            assert listed.status_code == 200, listed.text
            body = listed.json()
            assert body["total"] == 1
            assert [item["fileId"] for item in body["files"]] == [ordinary_id]
            assert [item["format"] for item in body["files"]] == ["txt"]
            assert not set(manuscript_ids) & {item["fileId"] for item in body["files"]}
        paged = client.get(FILES, params=dict(studyId=study, limit=1, offset=1), headers=read)
        assert paged.status_code == 200, paged.text
        assert paged.json()["files"] == []
        assert paged.json()["total"] == 1
        readable = {**PG, "X-Workspace-Binding": user["read_binding"]}
        for file_id in manuscript_ids:
            detail = client.get(FILES + "/" + file_id, params=dict(studyId=study), headers=readable)
            assert detail.status_code == 200, detail.text


def test_authorization_lost_during_validation_never_publishes(account, monkeypatch):
    client, user, study = account
    projects = client.app.state.paperguard_projects
    service = client.app.state.local_files_service
    check = service.check_manuscript

    def revoke(*args):
        check(*args)
        monkeypatch.setattr(projects, "open_project", lambda *a, **k: None)

    monkeypatch.setattr(service, "check_manuscript", revoke)
    result = client.post(
        FILES,
        params=dict(studyId=study, filename="main.tex"),
        headers=upload_headers(user),
        content=TEX,
    )
    assert result.status_code == 403
    assert not any(service.usage(user["member"]["user_id"])["usage"].values())
