# 分阶段科研 Skill 运行底座

`paper_reading`、`problem_definition`、`method_design`、`review_diagnosis`
使用 `workflow_specs.py` 的原创工程阶段定义。`deep_research` 保持合同枚举兼容，
继续使用既有深研确认链，不进入这四个本地工作流。

## 执行器接入

站内 v4 Agent 启用且 `config.answer_llm.configured` 时，`create_app()` 自动装配
`NatureSkillExecutor`。它与普通问答共用 `WORKBENCH_ANSWER_LLM_*` 配置及
`OPENCODE_GO_API_KEY` 凭据回落源，使用既有 OpenCode Go SSE 客户端，保持同一模型、
网关、代理与 ZDR 策略；不切换模型、不重试模型 HTTP，也不引入引擎 SDK。
仅允许现有客户端审核的 ZDR 模型/网关组合，即使操作员为其他用途关闭 strict_zdr，
科研执行器也不会向未审核组合发送材料。普通问答行为保持不变。

仍可通过 `create_app(agent_skill_stage_executor=adapter)` 注入可信的异步执行器；
显式传 `False` 关闭自动装配。离线未配置凭据或显式关闭时仍返回
`503 stage_executor_unavailable`。
适配器接收 `StageInput`，返回非空且符合当前阶段种类、长度预算的 `StageResult`。
阶段键为 `(runId, workflowVersion, stage.stageKey, attempt)`；适配器不能自行重试收费请求。
未配置适配器时，创建和恢复接口返回 `503 stage_executor_unavailable`，不会创建积压任务。
存储测试可显式使用路由构造参数 `defer_execution=True`，用于测试排队与单独调度。

每个 Nature 阶段尝试以 run/version/stage/attempt 的摘要为身份，在既有 Track 2
成员账本与全站预算中预留完整请求字节估算、输出 token 和保守费用上限。
控制面只保存摘要、模型身份和用量标量，不复制查询、材料或模型正文，也不向聊天写入虚构消息。
每日次数按阶段尝试计；失败但已计费的阶段仍计入实际用量。发送前重新验证租约、取消、
会话授权、来源版本/冷热权限与额度，不能用一次创建时的额度检查代替模型发送门禁。

`NatureSkillExecutor` 在真正的客户端 `before_send` 中将财务意图及阶段标为
`unknown_pending`。发送后中断、无权威 token/list_cost 或进程崩溃时保留待核销状态，
显式恢复返回 `409 billing_reconciliation_required`，不伪造零费用。
仅 transport 明确未发送或自身发送门禁尚未返回时可以释放零费用预留；发送前超时可
恢复剩余阶段。HTTP 已关闭的未知请求只释放并发槽，成员/全站财务预留继续保留。
收到权威回执后先结算费用，再验证输出；空正文、超长正文、缺少阶段结构、空话或
引用未注入的材料定位均失败，不会因产物失败隐藏已知费用。取消/撤权后的晚到费用
仍可结算，不能借结算路径写入产物或恢复旧租约。

新增验收使用真实客户端协议解析与确定性 `httpx.MockTransport` 响应，
`model_calls = 0`，没有真实付费模型验收。
费用核销需可信服务处理；本提交没有面向客户端的账本修改或核销接口。

## 运行与恢复

所有 SQLite 操作均为线程内同步事务，由异步 API/runner 通过 `asyncio.to_thread`
调用。控制库先加锁，再进入 owner 私库；连接不跨 `await`。
租约使用随机 token、递增 epoch 和有效期限。每个写事务先做带 token/epoch 的
条件更新取得 fencing 资格，锁持续到阶段账本、产物、依赖和事件全部提交。
产物和尝试账本的新增也使用带 token/epoch 条件的 `INSERT ... SELECT`。
取消、隐私删除会立即使旧租约失效，晚到结果不能覆盖新状态。

阶段超时保留已完成阶段，返回 `partial + completedStages + nextStage`。
恢复必须显式提供 `expectedRevision` 和新的 `requestKey`，并重新检查权限、来源和额度。
只运行剩余阶段，每个阶段最多 `1 + maxBoundedLoops` 次尝试；到达上限后失败。
进程重启不自动重发任务；运行中租约过期后由用户显式恢复。
默认每阶段执行时限 60 秒，服务端可覆盖；必须低于配置的请求预算并留下至少 5 秒落盘余量。
心跳续租只更新活动时间，不改 phase。

## 材料、隐私与事件

