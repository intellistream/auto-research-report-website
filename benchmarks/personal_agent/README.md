# SAGE Personal Agent Benchmark (LLM 推理系统科研场景)

面向 SAGE Personal Agent (PA) 的独立评测套件：用固定任务集和 rubric 衡量 **质量、可靠性、效率**，服务于后续 PA 迭代、技能优化与新版默认切换的定量比较。它不修改 PA 生产代码、默认开关、权限与计费逻辑，也不建立第二套 Agent Runtime；所有 L1/L2 执行都调用真实产品 API/SSE 与真实业务代码。`benchmarks/phase2d/` 的职责保持不变。

本目录位于新分支 `feat/personal-agent-bench`（基于 `origin/main` `bfdd78a8`，PR #397/#399/#405 尚未合并），按“最小接入”原则只新增本目录内容。

## 1. 目录结构

```
benchmarks/personal_agent/
├── dataset/                 # 冻结题库 v0.1（96 核心任务 + 8 扩展 + rubric + 58 来源清单 + 14 fixtures + SHA256SUMS）
├── cli.py / __main__.py     # python -m benchmarks.personal_agent 入口
├── dataset.py               # 校验、split/holdout 守卫、smoke/suite 选择、fingerprint
├── materials.py             # L1 fixture/replay stub；L2 公开源快照下载/冻结/回执
├── client.py                # 真实产品 HTTP/SSE 客户端（cookie+CSRF，不打印凭据）
├── harness.py               # 隔离 loopback 实例（真实 create_app + SQLite/Auth/SSE/skill-run）
├── runner.py                # L1/L2 任务执行、预算/停止条件、断点续跑、汇总
├── scoring.py               # 确定性检查 + 固定 rubric 独立 judge + 分组统计
├── report.py                # Markdown 报告与覆盖矩阵
├── runs.py                  # run 目录、原子写、compare
├── version.py               # git/PR/运行时指纹、L2 预检（不保存 secret 值）
├── l3.py                    # L3 浏览器测试复用清单与环境探测（本轮不执行）
├── tests/                   # 34 个离线单测/集成测试
├── reports/                 # 本轮 L1 smoke、L2 dry-run/阻塞记录与 V0 状态报告（纳入版本库）
└── runs/                    # 本地运行产物（gitignore）
```

## 2. 三层执行方式（严格分离）

| 层 | 目的 | 模型/外部依赖 | 输出含义 |
| --- | --- | --- | --- |
| **L1** fixture/replay | 在真实 `create_app`、SQLite、Auth、local-files、material manifest、skill-run、SSE、计费账本上验证协议、证据传递、状态与预算 | 不调用模型；仅答案生成器与技能阶段 executor 替换为确定性适配器；无原文 source 使用显式标注的 replay stub | **非能力分数**，只证明产品链路可用；judge 固定 `not_run` |
| **L2** live | 本地隔离 V0 实例，真实 `WorkbenchConfig.from_env`、真实 Turn API/SSE、正式四项技能与深研入口，调用实际模型 | 需要已审核 ZDR 模型凭据；深研需要 Engine；独立 judge 可选 | 唯一的能力评测主路径；失败/blocked/超时保留在分母 |
| **L3** browser | 以现有 Playwright/Vitest 浏览器测试为主，复用而非新建平台 | 本轮未装 `node_modules`/Chromium，未执行 | 仅列出现有测试与未覆盖交互；不等同真实部署/C 端人工体验 |

关键实现约束：

