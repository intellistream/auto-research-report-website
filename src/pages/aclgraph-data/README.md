# ACL Graph 导读校对

修改论文、工程 PR 或研究判断的提交者负责在同一变更中复核对应的导读。评审时沿材料编号检查以下三处。

1. 对照 `method` 或 `optimization`、`effectsAndLimits`，检查 `reading` 中的前后状态、触发条件、计量范围和限制。同步检查 `aclgraph-readings/p*-works.ts` 的节点与连线。区分提案、已验证、不支持和未验证。
2. 逐条打开机制图的「本处证据」与研究机会的「材料依据」。机制说明要能核对动作和对象，结果数字要能核对实验口径。P5 同一材料有多处解读，按关系分别检查 `notes`。
3. 原始摘录使用卡内的 `refId`。前缀 `card:` 专用于引用卡片解读，论文可用 `card:method` 或 `card:design:设计点标题`，工程 PR 可用 `card:optimization` 或 `card:result`。设计点改名时同步更新引用。页面按材料和引用标识取值，内容变更后仍需人工核对语义。

运行 `npx vitest run src/pages/aclgraph` 检查引用、图上定位与正文笔记。只改导读时，用 `node scripts/freeze-analysis-text.mjs` 确认正文版本未变。
