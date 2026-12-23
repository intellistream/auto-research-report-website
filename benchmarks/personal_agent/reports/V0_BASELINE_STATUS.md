# SAGE Personal Agent — V0 Benchmark 基线状态报告

日期：2026-12-23 · 分支：`feat/personal-agent-bench` · 基准仓库版本：`intellistream/auto-research-report-website` `origin/main` `bfdd78a81310ebeb55ec5c46035ca13fc71ae9a0`

## 1. 结论

**本轮没有获得真实 V0 能力分数。** L2 live 评测在当前环境被预检阻塞（缺少已审核 ZDR 模型凭据、无 Engine、无独立 judge），按约束没有发出任何付费模型请求，也没有用 L1 fixture 结果冒充真实模型成绩。

已交付并验证的是完整评测设施与离线协议验证：

- 数据集完整性通过：96 核心任务（80 development + 16 holdout_candidate）+ 8 扩展、58 来源清单、14 fixtures、18 smoke；数据指纹 `8287f132af0f744cbbdc7941d3bb6563bc0b87d686221521084869428a26d8d1`。
- L1 smoke 在真实 `create_app` + 隔离 SQLite/Auth/local-files/material manifest/skill-run/SSE 上跑通 18 个任务：17/18 `delivered`，1 个按设计 `blocked`（kv-11 深研在 L1 只验证 `research_query` 草稿→确认→入队，不模拟 Engine 报告）；`0` 次模型调用、`0` 费用、judge `not_run`。**这是协议验证结果，不是能力分数。**
- 离线单测/集成测试：`34 passed`（日志 `reports/pytest-20261223.txt`；覆盖数据集、SSE 解析、严格 judge JSON 与 MockTransport、失败保留分母、critical failure、证据链接替代方括号引用、resume selection 守卫与 compare 守卫、L2 预检不泄露密钥与数据目录权限检查、材料快照冻结/回执/HTML 转换/私有 URL 拒绝/去重、L1 真实 app 集成、完整事件轨迹落盘、幂等提交同一 turnId、跨用户 404 隔离、L2 真实配置无注入适配器、并发上限校验）。
- L2 dry-run 通过预检流程并正确报告阻塞：`blocked: true`，`blockers: ["missing_answer_llm_credentials"]`；`l2 run --confirm-live --budget-usd 35 --max-calls 150` 同样在启动前被拦截，消息为 `L2 real run blocked by preflight; no model request was sent.`。
- 交付报告：本文件、`l1-smoke-20261223/`、`l2-smoke-dryrun-20261223.json`、`l2-smoke-run-blocked-20261223.json`、`pytest-20261223.txt`。

## 2. 版本与身份

| 项 | 值 |
| --- | --- |
| 基准代码 | `origin/main` `bfdd78a81310ebeb55ec5c46035ca13fc71ae9a0`（server tree `18b6c6f1cb7b31fdb6b6954b45726dd52408ff97`） |
| 本分支 | `feat/personal-agent-bench`（从 `origin/main` 新建；本地旧 `main` `af578c0c` 未使用） |
| PR 状态（调查时） | PR #397 `feat/388-answer-policy` OPEN / `a0849fcf` / 未合并；PR #399 `fix/389-retrieval-timeouts` OPEN / `2f011c32` / base 为 PR397 head；PR #405 `fix/agent-file-continuity` OPEN / `6c1af37e` / base 为 PR399 head；三者均未合并 |
| 实际线上部署（仅记录，不用于评测） | `https://workbench.sage.org.ai/healthz` 的 backend/webSourceCommit 均为 `8d1d68cb0a0d931c522d43c9464cd102b809202e`；线上站点无独立评测数据库/用户，不用于本轮评测 |
| 运行时 | WSL2 Ubuntu，WSL venv Python 3.14.4；server `[dev]` 依赖（fastapi/uvicorn/httpx/pytest 等） |
| 数据集指纹 | `8287f132af0f744cbbdc7941d3bb6563bc0b87d686221521084869428a26d8d1`（`dataset/SHA256SUMS` 的 SHA256） |