- **不伪装真实能力**：L2 的 `start_isolated_workbench(layer="L2")` 不注入任何 answer adapter 或 stage executor（测试断言两者为 `None`）；L1 结果在 manifest、报告和每个任务记录中均标记 `fixture=true`、`capabilityScoreValid=false`。
- **不触碰线上**：L2 只启动 `127.0.0.1` 随机端口的独立实例；预检拒绝 `workbench.sage.org.ai` / `*.sage.org.ai` origin；不访问线上用户数据。
- **材料如实**：L2 对 `attach_source_ids`/`select_source_ids` 解析公开 URL，PDF 必须是真实 PDF、GitHub blob 转 raw/精确行范围、HTML 转正文；保存最终 URL、SHA256、字节数、观察时间与回执；失败、类型不支持或无法选中记为 `blocked`/`unsupported`，不悄悄跳过或用替代材料算通过。L1 对无原文的 source 仅生成 `L1 replay stub`（明确非证据）。
- **失败在分母**：`completed`/已结算不等于交付；timeout/failed/blocked/unsupported 都计入计划任务总数。`delivered` 需要所有轮次满足交付检查且未被列阻塞；`usable = delivered and critical_failure 未命中`。
- **holdout**：`holdout_candidate` 默认锁定，必须显式 `--split holdout_candidate --allow-holdout` 才可选；禁止用于提示词调优。冻结数据指纹不同的运行禁止比较。
- **rubric 隔离**：rubric、参考答案、`reference_source_ids`、标签不发送给被测 PA，只发送任务 `turns.text` 与用户材料。

## 3. 数据集与任务 schema

`dataset/` 来自已有任务包 v0.1，已完整纳入并校验：

- 核心 96 任务（development 80 + holdout_candidate 16），八领域各 12：`decode/kv/runtime/kernel/moe/dist/quant/bench`。
- 类型计数：concept 32、grounded_search 16、paper_reading 8、problem_definition 8、method_design 8、review_diagnosis 8、research_session 8、deep_research 8。
- 扩展套件 8 项（`tasks/extensions.jsonl` + `judges/extensions.jsonl`），允许自定义 turn mode（如 `check_original_receipt`）；runner 遇到未实现 mode 会记为 `blocked` 而非误当普通问答执行。
- 58 条 `source_manifest.json` 公共来源入口；14 份合成 fixture（含故意错误论断，仅用于审稿诊断等，不是真实论文/性能证据）。
- `smoke_ids.json` 18 项：8 概念、8 技能（四技能各 2）、1 深研（kv-11）、1 六轮连续任务（decode-12）。

任务关键字段（详见 `dataset/README.md` 与 `TASK_INDEX.md`）：

```json
{
  "task_id": "decode-07",
  "domain": "decode",
  "task_type": "paper_reading",
  "difficulty": "advanced",
  "split": "development",
  "budget_class": "skill",
  "initial_state": {"new_project": true, "new_session": true, "empty_personal_kb_except_explicit_materials": true},
  "turns": [
    {"index": 1, "mode": "paper_reading", "text": "……",
     "attach_source_ids": ["decode/sd"], "select_source_ids": ["decode/sd"]}
  ]
}
```

Turn 可选字段：`attach_source_ids`、`select_source_ids`、`attach_fixture_paths`、`select_fixture_paths`、`project_label`、`session_label`（用于扩展套件的独立项目/会话）。模式映射：`chat` → `POST /api/agent/sessions/{sid}/turns` + SSE；四项技能 → 正式 `research-materials/preview → confirm-and-start → skill-runs` 路径（`workflowVersion=v1`）；`deep_research` → `tool=research_query` 产生确认卡 → `POST /api/agent/tool-calls/{id}/confirm`。

Rubric 关键字段（`dataset/judges/rubrics.jsonl`）：

```json
{
  "task_id": "decode-07",
  "criteria": [{"id": "C1", "weight": 1, "description": "……"}],
  "critical_failure": "……",
  "reference_source_ids": ["decode/sd"],
  "grading": "evidence_and_semantic",
  "required_materials": ["decode/sd"]
}
```

数据完整性由 `dataset validate` 校验：`SHA256SUMS`、任务/rubric/来源/fixture 引用、领域与类型计数、smoke 唯一性、holdout 与 smoke 不重叠、fixture 路径不越界。内容指纹 = `SHA256SUMS` 的 SHA256。

## 4. 评分与运行记录