每次读取都重验认证会话、项目 owner、材料 digest、固定版本、来源权限及依赖。
确认并启动后，问题、授权摘录和前序产物会发送至审核通过的远端 ZDR 模型。零留存不等于本地推理。
精确选段优先。整份已解析文件按段落顺序选取，保留真实位置和页码，每个来源最多 8 段，总计最多 24 段。
报告只读取已授权的直接正文摘录。单段回执摘要覆盖正文，多段覆盖按发送顺序排列的规范 JSON 摘录数组。
Nature 阶段只在发送门禁确认本次实际注入后记 `consumed`；digest 对应实际发送的
UTF-8 摘录，不冒充完整原文 digest。单条摘录最多 12,000 字节，全部摘录最多
36,000 字节，前序已落盘产物正文最多 24,000 字节，问题最多 4,000 字节，
另受共享客户端完整请求字节数与上下文窗口限制。截断标志随上下文传给模型。
前序产物必须属于本 run、当前仍可读，不能被当作独立证据；未选中段落不会自动注入。
只有元数据而没有本地正文位置的材料记为 `excluded`，不会声称读过全文。
既有远端深研私有材料仍为 `not_sent / engine_materials_unsupported`。
精读产物始终显式标明“视觉未核查”。

`nature_skill_prompts.py` 将 Item 109 原创科研规范映射到现有 v1 的全部 10 个阶段：
论文精读统一采用五部分中文结构：问题与动机（问题是什么、为什么重要）、
现有工作的不足（对比表与共同缺口）、核心想法与设计（一句话核心想法与逐项对应挑战的
详细设计）、实验与结果（设置、主结果、消融与边界）、总结与边界（核心结论、启发与局限）；
组会 PPT 大纲按同一结构整理 12–16 页。定义问题使用现实边界线、限制墙和
六字段路线卡，允许“近邻已解决，建议撤回”；方法设计使用同预算强基线和最小先否证
计划；审稿逐条盘点主张/证据并形成意见与回应建议。只输出 Markdown 大纲，不生成
`.pptx`，不执行实验，不捏造提升数字、原图数据或未指定会议的分数。
结构和定位校验不能替代科研人员对论证有效性与证据支持程度的审阅。

产物按 `source_excerpt` 保存，沿用来源期限，每次读取同时检查源与上游来源期限。
当前无法证明段落边界，因此来源到期、撤权、删除时清空整份衍生正文、checkpoint
及事件缓存，保留无敏感正文的删除收据和 `source.revoked` 事件。
既有来源撤销、项目删除、会话删除、授权 epoch 更新及恢复日志重放均接入清理钩子。

SSE 每次投递只读取已经提交的事件表，不保留正文内存广播缓存。持久事件窗口默认
900 秒、512 条；seq 在窗口清理和隐私删除后继续递增。
`Last-Event-ID` 可续读；窗口不足返回 `snapshot_required` 和快照地址，
不改变 `sourceRedacted`。每次连接及投递前重新鉴权，失效连接关闭，重连返回 401。

冻结的 research-v2 计划以可选的 reportContractVersion=2 标记新版五部分契约；缺失字段按历史兼容模式核验，支持上一代主干五节及更早阅读限制结构，不改写已存正文或 SQLite 表结构。
成稿的关键节、cited、located 与正文渲染共用同一批有字符位置、章节与真实包内定位结果的引文记录。引用式链接、定义、代码和跨行数学属于受保护文本。
选定技能后的冻结及组包保留最小证据与草稿空间，容纳不下时返回 packet_budget_exhausted（上下文不足以容纳最小证据包）；输出额度与框架余量保持冻结值。literal_sid 表示引文编号仍为占位符。PPT 格式错误仅在 finish=stop 时升级，不覆盖 billing_unknown/reconcile 等终态。

公共材料预览尚未选择技能，保持原快照摘要口径；技能专属容量检查在冻结与组包时执行。packet_budget_exhausted 的 reason 区分 packet_query_too_long（问题过长）、packet_output_too_large（输出额度过大）和 packet_material_too_large（材料及必要上下文无法装入），运行核验保留该原因，详情展示中文。实际 PPT 大纲的缺节/跳节仍硬拒绝；旧适配器的普通阶段正文保留 heading_missing 软诊断，不因没有页面结构而中止事实继承或已付费正文保存。
CommonMark 代码、HTML、注释和链接节点不参与正文引文绑定；未闭合行内数学保护到行末，未闭合块级数学保护到文末。材料标签整组消费，非法外层不能借内部 SID 修复；页范围按页记录，同页全部授权 SID 都保留在 cited。

## 四技能引用项目判断（#278）

