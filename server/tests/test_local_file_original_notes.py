"""Original TXT selections preserve whitespace and immutable file authorization."""

import copy
from uuid import uuid4

import test_local_files as harness

from research_workbench.agent_notes import build_agent_notes_router
from research_workbench.auth.models import AuthConfig

OWNER, ready = harness.OWNER, harness.ready
env, files, no_network = harness.env, harness.files, harness.no_network


def notes_client(files, env):
    client = files[0]
    router = build_agent_notes_router(
        member_dependency=lambda request: env.members[OWNER],
        control_store=env.control,
        kb_store=env.kb,
        research_store=env.research,
        auth_config=AuthConfig(harness.harness.ORIGIN),
        clock=env.clock,
    )
    client.app.include_router(router)
    return client


def event_for(files, file, text):
    segment = files[1].content(OWNER, file["fileId"], session_id=files[4])["segments"][0]
    start, end = text.index("标题"), text.index("尾段") + 2
    return dict(
        externalNoteId=str(uuid4()),
        sourceApp="workbench-web",
        version=1,
        operation="upsert",
        visibility="private",
        target=dict(
            fileId=file["fileId"],
            parseVersion=file["parseVersion"],
            locationId=segment["locationId"],
            sessionId=files[4],
            textSelection=dict(start=start, end=end),
        ),
        highlightText=text[start:end],
        noteMarkdown="保留自写批注",
        tags=[],
        color="yellow",
        createdAt="2026-12-01T09:00:00Z",
        updatedAt="2026-12-01T09:00:00Z",
    )


def put(client, event):
    path = "/api/notes/v1/items/" + event["externalNoteId"] + "?sourceApp=workbench-web"
    return client.put(path, json=event, headers={"Idempotency-Key": str(uuid4())}), path


def test_original_selection_preserves_indentation_newlines_and_redacts_after_delete(files, env):
    text = "标题😀\n\n  缩进甲\n\t保留制表符\n\n尾段\n"
    file = ready(files, text=text.replace("\n", "\r\n").encode("utf-16"), filename="original.txt")
    client = notes_client(files, env)
    event = event_for(files, file, text)
    wrote, path = put(client, event)
    assert wrote.status_code == 200, wrote.text
    read = client.get(path).json()
    assert read["target"]["textSelection"] == event["target"]["textSelection"]
    assert read["highlightText"] == event["highlightText"]
    assert "\n\n  " in read["highlightText"] and "\n\t" in read["highlightText"]
    files[1].delete(OWNER, file["fileId"])
    deleted = client.get(path).json()
    assert deleted["sourceState"] == "deleted"
    assert deleted["highlightText"] == ""
    assert deleted["noteMarkdown"] == "保留自写批注"


def test_original_selection_rejects_spoofed_quotes_ranges_and_other_scope(files, env):
    text = "标题😀\n\n  缩进甲\n\n尾段"
    file = ready(files, text=text)
    client = notes_client(files, env)
    event = event_for(files, file, text)
    for patch in ("quote", "bounds", "both", "scope"):
        altered = copy.deepcopy(event)
        altered["externalNoteId"] = str(uuid4())
        if patch == "quote":
            altered["highlightText"] = "伪造文字"
        elif patch == "bounds":
            altered["target"]["textSelection"]["end"] = len(text) + 1
        elif patch == "both":
            altered["target"]["selection"] = dict(start=0, end=1)
        else:
            altered["target"]["sessionId"] = env.kb.create_session(OWNER)
        response, _ = put(client, altered)
        assert response.status_code in (400, 404, 422), (patch, response.text)


def test_text_position_resolves_one_overlap_and_keeps_published_ids(files, env, monkeypatch):
    text = "  😀重复\n\n" * 112 + "  尾段\n\n" + "x" * 6200
    file = ready(files, text=text.replace("\n", "\r\n").encode("utf-16"), filename="positions.txt")
    client, service, _, _, session = files
    fid = file["fileId"]
    path = f"/api/agent/local-files/{fid}/text-position"
    args = dict(sessionId=session, parseVersion=file["parseVersion"])
    offset = text.rindex("😀")
    tail = text.index("x") + 3001

    def read(start, end):
        response = client.get(path, params=dict(args, start=start, end=end))
        assert response.status_code == 200, response.text
        return response.json()["segment"]

    with monkeypatch.context() as context:
        context.setattr(
            service,
            "original_text",
            lambda *a: (_ for _ in ()).throw(AssertionError("indexed read loaded the original")),
        )
        selected = read(offset, text.index("尾段") + 1)
        assert selected["location"]["paragraph"] == 112
        assert selected["location"]["originalStart"] == offset
        assert selected["location"]["originalEnd"] == offset + 3
        long_line = read(tail, tail + 1)
        assert long_line["location"]["originalStart"] == tail - 1
        assert read(0, 4)["location"]["paragraph"] == 1
    for patch, status in [
        (dict(sessionId=env.kb.create_session(OWNER)), 403),
        (dict(parseVersion="v77"), 409),
        (dict(start=1, end=1), 400),
        (dict(start=0, end=1), 409),
        (dict(start=len(text), end=len(text) + 1), 409),
    ]:
        params = dict(args, start=offset, end=offset + 2) | patch
        assert client.get(path, params=params).status_code == status
    with service.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE local_file_locations SET location_json=json_remove(location_json,'$.originalStart','$.originalEnd') WHERE file_id=?",
            (fid,),
        )
    assert read(offset, offset + 1)["locationId"] == selected["locationId"]
    assert read(tail, tail + 1)["locationId"] == long_line["locationId"]