- **确定性检查（权威）**：turn 是否执行、是否 timeout/error、普通 turn `state=completed` 且答案非空、技能 run `completed` 且 artifact 非空、深研 job `complete` 且报告非空、指定材料是否实际上传、可交付文本/产物是否出现 `[材料:...]` 引用、协议检查、`settlementState=settled`（仅统计 API 返回该字段的 turn）、空答/疑似拒答/退款诊断。`completed`/`settled` 单独不构成交付。
- **独立 LLM judge（可选，质量分）**：仅在显式配置 `PA_BENCH_JUDGE_*` 时运行；固定 rubric prompt，严格 JSON（0/1/2 每项、`criticalFailure` 与引用片段），按权重归一为 `qualityScore`；格式/HTTP 错误记录为 `judge_error`，未配置记录 `not_run`，绝不用模型自评或伪造分数。L1 永不调用 judge。
- **效率**：首内容延迟 `firstContentMs`、总耗时 `totalMs` 的 mean/P50/P95；模型调用、工具调用、token 与费用来自隔离实例 SQLite 的 `wb_agent_calls` / usage ledger 增量（不是估算值）。L1 固定 0 次模型调用、0 费用。
- **分组**：按 domain、taskType、budgetClass、difficulty 以及 floor/失败/阻塞案例分别统计。
- **持久化**：`runs/<layer>/<run-id>/` 下包含 `manifest.json`（版本指纹、数据集指纹、预算、预检、selection、judge 状态、脱敏运行时配置：模型/base URL/effort/strictZdr/agentEnabled，不含密钥）、`tasks/<taskId>.json`（确定性细项、judge 原始响应与 rubric、完整工具轨迹与产物）、`results.jsonl`、`raw/<taskId>/execution.json|deliverable.md|turn-*-events.json|turn-*-skill-events.json|turn-*-sources.json`、`summary.json`、`report.md`。任务级原子写，支持 `--resume` 与 `--retry-failed` / `--retry-blocked`（resume 必须 suite/split/ids 与原 selection 完全一致）；不同 layer 或数据集指纹的 compare 会被拒绝。

## 5. 运行环境与命令

L1/L2 需要服务端依赖与 POSIX 文件描述符守卫（`os.O_NOFOLLOW` 等），请在 **WSL/Linux** 的隔离 venv 中运行；Windows 原生 Python 只适合 `dataset validate` 等纯数据检查。以下命令在仓库根目录执行：

```bash
python -m benchmarks.personal_agent dataset validate
python -m benchmarks.personal_agent l1 run --suite smoke --run-id l1-smoke --timeout 90
python -m benchmarks.personal_agent l1 run --suite smoke --ids decode-01 --run-id l1-one
python -m benchmarks.personal_agent l3 status
python -m benchmarks.personal_agent compare RUN_A RUN_B
python -m benchmarks.personal_agent runs list --layer l2
```

本轮已实际执行（结果见 `reports/`）：

- `dataset validate`：`ok: True`；96 核心 / 80 dev / 16 holdout / 8 扩展 / 18 smoke / 58 来源 / 14 fixtures；fingerprint `8287f132…f8d1`。
- `l1 run --suite smoke`（WSL venv，Python 3.14.4）：18 任务全部执行完整；17/18 `delivered`，1 个按设计 `blocked`（kv-11 深研在 L1 仅验证 draft/confirm/queue，不模拟 Engine 报告）；0 次模型调用、0 费用；judge `not_run`。逐任务与分组见 `reports/l1-smoke-20261223/report.md`。
- 测试：`python -m pytest benchmarks/personal_agent/tests -q` → 见 `reports/pytest-20261223.txt`（包含幂等提交、跨用户隔离、完整工具轨迹、可选证据链接与 resume selection 校验）。

### L2 live（真实 V0 能力评测）