## 3. 已执行结果

### 3.1 L1 smoke（协议/证据/状态验证，非能力分）

运行命令：`python -m benchmarks.personal_agent l1 run --suite smoke --run-id l1-smoke-final3 --timeout 90`（结果复制到 `reports/l1-smoke-20261223/`）。

- 计划任务（分母）：18；状态：`completed` 17、`blocked` 1、`failed` 0、`timeout` 0、`unsupported` 0。
- `delivered` 17/18（94.4%）；空答 0；疑似拒答 0；引用率 50.0%（9/18）：要求材料的技能/连续任务出现 `[材料:...]` 引用，纯概念任务与 L1 blocked 深研无引用；settled 10/18（仅普通/深研 turn 有 `settlementState`；技能 run 结算见 receipts/ledger）。
- 唯一阻断：`kv-11`（deep_research）在 L1 完成 `research_query` 草稿/确认/入队（protocol check 通过）后，因不模拟 Engine 报告而记为 `blocked` 并保留在分母。
- 技能链路：8 个技能任务（四技能各 2）全部完成真实上传→preview→confirm-and-start→skill-run→artifact；decode-12 六轮连续任务（含两次技能轮）完成；13 次工具调用均来自真实产品循环（确定性答案适配器仍经真实 turn loop 产生 `tool.called/tool.result`）。
- 耗时（fixture 环境，不是模型延迟基准）：总耗时 mean/P50/P95 = 1519 / 1325 / 5740 ms；首内容 mean/P50/P95 = 1066 / 1115 / 1648 ms；模型调用 0；费用 0。
- 注意：L1 报告中的 `firstContentMs` 受本地确定性 fixture 适配器、本地回环与服务调度影响，**不能用于评估真实模型首 token 延迟**。

### 3.2 L2 dry-run 与阻塞证据

- `l2 dry-run --suite smoke --budget-usd 35 --max-calls 150`：
  - 选中 18 任务。nominal 估算 `estimatedNominalCalls=38`（25 次技能阶段调用 + 13 个非技能 turn），按每次调用上限 `$0.25` 约 `$9.50`；worst-case 按产品 `LoopPolicy.max_paid_sends=8` 给每个非技能 turn 计 8 次、技能阶段各 1 次，得到 `estimatedModelCalls=129`、保守上界 `$32.25`。因此 dry-run 用 `--budget-usd 35 --max-calls 150` 表示预算满足 worst-case 核算；`--budget-usd 10` 会额外触发 `budget_below_dry_run_estimate`。
  - 检查项：`dataset_integrity ok`、`production_guard ok`、`isolated_data_dir ok`、`data_dir_permissions ok`；`answer_llm_policy` 失败（`missing_answer_llm_credentials`）；`deep_research_engine` 未配置（深研任务届时记 blocked）；`judge` 未配置（质量分 `not_run`）。预检记录含脱敏 `runtimeConfig`（模型 `deepseek-v4.1-flash` 默认值、base URL、strictZdr、agentEnabled，无密钥）。
- `l2 run --suite smoke --budget-usd 35 --max-calls 150 --run-id l2-smoke-run-blocked-20261223 --confirm-live --json`：预检拦截，未创建 run 目录、未发模型请求；输出保存为 `reports/l2-smoke-run-blocked-20261223.json`。

### 3.3 阻塞原因（按证据）

| 阻塞 | 事实 |
| --- | --- |
| ZDR 模型凭据缺失 | 环境中无 `OPENCODE_GO_API_KEY`，也无 `WORKBENCH_ANSWER_LLM_API_KEY/BASE_URL/MODEL`；产品现行 `answer_llm.py` 只接受 `ZDR_MODELS={deepseek-v4.1-flash, glm-5.3, kimi-k2.5}` 与 `ZDR_BASE_URLS`，且 `strict_zdr` 默认 True。现有 `OPENAI_API_KEY` 指向一个非 ZDR 网关且探测时 TLS 失败，`DASHSCOPE_API_KEY` 不被产品 ZDR 策略接受；未尝试绕过策略。 |
| 无 Engine | 无 `WORKBENCH_ENGINE_ORIGIN/TOKEN`；本机 8767/8768/8769/5173 无监听；深研任务只能 `blocked`。 |
| 无独立 judge | 无 `PA_BENCH_JUDGE_*`；即使 L2 跑通，rubric 质量分也只能 `not_run`，确定性交付指标仍可统计。 |
| 线上环境不可用 | 线上 `workbench.sage.org.ai` 为生产环境，无独立评测用户/数据库，且禁止影响线上用户；不用于评测。 |
| L3 依赖缺失 | 无 `node_modules` 与 Chromium，未安装未执行；`l3 status` 只复用清单。 |

