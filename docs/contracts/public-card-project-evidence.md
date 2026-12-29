# #275 第二阶段：从公开卡片加入指定项目

基于第一阶段固定提交 `e65e089b2e59e826fac31d6ad771196cde8a9bc1`，保留原分支，在 `feat/275b-direct-project-evidence` 续做。本阶段只接来源收集，不改判断矩阵、四技能或材料确认容器。

## 入口和授权

`PublicProjectEvidenceEntry` 是专题详情、日报条目与全局搜索结果共用的独立入口。打开时读取已有项目与固定来源；优先保留本次会话已选项目，否则采用研究助手已选项目。项目不在首批时按 ID 再核验读取，项目列表支持继续加载，重试不丢选择。不自动选择新项目，不创建或移动会话。

明确选择项目和可选的专题页段，勾选授权后才调用既有 `WorkbenchProjectEvidenceApi.add`。成功必须得到有效项目证据回执；网络/权限/版本错误均不报成功，不自动重试写入。API、Cookie、CSRF、会话检查及后端 owner/project 校验继续复用原服务。未登录仅提供登录回跳；viewer、read_only 和静态站不提供写操作。会话清理、权限变化、卸载会取消请求并丢弃旧回执。一次会话中的项目偏好只驻留内存，账号清理时移除。

## 固定来源

- 专题：Vite 构建导出 `card-evidence/<SHA256>.json` 和当前 `index.json`。索引只声明当前有效 sourceKey，文件哈希固定版本；后端只读取网站封存文件清单中、字节哈希核验通过的元数据，不信任客户端的阅读深度、条件、等级或限制。
- `sourceKey=card:<topic>:<problem>:<card>`；`pinnedRevision` 是封存目录的内容 SHA256。页段取原 `evidenceRefs`，选择具体引用时保留原 section、refId 与目录版本，不冒充本地文件的页码。整卡保留全部引用定位、适用条件、版本和核查日期；整卡等级保持未知，单段等级不能提升成全篇等级。缺失 arXiv 版本时不能加入项目，出版社来源则明确保持论文版本未知、固定其收录记录。
- 日报：固定 `daily:<day>@<report-sha>`，从该报告的既有 `prepareDaily` 正文投影生成 `pub-sel` anchor，保留 Unicode 码点与原始 paragraphIndex。正文的条件和边界一并定位，实验补充条件也保留在证据限制；阅读深度固定为 metadata。后端用原 PublicSourceResolver 复验同一封存报告与 anchor，不按搜索结果显示文字建证据。
- 同项目＋来源＋版本＋定位沿用原唯一键；重复提交回到原记录，不覆盖先前元数据，不复制 PDF 或正文。跨项目关系独立；移除仍在原证据列表内经既有 If-Match 删除，重复加入不会额外生成可能误删原关联的“撤销”动作。

项目列表来源支持回跳：日报沿用原 Notes 路由与固定版本/选区；专题从该证据的封存目录读取原始论文/PR URL，选段时优先使用该段原文 URL，缺失固定文件或定位不一致时不回退到最新版本。实验条件的自由文本原样保留；结构化 Conditions 未知字段不猜测。

## 发布数据保留

`retain-web-assets.mjs` 在既有已核验前版收据/256 MiB 总预算下传递所有历史哈希命名的 card-evidence JSON；当前 index 不继承。打包时仍须沿原流程提供已核验的前版收据。旧版本不会被新的目录版本替换；来源从当前 index 撤下、owner 来源撤权、文件缺失/篡改均拒绝继续读取。缺少前版收据或超过既有预算时不能声称历史 pin 可用，需要发布阶段处理；本棒不执行发布。

## 交叉文件与验证边界

- `AclGraphCardModal.tsx`、`DailyReportReader.tsx`、`CommandSearchModal.tsx` 仅插入独立入口，不更改选区/正文协议。
- `WorkbenchResearchSource.tsx` 仅包装固定版本回跳；它被 #276/#278 引用，需随原列表/表格回归。未改 `WorkbenchAgentWorkspace.tsx`、`workbench-nature-skills.tsx`、判断/四技能共享容器。
- `project_evidence/{resolver,store}.py` 只为 `card:` 来源增加封存适配与权威元数据，沿用原鉴权、幂等及撤源机制；普通来源没有新的元数据覆盖行为。未改 schema 或 Notes v1。
- 单测涵盖实际 ACL/PD 全目录的 TS→Python 解析与证据契约、FreeToken v1/§3.3/§4.1/CANN 边界、原生日报 v1/v2 anchor、授权/错误/迟到回执、幂等多项目、撤下/篡改/版本冲突、来源回跳与跨发布保留。
- 后端 pin 单元使用显式内存 SQLite double，只验证 `_pin`，不替代真实 Cookie、双账号、权限撤回、刷新/跨会话和删除依赖的整体验收。原 `test_project_evidence.py` 在 macOS 首例仍因 `inotify_init1` 初始化失败；未替换或关闭监听保护。真实数据库权限回归需另棒 Linux 复验。
- 本棒通过本地 Vite workbench 构建，未运行浏览器、完整发布前 freeze/候选封装、真实账号/模型或生产操作；不能据此关闭 #275。现有普通问答对新增 `card:` 来源正文的消费不在本棒改动范围，仍需后续验收；本阶段完成收集与固定原文回跳。