```bash
# 1) 先 dry-run：只读预检与调用量/费用上界估算，不发付费请求、不创建 run 目录
python -m benchmarks.personal_agent l2 dry-run --suite smoke --budget-usd 35 --max-calls 150

# 2) 明确预算后运行（必须显式 --confirm-live；v0.1 并发固定为 1 以保证逐任务费用/调用归因准确）
python -m benchmarks.personal_agent l2 run --suite smoke \
  --budget-usd 35 --max-calls 150 --per-call-ceiling-usd 0.25 \
  --timeout 120 --deep-research-timeout 900 --concurrency 1 \
  --run-id l2-smoke-v0 --confirm-live

# 首轮最小闭环可只跑一个概念任务（最坏 8 次模型调用 ≈ $2.00，上限 8 次）
python -m benchmarks.personal_agent l2 dry-run --suite smoke --ids decode-01 --budget-usd 2 --max-calls 8
python -m benchmarks.personal_agent l2 run --suite smoke --ids decode-01 \
  --budget-usd 2 --max-calls 8 --timeout 120 --run-id l2-v0-single --confirm-live
```

L2 需要的环境变量（只列名称；值从环境读取，不写入任何记录）：

- 模型（必须通过产品现行 ZDR 校验）：`OPENCODE_GO_API_KEY`，或 `WORKBENCH_ANSWER_LLM_API_KEY` + `WORKBENCH_ANSWER_LLM_BASE_URL` + `WORKBENCH_ANSWER_LLM_MODEL`（模型/base 必须属于 `deepseek-v4.1-flash` / `glm-5.3` / `kimi-k2.5` 与 `ZDR_BASE_URLS`；目前预检不接受仅 Gennova 路径）。
- 深研 Engine（可选；缺失时深研任务按 `blocked` 记录而非跳过）：`WORKBENCH_ENGINE_ORIGIN`、`WORKBENCH_ENGINE_TOKEN`。
- 独立 judge（可选）：`PA_BENCH_JUDGE_API_KEY`、`PA_BENCH_JUDGE_BASE_URL`、`PA_BENCH_JUDGE_MODEL`；需兼容 `/chat/completions` 与 `response_format=json_object`。

预算与停止条件：dry-run 同时给出 nominal 与 worst-case 估算。smoke 18 任务的 nominal 为 `38` 次调用（25 次技能阶段调用 + 13 个非技能 turn，按 `--per-call-ceiling-usd 0.25` 约 `$9.50`）；worst-case 按产品 `LoopPolicy.max_paid_sends=8` 给每个非技能 turn 计 8 次、每个技能阶段计 1 次，共 `129` 次调用、按 `$0.25/次` 保守上界 `$32.25`。因此默认建议 `--budget-usd 35 --max-calls 150` 满足 worst-case 核算（`--budget-usd 10` 会触发 `budget_below_dry_run_estimate`）。实际费用/调用以运行中的真实 `wb_agent_calls`/ledger 为准，并在达到任一上限时停止，剩余任务保留为 blocked。并发上限在本版固定为 `1`（串行），避免影响共享资源并保证 `wb_agent_calls`/ledger 逐任务增量归因准确；若传入其他值会直接拒绝。runner 在启动前预检（数据、凭据策略、独立 `--data-dir` 权限、非生产 origin、预算），运行中在达到实际费用/调用上限、超时或配额配置失败时停止，剩余任务以 `blocked` 保留在分母；不会用 L1 结果或伪造分数填补。

**当前环境状态**：没有可用的已审核 ZDR 凭据（仅有 `OPENAI_API_KEY` 指向非 ZDR 网关且 TLS 不通、`DASHSCOPE_API_KEY` 不被产品 ZDR 策略接受），无 Engine、无 judge 配置、本机无运行中的 Website/Engine、线上站点为生产环境不可用。因此本轮 **L2 真实 V0 基线为 blocked，未产生真实能力分数**；dry-run/阻塞记录见 `reports/l2-smoke-dryrun-20261223.json`、`reports/l2-smoke-run-blocked-20261223.json` 与 `reports/V0_BASELINE_STATUS.md`。

### L3 browser（复用说明）

本轮不建设完整浏览器评测平台，只提供 `l3 status` 清单。现有可复用入口：