## 4. 恢复真实 V0 评测的步骤（需用户/管理员提供已授权测试凭据）

1. 在 WSL 隔离 venv 中导出已审核 ZDR 测试凭据（不要把值写入命令历史/文件；只从环境读取），如需深研再配置 Engine，如需质量分再配置独立 judge（建议选用与 PA 不同的模型/提供方）。
2. 先验证真实链路最小闭环（单概念任务按 `LoopPolicy.max_paid_sends=8` 的最坏估算为 8 次调用 ≈ `$2.00`）：
   ```bash
   python -m benchmarks.personal_agent l2 dry-run --suite smoke --ids decode-01 --budget-usd 2 --max-calls 8
   python -m benchmarks.personal_agent l2 run --suite smoke --ids decode-01 \
     --budget-usd 2 --max-calls 8 --timeout 120 --concurrency 1 \
     --run-id l2-v0-single --confirm-live
   ```
   检查 DB 中 `wb_agent_calls`、SSE 文本、费用结算与记录状态，再进入 smoke。
3. 运行完整 smoke（默认串行、显式总预算与停止条件；首次会触发公开来源快照下载/冻结；worst-case 129 次调用 / `$32.25` @ `$0.25`）：
   ```bash
   python -m benchmarks.personal_agent l2 dry-run --suite smoke --budget-usd 35 --max-calls 150
   python -m benchmarks.personal_agent l2 run --suite smoke \
     --budget-usd 35 --max-calls 150 --per-call-ceiling-usd 0.25 \
     --timeout 120 --deep-research-timeout 900 --concurrency 1 \
     --run-id l2-v0-smoke --confirm-live
   ```
   保持原始任务文本与 rubric 不变，保存 `runs/l2/l2-v0-smoke/` 全部原始输出/轨迹/费用；将结果报告复制到 `reports/` 并保留本状态报告。不得因结果不理想修改旧系统或事后调整评分标准。
4. 之后扩展至 development 80 任务（先 dry-run 重算 80 任务调用量与预算），holdout_candidate 仅在冻结后由评测负责人显式解锁运行。

## 5. 覆盖矩阵（本轮实际状态）

| 能力/路径 | 本轮状态与边界 |
| --- | --- |
| L1 普通 turn + SSE + 状态/结算/证据检查 | 已运行 8 概念任务 + 连续任务普通轮；真实 `create_app`/SQLite/HTTP SSE；仅答案适配器为确定性 fixture |
| L1 四项科研技能正式入口 | 已运行 8 技能任务 + 连续任务技能轮；真实 upload→preview→confirm→skill-run→artifact；stage executor 为确定性 fixture，不代表模型质量 |
| L1 深研入口 | 已运行 kv-11：`research_query` 草稿→确认卡→confirm→入队成功；不模拟 Engine 报告，记为 blocked |
| L1 扩展套件（跨会话/项目、多文件、故障回执等） | 数据集校验通过；未在 L1 执行；未实现 turn mode 显式 blocked；故障注入留待后续（仅隔离 fixture） |
| L2 真实模型 V0 能力分 | **blocked**：缺已审核 ZDR 凭据；未发付费请求；无真实成绩 |
| L2 真实材料冻结（58 源） | `SourceSnapshotter` 下载/校验/回执/私有 URL 拒绝/失败 blocked 已实现并有 MockTransport 单测；**未实际全量下载**；58 源码来源目录本轮未重新全文人工复核，需网络、权限与人工/独立原文核实 |
| L2 真实计费/token/费用 | runner 采集 `wb_agent_calls` 与 usage ledger 增量；L1 验证为 0；**未在真实付费调用上验证** |
| L2 独立 judge 质量分 | 固定 rubric prompt、严格 JSON 解析、MockTransport 验证、`not_run` 语义已实现；**未配置/未真实调用** |
| 运行记录、断点续跑、基线比较 | 已实现并测试：manifest（含脱敏 runtimeConfig）/任务原子写、完整 SSE 事件轨迹落盘、`--resume` + suite/split/ids selection 一致守卫、layer/指纹守卫、compare 拒绝跨层/跨指纹 |
| 幂等与跨用户隔离（L1） | 已测试：同 Idempotency-Key 重放返回同一 `turnId`；第二用户访问他人 turn/向他人 session 提交均 404；真实付费环境重复扣费与多用户并发仍未验证 |
| L3 浏览器端（上传/编辑/流式/恢复） | 仅复用清单；无依赖未执行；现有测试为 mock/前端 fixture，不能替代真实后端流与真实 C 端体验 |
| 跨会话记忆/项目隔离/RSI 等扩展 | schema 与扩展题已校验；执行/评测留待下一轮 |

