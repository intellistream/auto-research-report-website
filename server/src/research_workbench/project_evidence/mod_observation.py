"""Project only structured facts from a sealed mod PR, never pin annotations."""

import re


def observation(identity, version):
    state = version.get("state")
    merged = version.get("merged")
    draft = version.get("draft")
    merge = version.get("mergeCommitSha")
    conflict = (
        state not in (None, "open", "closed")
        or (merged is not None and type(merged) is not bool)
        or (draft is not None and type(draft) is not bool)
        or (merged is True and (state == "open" or draft is True))
    )
    if merge is not None and (
        not isinstance(merge, str) or not re.fullmatch("[a-f0-9]{40}", merge)
    ):
        merge = None
        conflict = True
    # GitHub may supply a test merge SHA on an unmerged PR.
    return dict(
        prKey=identity.prKey,
        observedOn=identity.checkedAt[:10] if identity.checkedAt else None,
        state=state if state in ("open", "closed") else None,
        draft=draft if type(draft) is bool else None,
        merged=merged if type(merged) is bool else None,
        baseSha=identity.baseSha,
        headSha=identity.headSha,
        mergeCommitSha=merge,
        conflict=conflict,
    )


def describe_observation(record):
    if not record:
        return "固定来源 · 当时未记录 PR 观察"
    yn = {True: "是", False: "否", None: "未知"}
    state = {"open": "开放", "closed": "关闭", None: "未知"}[record["state"]]
    merge = record["mergeCommitSha"] or "未知"
    if record["merged"] is not True or record["conflict"]:
        merge = f"{merge}（非合并凭据）"
    return (
        f"固定 PR {record['prKey']} · 观察日期 {record['observedOn'] or '未知'}（仅到日）"
        + (" · 记录矛盾或异常，待复核" if record["conflict"] else "")
        + f" · 状态 {state} · 草稿 {yn[record['draft']]} · 已合并 {yn[record['merged']]}"
        + f" · base（目标分支） {record['baseSha'] or '未知'} · head（提交分支） {record['headSha'] or '未知'}"
        + f" · mergeCommitSha（合并字段） {merge} · 仅快照元数据，未送模型。"
        + "未读取实际差异，代码实现未核，无部署或实测证明。"
    )