- `src/pages/WorkbenchSkillRunPanel.browser.test.ts`（`WORKBENCH_CSP_BROWSER=1`）：Chromium 中验证技能产物面板布局、引用、CSP；API 为路由 mock，**不是真实 PA 后端**。
- `src/pages/workbench-csp-browser.test.ts`（`WORKBENCH_CSP_BROWSER=1`）：生产 CSP / sealed workbench gate。
- `src/pages/workbench-ime-browser.test.ts`（`WORKBENCH_IME_BROWSER=1`）：中文输入法交互。
- `src/pages/workbench-phase2c-fullstack-e2e.test.tsx`（`npm run test:workbench-fullstack`）：jsdom + 真实 loopback HTTP fixture；不是 Chromium 渲染，也不等于真实模型流式。

未覆盖的 L3 交互：真实文件上传选择器与失败重试、编辑/重提交、取消/刷新恢复、真实 Turn SSE 流渲染、移动端与真实部署差异。待 `npm ci` 且准备封存构建与 Chromium 后可按 `l3 status` 输出的命令运行；即使运行也不能替代 L2 真实能力分。

## 6. 如何扩充到完整 96 任务 / 新领域

- 当前 96 任务已在 `dataset/` 冻结；扩充新任务或领域（如 RSI）只需向 `dataset/tasks/*.jsonl` 与 `dataset/judges/rubrics.jsonl` 追加记录，保持 `task_id` 唯一、TURN 索引连续、引用存在于 `source_manifest.json`，把新 fixture 放入 `dataset/fixtures/`，同步更新 `smoke_ids.json`、`SHA256SUMS` 与 `dataset/README.md`。**不需要修改 agent 或 runner**。
- 新 domain 目前只需写入任务与 rubric；`dataset.py` 的计数严格校验针对 v0.1（96 任务/八领域/类型计数），扩充完整数据集版本时同步更新校验期望与 `dataset_fingerprint`，并按新指纹重新建 run。
- 新领域/任务先在 development 上验证；保留一部分作为 holdout，不在提示词调优中接触。源材料必须人工或独立原文核实后才纳入 `source_manifest.json`；不能把目录 URL 当作已读证据。

## 7. 已知边界与差距

- **L1 不是能力分数**：它证明真实业务代码在确定性输入下的协议、证据、状态与计费路径；不衡量答案正确性。
- **L2 尚未验证**：真实模型调用、真实计费、真实 Engine 报告与独立 judge 在当前环境均未执行；`SourceSnapshotter` 已实现但未做 58 源全量冻结。
- **L3 未执行**：无浏览器依赖；现有浏览器测试多为 mock/前端本地 fixture，不等同真实部署与 C 端用户体验。
- **API vs 真实网站**：L2 直接调用 Website 的 HTTP/SSE API（与前端同一套后端路由），能覆盖 Turn、技能 run、确认卡、SSE、材料与计费；但不等价于浏览器交互、前端渲染、线上部署配置、CDN/代理、真实用户并发与人工体验。L3 与人工盲审是后续补充，不混入 L2 分数。
- **取消/恢复**：客户端支持 turn cancel、SSE 断开与 run 断点续跑；服务端故障注入、真实网络恢复与幂等重复提交扣费未在真实模型上验证，扩展套件中的故障类任务（如 ext-06 `check_original_receipt`）在 L1 会按未实现模式显式 `blocked`。
- **来源与 rubric 校准**：题库 v0.1 为开发题库，rubric oracle 尚未做专家盲审/校准；开放题允许多种有效方案，当前 judge 提示词已按“需求覆盖/证据/可证伪/边界”设计而非匹配单一答案。

## 8. 本轮交付报告

- `reports/l1-smoke-20261223/report.md|summary.json|manifest.json`：L1 smoke 18 任务协议验证结果与覆盖矩阵。
- `reports/l2-smoke-dryrun-20261223.json`：L2 dry-run 预检、调用/预算估算（blocked: `missing_answer_llm_credentials`）。
- `reports/l2-smoke-run-blocked-20261223.json`：显式预算下 `l2 run --confirm-live` 被预检拦截、未发任何模型请求的记录。
- `reports/pytest-20261223.txt`：离线单测/集成测试日志（34 passed）。
- `reports/V0_BASELINE_STATUS.md`：V0 基线状态、阻塞原因、恢复运行步骤、覆盖矩阵与下一轮建议。