## 6. API 评测与真实网站的差异

- L2 直接调用 Website 生产后端路由（`/api/agent/...`、`/api/research/...`），使用真实 cookie/CSRF、SSE、SQLite 与计费账本，测试的是真实后端行为；但它以隔离通用测试用户运行，**不等同于**线上登录/权限配置、反向代理、前端渲染与交互、真实用户并发、CDN/网络抖动与人工 C 端体验。
- 前端技能确认、材料选择、文件上传、取消/刷新恢复等 UI 行为与 SSE 断线重连只由 L3 覆盖；本轮 L3 未执行。
- 线上部署实际 commit（`8d1d68cb…`）与评测基准 commit（`bfdd78a8…`）不同，且线上不可隔离；因此本轮记录前者仅作环境事实，不把它当作可复现的 V0 评测对象。

## 7. 下一轮建议（基于本轮证据）

1. **先拿到真实 V0 成绩**：提供已审核的 ZDR 测试凭据（以及可选 Engine/judge），按第 4 节先单任务再 smoke 执行；冻结 `runs/l2/` 与报告后，才具备“V0 baseline”的使用条件。
2. **校准 judge 与 rubric**：配置与 PA 不同的独立 judge；对 18 smoke（或抽样）做人工/专家盲审对照，检查 0/1/2 打分与 critical_failure 判定一致性；未校准前只把质量分当参考，不用于对外结论。
3. **冻结 58 源并记录失败**：首次 L2 运行前检查每个 `source_id` 的下载回执（最终 URL、revision、sha256、observed_at、大小）；对 repo_index/HTML/PDF 类型的失败明确记 blocked/unsupported，不替换材料；固定快照后同一版本比较才可复现。
4. **补齐扩展套件故障与状态评测**：在 L1 隔离 fixture 中实现 ext-06 回执丢失/幂等、取消恢复、多文件与跨项目边界等 turn mode 的显式协议测试，不向生产注入故障；L2 只跑真实可复现路径。
5. **L3 与真实 C 端差距**：在 CI/本地有 `node_modules` 与 Chromium 时先运行现有 4 个入口；按需补真实后端联调的浏览器用例（上传、编辑重提、SSE 渲染、刷新恢复），仅复用现有 Playwright 设施，不建设第二套平台。
6. **V0 vs PR #397/#399/#405 的对照**：三者合并后保持同一数据集指纹、同一 rubric 与同一 judge（或人工盲审）运行相同 run；用 `compare` 查看逐任务状态/delivered/quality/耗时/费用变化。holdout 不参与提示词调优。
7. **效率与成本基线**：拿到真实 L2 数据后，再分组统计首内容时间、最终交付时间、模型/工具调用、token 与费用；无工具/薄工具循环对照可在后续独立 run 中加入，不重构现有 PA 架构。
