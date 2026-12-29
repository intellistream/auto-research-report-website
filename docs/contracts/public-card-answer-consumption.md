# #275 第三阶段：项目卡片的普通问答正文与引用

固定基线 `76cc247272671359bb8ae6ee22aeff02c009d41f`。本阶段接续[卡片直加项目](./public-card-project-evidence.md)，只实现新增 `card:` 来源的授权正文消费、普通问答引用和对应测试。

## 正文范围与版本

`card-evidence/<SHA256>.json` 新增可选 `content`，包含 `scope=editorial_card`、原卡方法/问题/效果的 `paragraphs` 和按 `refId` 标记的原有 `quoteExcerpt`。内容来自仓库已有 ACL/PD 编辑解读，不下载论文、PDF 或 PR 正文，不把阅读深度或元数据当作全文。新增正文参与整个封存文件的 SHA256；旧文件的含义不改变。

选中整卡时读取该封存版本的编辑正文与摘录；选中页段时只读取同一 `refId` 的摘录，保留原 section、目录 parseVersion、论文指定版本、条件和限制，不能夹带相邻段或全卡正文。正式正文明确说明“站内卡片解读与核验摘录，不含论文全文或 PDF”；原卡 `readDepth` 另行保留，不宣称本轮重新核读论文。结构化未知条件保持未知。

读取继续使用封存清单、文件字节哈希、当前有效来源索引和严格 locator 校验。固定旧文件仍在且来源有效时继续读旧文件；缺失、撤下、篡改、无匹配正文或旧快照仅含元数据时拒绝读取，要求用户重新选择和授权。不能用当前目录的正文补齐旧 pin，也不能静默换成论文新版。正文超过 20,000 字符时拒绝，普通问答预算不足时拒绝请求；两处都不裁掉用户指定段落或适用条件。

## 授权和消费

沿用现有客户端 `kind=project`、`evidenceId`、`pinnedRevision` 指针，不接收客户端正文、定位升级或权限字段。服务端在当前 owner 的当前会话项目内核对 pin，复用项目访问门、`use_public_daily` 开关、源 tombstone 和 EvidenceResolver；项目归属、固定版本和页段必须一致。会话材料仍只持久化指针。

普通问答原有 `turn_scope` 对没有可读正文的项目指针保持 metadata 行为；只有服务端实时解析出编辑正文的卡片进入 references。精确卡片页段沿用有界选区的 `skip_history`，不从历史回答扩展选中范围。正文进入既有 `selectedContent` 必选材料路径，附带权威条件、阅读范围和定位；可选搜索未命中或不可用不会丢掉它。不改分类、科研判断、计费或模型发送策略。

新增来源身份为 `selected-card:<SHA256(canonical target)>`，其中 target 包含 projectId、evidenceId、pinnedRevision、sourceKey 和 locator。`kb_sources.source_type=project_card` 只保存 target 与正文摘要哈希，并把原 `card:` 身份挂为依赖，不保存正文副本。相同指针重复消费幂等；不同项目、不同 pin 或不同定位独立。移除后重加产生新的 pin 身份，不恢复旧回答的授权。

正文在模型发送前、输出/引用边界和历史来源图读取时复验。持久来源图即使没有本轮 chip 或内存正文，也要核对同项目 pin 仍存在、target 未变、原封存正文摘要一致、来源未撤销；关闭来源、撤源、移除 pin 或转到其他项目均不能继续读旧依赖。项目卡片不会通过历史摘要绕过撤权。

## 引用与读取状态

正文与 citationSourceId 通过既有 sourceCatalog 绑定。实际 `resourceId` 引用经服务端校验后输出该封存 ref 的 `sourceUrl`，没有 ref URL 时使用该封存卡片 URL；不猜测 PDF 页码或 HTML 锚点，不改用当前卡片。引用标题带指定论文版本和原页段。沿用现有 Markdown/SSE/历史引用和安全链接组件，未新增客户端来源协议或共享容器。

运行时只在元数据记录 `selectedCardSources` 身份列表；来源面板复验后显示“站内解读与核验摘录”，并区分已准备和已有发送回执的上下文。准备正文不等于模型已发送，也不等于论文已全文读取。正文未复制到工具日志。

卡片引用可选携带 `cardEvidence={readDepth,evidenceLevel,conditions,limitations}`，从同一固定文件和 locator 的权威 Projection 生成。选段只保留该 ref 的等级，整卡等级仍为 null；缺失等级不推断，摘要或元数据核读范围不升级。selectedContent 与 sourceCatalog 均保留这些字段，服务端引用和历史事件透传相同范围；引用详情可展开核查条件、限制并回到原 URL。该对象不含选段正文、pin/项目标识或权限。客户端不能提交此对象建立引用；新运行时复验其内容仍等于原来源。旧事件未提供该对象时仍显示原引用，不回填或猜测等级；旧客户端可忽略这个可选字段，SSE v1 和 Notes v1 不变。

项目默认公开资料开关仍为 true，卡片默认未选。关闭后服务端以 403 `public_source_disabled` 拒绝卡片正文，材料确认、轮次接入和 SSE 均不把该业务拒绝当成登录过期，不自动开启开关或重试发送；前端给出就地说明并保留草稿。已知关闭时不能新增勾选，已选或已失效卡片仍可取消。材料请求按其发起时的项目/公开资料上下文区分完整业务 403 与凭据失效，真正 401、账号撤销及未闭合授权错误的清理保留；旧私有来源通用撤权断言不变。SSE 关闭错误停止读取并重新核对该轮来源，不清空整个会话或变更费用状态。

## 合入交叉点与测试边界

- `public-card-evidence.ts` 扩展封存内容；`project_evidence/public_cards.py` 提取共享的固定文件/定位读取器，原项目证据 Projection 保持不变。原构建/保留规则沿用，不新增 schema 或发布步骤。
- `session_materials.py` 与 `reference_contract.py` 保留卡片项目指针并复用授权；其他来源转换保持原行为。
- `execution.py`、`material_scope.py`、`retrieval_round.py` 仅让经授权卡片正文进入既有普通问答材料路径。它们与 #494 有合入交叉，但分类、判断和账本逻辑未修改。
- `card_evidence.py`、`engine.py`、`source_graph.py`、`conversation_history.py`、`answer_context.py` 接来源依赖与引用。`retrieval_history.py` 仅增加新卡片的真实读取范围/准备状态，合入 #278 时保留这条分支。
- 未修改 #276/#278 的 `WorkbenchAgentWorkspace.tsx`、`workbench-nature-skills.tsx` 或共用前端列表/表格容器；既有 `WorkbenchAgentMessage` 只增加定向测试。
- 测试使用显式 owner/权限和内存 SQLite doubles，实测真实封存读取、项目投影、引用校验、来源图、普通问答入口组合、三种上下文模式的实际序列化和 Markdown 引用绑定，以及前端实际 SSE 解析/链接渲染。另覆盖真实 ACL/PD 全目录 TS→Python 正文桥接与既有英文 PR、RSI、分布式、Notes 回归。
- 本机 macOS 原 guarded store 仍因缺少 `inotify_init1` 在初始化阶段失败；未修改或关闭监听保护。真实 Cookie/CSRF、双账号持久化、完整 HTTP/SSE、真实模型/账本、浏览器视觉、生产与发布流程未验，不可据此关闭整个 #275。
