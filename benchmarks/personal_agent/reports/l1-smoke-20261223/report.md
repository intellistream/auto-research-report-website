# SAGE Personal Agent Benchmark — L1 · l1-smoke-final4

> **非能力分数**：本报告为 L1 fixture/replay 结果。仅替换了答案生成器与技能阶段执行器，用于验证真实 PA 业务代码的协议、材料传递、状态、预算与异常恢复；不得将这里的通过率/质量列当作真实模型能力或 V0 baseline。

## 运行身份与范围

- Run ID: `l1-smoke-final4`
- Layer: `L1`
- Suite / selection: `smoke` · 18 tasks
- Dataset fingerprint: `8287f132af0f744cbbdc7941d3bb6563bc0b87d686221521084869428a26d8d1`
- Repo: branch `feat/personal-agent-bench` @ `382ca1defdf5338c5f2bdda576660a9985fa58a7`; server tree `18b6c6f1cb7b31fdb6b6954b45726dd52408ff97`; tracked dirty: `False`
- V0 reference commit: `bfdd78a81310ebeb55ec5c46035ca13fc71ae9a0` (PR #397/#399/#405 not merged)
- Python: `3.14.4` on `Linux-6.18.33.2-microsoft-standard-WSL2-x86_64-with-glibc2.43`
- Judge: `not_run` (coverage 0/18)

## 总览（失败保留在分母）

| 指标 | 值 |
| --- | --- |
| 计划任务数（分母） | 18 |
| 状态计数 | {'completed': 17, 'blocked': 1} |
| 真实可用成果 delivered | 17/18 (94.4%) |
| usable（无 critical failure） | 17/18 (94.4%) |
| API completion（不等于交付） | 17/18 (94.4%) |
| 失败/超时 | 0.0% |
| blocked | 5.6% |
| unsupported | 0.0% |
| 空答率 / 疑似拒答数 | 0.0% / 0 |
| 证据引用率 | 50.0% |
| settled 率 | 55.6% |
| 独立 judge 质量均值（可评分子集） | — |
| critical failure 命中数 | 0 |
| 首内容延迟 mean/P50/P95 (ms) | 1066 / 1115 / 1648 |
| 最终交付耗时 mean/P50/P95 (ms) | 1519 / 1325 / 5740 |
| 总费用 USD / 平均费用 | 0.0000 / 0.0000 |
| 模型调用 / 工具调用 / tokens | 0 / 13 / 0 |

> L1 的质量列固定为 `not_run`：fixture 答案不参与 rubric 质量评分，避免把协议通过冒充能力。

> `settled` 仅统计 API 返回 `settlementState` 的 turn（普通问答/深研 turn）；技能 run 的计费结算状态由其 receipts/ledger 另行记录，且 `completed/已结算` 不等于任务交付。

## 分组指标

### 按领域

| 分组 | n | delivered | usable | 空答 | blocked | 质量均值 | P50 ms | P95 ms | 费用 USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bench | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 752.930 | 1715.948 | 0.000 |
| decode | 3 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1381.664 | 5740.095 | 0.000 |
| dist | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1294.670 | 1777.028 | 0.000 |
| kernel | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 779.598 | 1601.721 | 0.000 |
| kv | 3 | 66.7% | 66.7% | 0.0% | 33.3% | — | 1167.138 | 1325.176 | 0.000 |
| moe | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 777.904 | 1577.309 | 0.000 |
| quant | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1242.235 | 1607.061 | 0.000 |
| runtime | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1337.043 | 1480.755 | 0.000 |

### 按任务类型

| 分组 | n | delivered | usable | 空答 | blocked | 质量均值 | P50 ms | P95 ms | 费用 USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| concept | 8 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1577.309 | 1777.028 | 0.000 |
| deep_research | 1 | 0.0% | 0.0% | 0.0% | 100.0% | — | 1325.176 | 1325.176 | 0.000 |
| method_design | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1242.235 | 1337.043 | 0.000 |
| paper_reading | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 647.160 | 777.904 | 0.000 |
| problem_definition | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1167.138 | 1294.670 | 0.000 |
| research_session | 1 | 100.0% | 100.0% | 0.0% | 0.0% | — | 5740.095 | 5740.095 | 0.000 |
| review_diagnosis | 2 | 100.0% | 100.0% | 0.0% | 0.0% | — | 752.930 | 779.598 | 0.000 |

### 按预算/长短任务

| 分组 | n | delivered | usable | 空答 | blocked | 质量均值 | P50 ms | P95 ms | 费用 USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| long | 2 | 50.0% | 50.0% | 0.0% | 50.0% | — | 1325.176 | 5740.095 | 0.000 |
| short | 8 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1577.309 | 1777.028 | 0.000 |
| skill | 8 | 100.0% | 100.0% | 0.0% | 0.0% | — | 779.598 | 1337.043 | 0.000 |

### 按难度

| 分组 | n | delivered | usable | 空答 | blocked | 质量均值 | P50 ms | P95 ms | 费用 USD |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| advanced | 8 | 100.0% | 100.0% | 0.0% | 0.0% | — | 779.598 | 1337.043 | 0.000 |
| intro | 8 | 100.0% | 100.0% | 0.0% | 0.0% | — | 1577.309 | 1777.028 | 0.000 |
| long_horizon | 2 | 50.0% | 50.0% | 0.0% | 50.0% | — | 1325.176 | 5740.095 | 0.000 |

## 失败与阻塞案例（保留在分母）

- **kv-11** [blocked] delivered=False usable=False — deep_research_delivery_not_simulated_in_L1; turn_1_deep_research_delivery:L1 validates research_query draft/confirm/queue only; Engine report delivery is not simulated

## 协议检查（不进入能力质量）

| 任务 | 检查 | 结果 | 详情 |
| --- | --- | --- | --- |
| kv-11 | turn_1_deep_research_confirmed | 通过 | jobId=4a5f3470-0b30-4961-9afc-3fb854b58794 |

## 覆盖矩阵

| 能力/路径 | 本轮状态与边界 |
| --- | --- |
| L1 普通 turn + SSE + 证据/状态/结算检查 | 已在真实 create_app + SQLite + 本地 HTTP SSE 上运行；仅答案生成器为确定性 fixture，不代表模型能力 |
| L1 四项科研技能正式入口 | material upload → preview → confirm-and-start → skill-runs → artifact 全链路；由确定性 stage executor 执行，不代表真实模型质量 |
| L1 深研入口 | research_query 草稿/确认/队列入口；L1 不模拟 Engine 最终报告，记为 blocked |
| L1 失败/超时/幂等/恢复/预算 | 断点续跑、跨层/跨指纹比较守卫、holdout 锁定、预检与预算阻塞由单测覆盖；超时/取消/幂等/故障恢复尚未做真实故障注入；真实计费未验证 |
| L2 真实模型 V0 能力分 | 当前 blocked：缺少已审核 ZDR 凭据与独立 L2 运行环境；不得用 L1 分数替代 |
| L2 真实材料冻结（58 源） | 已实现下载/冻结/回执与失败 blocked 语义；未实际执行全量下载；需网络与人工核验权限 |
| L2 真实计费与 token/费用 | runner 采集 wb_agent_calls 与 usage ledger 增量；未在真实付费调用上验证 |
| L2 独立 LLM judge | 已实现固定 rubric prompt、严格 JSON 解析与 not_run 语义；未配置 PA_BENCH_JUDGE_*，未实际调用 |
| L3 浏览器端（上传/编辑/流式/恢复） | 复用现有 Playwright/browser tests；本轮未安装浏览器依赖、未执行；与真实 C 端体验仍有差距 |
| 跨会话记忆/项目隔离/多文件扩展 | 数据集 extensions 8 项已校验；未跑真实 L2/L3；仅评估 schema 与可扩展路径 |
| RSI 等未来领域 | 预留 domain/task 扩展方式：向 dataset 与 rubrics 追加任务并更新 SHA256SUMS，不需要改 agent 或 runner |

## 维护与扩展

- 新增领域/任务：向 `dataset/tasks/*.jsonl` 与 `dataset/judges/*.jsonl` 追加记录，更新 `SHA256SUMS` 与 `smoke_ids.json`，无需改 agent 或 runner。
- 冻结对比：不同 dataset fingerprint 或不同 layer 的运行禁止直接比较；`compare` 会显式拒绝。
- holdout：默认锁定，只有 `--split holdout_candidate --allow-holdout` 才可运行，且不得用于提示词调优。
- 真实 V0 后续命令见 `benchmarks/personal_agent/README.md`；当前 L2 若预检 blocked，不得用 L1 替代真实成绩。
