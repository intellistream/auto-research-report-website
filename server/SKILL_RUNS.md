# 分阶段科研 Skill 运行底座

`paper_reading`、`problem_definition`、`method_design`、`review_diagnosis`
使用 `workflow_specs.py` 的原创工程阶段定义。`deep_research` 保持合同枚举兼容，
继续使用既有深研确认链，不进入这四个本地工作流。

## 执行器接入

通过 `create_app(agent_skill_stage_executor=adapter)` 注入可信的异步执行器。
适配器接收 `StageInput`，返回非空且符合当前阶段种类、长度预算的 `StageResult`。
阶段键为 `(runId, workflowVersion, stage.stageKey, attempt)`；适配器不能自行重试收费请求。
未配置适配器时，创建和恢复接口返回 `503 stage_executor_unavailable`，不会创建积压任务。
存储测试可显式使用路由构造参数 `defer_execution=True`，用于测试排队与单独调度。

本提交不接入真实模型供应商，也不引入引擎 SDK。测试均使用确定性 fake executor，
`model_calls = 0`。未来收费适配器必须复用现有 metered provider/控制面额度账本，
不能只靠本模块阶段账本发起未计费请求。`billable=True` 的适配器在调用前会持久化
`unknown_pending`；超时、进程崩溃或未知返回时禁止自动重发。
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
本地执行器只读取已选择且实际存在的 `locationId`，消费回执记录读取正文的 digest。
只有元数据而没有本地正文位置的材料记为 `excluded`，不会声称读过全文。
既有远端深研私有材料仍为 `not_sent / engine_materials_unsupported`。
精读产物始终显式标明“视觉未核查”。

产物按 `source_excerpt` 保存，沿用来源期限，每次读取同时检查源与上游来源期限。
当前无法证明段落边界，因此来源到期、撤权、删除时清空整份衍生正文、checkpoint
及事件缓存，保留无敏感正文的删除收据和 `source.revoked` 事件。
既有来源撤销、项目删除、会话删除、授权 epoch 更新及恢复日志重放均接入清理钩子。

SSE 每次投递只读取已经提交的事件表，不保留正文内存广播缓存。持久事件窗口默认
900 秒、512 条；seq 在窗口清理和隐私删除后继续递增。
`Last-Event-ID` 可续读；窗口不足返回 `snapshot_required` 和快照地址，
不改变 `sourceRedacted`。每次连接及投递前重新鉴权，失效连接关闭，重连返回 401。
