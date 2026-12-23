"""Markdown/JSON report generation and the coverage matrix."""

from __future__ import annotations

from typing import Any

from .scoring import group_summaries, summarize_records

COVERAGE_ROWS = [
    ("L1 普通 turn + SSE + 证据/状态/结算检查", "已在真实 create_app + SQLite + 本地 HTTP SSE 上运行；仅答案生成器为确定性 fixture，不代表模型能力"),
    ("L1 四项科研技能正式入口", "material upload → preview → confirm-and-start → skill-runs → artifact 全链路；由确定性 stage executor 执行，不代表真实模型质量"),
    ("L1 深研入口", "research_query 草稿/确认/队列入口；L1 不模拟 Engine 最终报告，记为 blocked"),
    ("L1 失败/超时/幂等/恢复/预算", "断点续跑、跨层/跨指纹比较守卫、holdout 锁定、预检与预算阻塞由单测覆盖；超时/取消/幂等/故障恢复尚未做真实故障注入；真实计费未验证"),
    ("L2 真实模型 V0 能力分", "当前 blocked：缺少已审核 ZDR 凭据与独立 L2 运行环境；不得用 L1 分数替代"),
    ("L2 真实材料冻结（58 源）", "已实现下载/冻结/回执与失败 blocked 语义；未实际执行全量下载；需网络与人工核验权限"),
    ("L2 真实计费与 token/费用", "runner 采集 wb_agent_calls 与 usage ledger 增量；未在真实付费调用上验证"),
    ("L2 独立 LLM judge", "已实现固定 rubric prompt、严格 JSON 解析与 not_run 语义；未配置 PA_BENCH_JUDGE_*，未实际调用"),
    ("L3 浏览器端（上传/编辑/流式/恢复）", "复用现有 Playwright/browser tests；本轮未安装浏览器依赖、未执行；与真实 C 端体验仍有差距"),
    ("跨会话记忆/项目隔离/多文件扩展", "数据集 extensions 8 项已校验；未跑真实 L2/L3；仅评估 schema 与可扩展路径"),
    ("RSI 等未来领域", "预留 domain/task 扩展方式：向 dataset 与 rubrics 追加任务并更新 SHA256SUMS，不需要改 agent 或 runner"),
]


def _fmt(value: Any, digits: int = 3) -> str:
    if value is None:
        return "—"
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, float):
        return f"{value:.{digits}f}"
    return str(value)


def _rate(part: int, total: int) -> str:
    return f"{part}/{total} ({part / total:.1%})" if total else "0/0"


def _table(headers: list[str], rows: list[list[Any]]) -> list[str]:
    lines = ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |"]
    for row in rows:
        lines.append("| " + " | ".join(_fmt(c) for c in row) + " |")
    return lines