1. 用当前账号请求 `GET /api/agent/projects/{projectId}/judgments?lifecycle=active`，
   按 `nextCursor` 翻页。只允许用户主动勾选当前修订，跳过 `needsReview` 或
   `dependencyIssues` 非空的卡片。切账号、项目、会话或更换修订时清空选择并重新预览。
2. 将可选字段 `"judgmentRefs":[{"judgmentId":"<卡片 id>","revision":2}]` 放入
   `POST /api/agent/sessions/{sessionId}/research-materials/preview` 的原请求体。
   直接创建 `/api/agent/sessions/{sessionId}/material-manifests` 时仅 `local_skill`
   可用。最多 8 个不同判断，服务端投影合计最多 16 KiB UTF-8。超限请缩小选择。
   不传或传空数组沿用原摘要。判断中的证据 ID 不会增加授权摘录。
3. 展示 `view.manifest.judgmentRefs` 对应的原修订、条件和状态。用户确认后按原接口
   `POST /api/agent/sessions/{sessionId}/material-manifests/{manifestId}/confirm-and-start`
   传 `expectedDigest=scopeDigest` 和原确认字段。不要在启动请求中增补判断或重用
   已改变选择的 requestKey。失效时重新预览，禁止自动换版。
4. `GET /api/agent/skill-runs/{runId}` 返回 `judgmentRefs`、`judgmentsNeedReview`。
   `GET /api/agent/skill-runs/{runId}/artifacts/{artifactId}` 返回 `judgmentIds`、
   `judgmentRefs` 和 `readLimitations`。用原判断列表加
   `?includeHistory=true&judgmentId=<id>` 按修订号追溯。出现 `judgment_changed`
   或需复核时仅展示历史，停止续跑。撤权或删除后清掉本地副本和预览。
   这些字段记录本次选择，不能证明模型正确理解判断，也不触发任何判断写入。

联调需验证四入口显式选择与空选择、切账号/项目、确认后改版、撤回、来源撤权、
历史导出及断线恢复。上线前另用固定材料和版本盲评条件保真、反证与允许放弃，
并独立核对 #274 的深研材料消费回执。离线接口测试不能代替上述验收。

### 定点追问与运行回执

- 从 `GET /api/agent/sessions/{sid}/research-turns` 读取原稿。含判断的条目提供
  `judgmentRefs` 和 `scopeDigest`。对 `ask / challenge / revise / append_ablation`
  每次均先展示原修订、条件、关联反证及实验，说明将再次发送判断和原稿选段。
  只有用户本轮确认后，才在同路径 POST 的原字段之外提交完整、同序的
  `judgmentRefs` 和 `expectedDigest=scopeDigest`。禁止默认勾选或自动补发。
  无判断时省略两字段，也可传空引用数组。不接受借追问扩选。
- 收到 409 `judgment_confirmation_required` 时刷新历史并重新确认。若用户不希望
  发送全部原判断，应重新预览材料并另开独立运行，不传原段落、反证或其他衍生内容。
  断线重试沿用原请求键及完整请求。改选另用新键。收到 `judgment_changed`、
  `judgmentsNeedReview=true` 或撤权时禁用接受、继续和复用。已保存历史稿仅可追溯。
  发送前和提交结果时分别重验。提交前漂移不新增产物，已发生的费用照实结算。
- 追问丢失本地键时，仍需重新输入并确认。服务端在同一写事务内按所属账号、
  项目、会话、父运行、文稿修订、段落、意图、问题及固定判断范围匹配已接收请求。
  同键同请求返回原运行。异键命中返回 409 `matching_turn` 和 `detail.runId`，
  不创建任务或预留费用。客户端从授权历史查看原运行，不自动重发。
  仅在用户明确另开相同一轮时，用新键、重新确认的请求体和查询参数
  `?after=<最近匹配的运行ID>` 提交。若已有另一标签抢先新建则返回最新匹配；
  若正文与指定原运行不符则拒绝。未知费用仍须先核销。
- 展示当前 `SkillRunView.receipts`。按运行、阶段和尝试保存摘录摘要，展示本运行
  最近已证实纳入的阶段。新追问排队时为 `not_sent`。未发送的重试不覆盖之前的纳入。
  `failed/delivery_unconfirmed` 表示待核实，`failed/legacy_receipt_unverified`
  表示旧稿缺少独立记录。历史事实沿用见覆盖说明。判断引用仅记录选择。
- 与 #274 共用材料清单、预览摘要和契约。清单上的状态不能作为本次运行回执。
  本地摘录的 `consumed` 仅说明进入已确认的请求，不证明模型理解，也不能用作深研
  Engine 接收或纳入的依据。深研仍须按自己的执行身份和范围独立对账。
