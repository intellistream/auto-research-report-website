# #275 第一阶段：论文查找与版本定位

本阶段只读，不创建项目关系、不接判断矩阵、不改变普通问答或材料确认。只消费站内已有来源，不查外网、不调用模型。基线为 Website `219c17c50ec68a47b46edd329823403811e2f08e`。

## 共享接口

- `src/features/reader/paper-identity.ts`：`parseArxivId` / `resolvePaperIdentity` / `matchesPaperIdentity`。复用生成的 `PaperIdentity`，Python 权威解析在 `paper_identity.py`，`research_contracts.py` 保留原导出。两端运行同一 `research_contracts_v1.json` 身份夹具。
- `src/features/reader/paper-lookup.ts`：`topicPaperRecord` / `topicPaperRecords` / `dailyPaperRecords` / `lookupPapers`。`PaperLookupRecord` 复用 `ProjectEvidenceItem` 的身份、阅读深度、证据等级、条件、限制及定位字段。
- 全局 `SearchResultItem.evidence` 返回匹配投影；`to` 是站内卡片或日报的回跳位置。ACL、PD 的现有筛选直接调用相同身份解析。
- 日报服务在准备当前发布快照时构建 `ReaderIndex.papers`；`command` 的 `all/topic` 响应新增可选 `papers`。查询阶段不读磁盘、不发网络请求。当前日报的旧修订不进入发现索引。
- 新构建的 `reader/config.json` 设置 `paper_lookup: true`。旧配置保持兼容；静态构建另发出当前发布 key 下的 `papers.json`，静态查询与本地预览使用相同投影。新配置须随匹配的后端和静态资源一起交付。

裸 ID 保留 `version: null` 的查询语义，匹配已收录的各版本；不默认 v1。显式 vN 仅匹配该版本。支持 arXiv 前缀、abs/pdf/html、旧式编号和 URL 片段。来源编号、URL 与证据修订冲突时不产生论文投影；未收录 ID 或版本返回空结果。只有出版社 URL 的卡片仍能按标题发现，版本未提供时保持未知。

阅读深度只按原卡映射；日报摘要为 `metadata`，不根据审稿通过状态升级成全文。自由文本实验条件与限制原样保留，结构化 Conditions 的缺项明确为未知。每条专题引用独立保留 section、等级、checkedAt、sourceRevision、applicability 和 sourceUrl，不把单段的 A 级提升成整篇来源的等级。

## 下一阶段：卡片直加项目

入口可从 `SearchResultItem.evidence`、`topicPaperRecord` 或 `dailyPaperRecords` 取得来源投影，再显式选择项目，调用现有 `WorkbenchProjectEvidenceApi.add(projectId, input)`。不得直接把发现投影当作已经验证的 AddProjectEvidence 请求。

1. 日报投影已有 `sourceKey=daily:<day>@<report-sha>`、`pinnedRevision=<report-sha>` 和 `to` 中的条目号。`locator.section` 当前表示发现条目号；写入前须从该固定报告的真实正文投影构造既有 `pub-sel` anchor。
2. 专题投影的 `to` 固定 problem/card，引用定位保留原 section/refId。写入前须经现有公开来源 resolver 绑定已封存的专题/页面版本及正文 anchor；不要将 cardId/refId 冒充本地文件定位，不要把 arXiv vN 当页面快照哈希。
3. 后端继续用现有 EvidenceResolver 重新核验来源、版本、定位和账号/项目权限；客户端投影不是授权依据。来源存在冲突或无法形成固定正文定位时，应保留明确的缺项，不能静默选最新版本。
4. 沿用现有幂等添加、多项目关系、撤销及来源失效规则，不复制正文，不改 Notes v1 或 `kb_sources.study_id`。卡片按钮、项目选择、跨会话持久化与选入普通问答后的实际回跳由下一阶段验收。

## 本地验证边界

夹具覆盖 FreeToken / SeqMoE / ExactMoE 的别名、相同标题不同版本、冲突、未收录；真实 FreeToken 卡保留 v1、正文重点核读、§3.3 / §4.1 与 CUDA/CANN 平台边界。另测服务端与静态端投影一致性、固定日报版本和查询阶段无 I/O。原英文 PR、RSI、分布式、PD 和 Notes 定位回归继续运行。

macOS 下原 `test_project_evidence.py` 的 43 项在既有控制面迁移初始化中因缺 `inotify_init1` 无法进入测试。未修改该平台代码；其余论文发现、共享契约、reader delivery/lookup 及直接 EvidenceResolver 单测在本机验证，43 项需后续在受支持的 Linux 环境复验。本阶段未进行生产、模型或浏览器验收。