def render_report(manifest: dict[str, Any], summary: dict[str, Any], records: list[dict[str, Any]]) -> str:
    layer = manifest.get("layer", summary.get("layer", "L?"))
    overall = summary.get("overall", {})
    lines: list[str] = []
    title = f"# SAGE Personal Agent Benchmark — {layer} · {manifest.get('runId')}"
    lines.append(title)
    lines.append("")
    if layer == "L1":
        lines.append(
            "> **非能力分数**：本报告为 L1 fixture/replay 结果。仅替换了答案生成器与技能阶段执行器，"
            "用于验证真实 PA 业务代码的协议、材料传递、状态、预算与异常恢复；"
            "不得将这里的通过率/质量列当作真实模型能力或 V0 baseline。"
        )
    elif layer == "L2":
        lines.append(
            "> **真实模型运行**：本报告来自 L2 独立本地评测实例，使用真实 PA API/SSE 与实际模型配置；"
            "外部材料失败、环境阻塞与超时均保留在分母中。"
        )
    lines.append("")

    lines.append("## 运行身份与范围")
    lines.append("")
    lines.append(f"- Run ID: `{manifest.get('runId')}`")
    lines.append(f"- Layer: `{layer}`")
    lines.append(f"- Suite / selection: `{manifest.get('suite')}` · {manifest.get('selectionCount', overall.get('total'))} tasks")
    lines.append(f"- Dataset fingerprint: `{manifest.get('datasetFingerprint')}`")
    vf = manifest.get("versionFingerprint") or {}
    git = vf.get("git") or {}
    dirty = git.get("trackedDirty")
    dirty_text = "unknown" if dirty is None else str(bool(dirty)).lower()
    dirty_note = f" ({git.get('trackedDirtyError')})" if git.get("trackedDirtyError") else ""
    lines.append(
        f"- Repo: branch `{git.get('branch')}` @ `{git.get('head')}`; server tree `{git.get('serverTreeSha')}`; "
        f"tracked dirty: `{dirty_text}`{dirty_note}"
    )
    lines.append(f"- V0 reference commit: `{vf.get('v0ReferenceCommit')}` (PR #397/#399/#405 not merged)")
    lines.append(f"- Python: `{vf.get('python')}` on `{vf.get('platform')}`")
    lines.append(f"- Judge: `{overall.get('judgeStatus')}` (coverage {overall.get('judgeCoverage', '0/0')})")
    lines.append("")
    preflight = manifest.get("preflight")
    if preflight:
        lines.append("### L2 预检")
        lines.append("")
        lines.append(f"- ready: `{preflight.get('ready')}`; blockers: `{preflight.get('blockers')}`")
        for check in preflight.get("checks", []):
            lines.append(f"- `{check.get('name')}`: ok={check.get('ok')} — {check.get('detail')}")
        lines.append("")

    lines.append("## 总览（失败保留在分母）")
    lines.append("")
    total = overall.get("total", 0)
    lines.extend(
        _table(
            ["指标", "值"],
            [
                ["计划任务数（分母）", total],
                ["状态计数", overall.get("statusCounts")],
                ["真实可用成果 delivered", _rate(overall.get("deliveredCount", 0), total)],
                ["usable（无 critical failure）", _rate(overall.get("usableCount", 0), total)],
                ["API completion（不等于交付）", _rate(overall.get("statusCounts", {}).get("completed", 0), total)],
                ["失败/超时", f"{overall.get('failedRate', 0):.1%}"],
                ["blocked", f"{overall.get('blockedRate', 0):.1%}"],
                ["unsupported", f"{overall.get('unsupportedRate', 0):.1%}"],
                ["空答率 / 疑似拒答数", f"{overall.get('emptyAnswerRate', 0):.1%} / {overall.get('refusalSuspectedCount', 0)}"],
                ["证据引用率", f"{overall.get('citationRate', 0):.1%}"],
                ["settled 率", f"{overall.get('settledRate', 0):.1%}"],
                ["独立 judge 质量均值（可评分子集）", overall.get("qualityMean")],
                ["critical failure 命中数", overall.get("criticalFailureCount", 0)],
                ["首内容延迟 mean/P50/P95 (ms)", f"{_fmt(overall.get('meanFirstContentMs'), 0)} / {_fmt(overall.get('p50FirstContentMs'), 0)} / {_fmt(overall.get('p95FirstContentMs'), 0)}"],
                ["最终交付耗时 mean/P50/P95 (ms)", f"{_fmt(overall.get('meanTotalMs'), 0)} / {_fmt(overall.get('p50TotalMs'), 0)} / {_fmt(overall.get('p95TotalMs'), 0)}"],
                ["总费用 USD / 平均费用", f"{_fmt(overall.get('totalCostUsd'), 4)} / {_fmt(overall.get('meanCostUsd'), 4)}"],
                ["模型调用 / 工具调用 / tokens", f"{overall.get('totalModelCalls', 0)} / {overall.get('totalToolCalls', 0)} / {overall.get('totalTokens', 0)}"],
            ],
        )
    )
    lines.append("")
    if layer == "L1":
        lines.append(
            "> L1 的质量列固定为 `not_run`：fixture 答案不参与 rubric 质量评分，避免把协议通过冒充能力。"
        )
        lines.append("")
    lines.append(
        "> `settled` 仅统计 API 返回 `settlementState` 的 turn（普通问答/深研 turn）；技能 run 的计费结算状态由其 receipts/ledger 另行记录，"
        "且 `completed/已结算` 不等于任务交付。"
    )
    lines.append("")

    lines.append("## 分组指标")
    lines.append("")
    groups = summary.get("groups") or group_summaries(records, layer=layer)
    for group_name, label in (
        ("domain", "按领域"),
        ("taskType", "按任务类型"),
        ("budgetClass", "按预算/长短任务"),
        ("difficulty", "按难度"),
    ):
        lines.append(f"### {label}")
        lines.append("")
        buckets = groups.get(group_name, {})
        if not buckets:
            lines.append("（无数据）")
            lines.append("")
            continue
        rows = []
        for key, data in buckets.items():
            rows.append(
                [
                    key,
                    data.get("total", 0),
                    f"{data.get('deliveredRate', 0):.1%}",
                    f"{data.get('usableRate', 0):.1%}",
                    f"{data.get('emptyAnswerRate', 0):.1%}",
                    f"{data.get('blockedRate', 0):.1%}",
                    data.get("qualityMean"),
                    data.get("p50TotalMs"),
                    data.get("p95TotalMs"),
                    data.get("totalCostUsd"),
                ]
            )
        lines.extend(
            _table(
                ["分组", "n", "delivered", "usable", "空答", "blocked", "质量均值", "P50 ms", "P95 ms", "费用 USD"],
                rows,
            )
        )
        lines.append("")

    lines.append("## 失败与阻塞案例（保留在分母）")
    lines.append("")
    failures = [
        r
        for r in records
        if r.get("status") != "completed" or not r.get("usable") or r.get("failureReasons")
    ]
    if not failures:
        lines.append("本轮没有失败或阻塞任务。")
    else:
        for record in failures[:60]:
            reasons = "; ".join(record.get("failureReasons", [])[:8]) or "（无详情）"
            lines.append(
                f"- **{record.get('taskId')}** [{record.get('status')}] delivered={record.get('delivered')} "
                f"usable={record.get('usable')} — {reasons}"
            )
    lines.append("")

    lines.append("## 协议检查（不进入能力质量）")
    lines.append("")
    protocol_rows = []
    for record in records:
        for item in record.get("protocolChecks", []) or []:
            protocol_rows.append([record.get("taskId"), item.get("name"), "通过" if item.get("ok") else "失败", item.get("detail", "")])
    if protocol_rows:
        lines.extend(_table(["任务", "检查", "结果", "详情"], protocol_rows))
    else:
        lines.append("（本层未记录单独协议检查）")
    lines.append("")

    lines.append("## 覆盖矩阵")
    lines.append("")
    lines.extend(_table(["能力/路径", "本轮状态与边界"], [[name, status] for name, status in COVERAGE_ROWS]))
    lines.append("")
    lines.append("## 维护与扩展")
    lines.append("")
    lines.append(
        "- 新增领域/任务：向 `dataset/tasks/*.jsonl` 与 `dataset/judges/*.jsonl` 追加记录，更新 `SHA256SUMS` 与 `smoke_ids.json`，"
        "无需改 agent 或 runner。"
    )
    lines.append("- 冻结对比：不同 dataset fingerprint 或不同 layer 的运行禁止直接比较；`compare` 会显式拒绝。")
    lines.append("- holdout：默认锁定，只有 `--split holdout_candidate --allow-holdout` 才可运行，且不得用于提示词调优。")
    lines.append("- 真实 V0 后续命令见 `benchmarks/personal_agent/README.md`；当前 L2 若预检 blocked，不得用 L1 替代真实成绩。")
    lines.append("")
    return "\n".join(lines)
