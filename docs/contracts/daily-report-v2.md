# 日报结构化正文与双版本读取

新稿只填写「问题、方法、效果与边界」，程序按字段决定三色标签和段落位置。附加的论文资料照常排在正文前后。任何字段缺失或派生段落不一致都会报错，不从一段自由文本中猜回三项内容。

## 两条独立路径

|冻结输入|官网报告|视图摘要域|读取行为|
|---|---|---|---|
|`daily-report/0.4`|`schemaVersion: 1`|`pipeline-report-view/4`|保留旧读取/inspect、历史正文、旧前缀解析与旧指针；禁止写入新的 v1 快照|
|`daily-report/0.5`|`schemaVersion: 2`|`pipeline-report-view/5`|强校验后按字段渲染，拒绝回退|

`catalog.json` 仍为 `schemaVersion: 1`，新版本只追加到版本列表，不覆盖旧文件。新增视图摘要域绑定冻结 JSON、流程图摘要和状态，不与旧 `/4` 版本同址。发布复核指纹还绑定 manifest 及全部六个产物的摘要。

v2 entry 在既有 `kind/number/title/workId/paragraphs/brief` 等字段之外，必带：

```ts
structured: { problem: string; method: string; effect_and_boundary: string };
supplements: Array<{
  kind: "paper_title" | "authors" | "affiliations" | "attribution_note" | "beginner_guide" | "experiment_setup";
  text: string;
  position: "before" | "after";
}>;
source_links: Array<{ label: string; url: string }>;
```

三字段须有可见基字符，纯空白、控制/格式字符、孤立组合标记、变体选择符和无字形填充符不能充数。拒绝 Python splitlines 全集十种换行。开头角色检测仅规范化候选，支持 NFKC、不可见修饰、列表符、成对括号及粗体装饰；正常句中的角色词不会触发拒绝。字节与坐标不改写。附加资料也是非空单段。拒绝 `body`、旧字段及未知字段双写，来源只允许无账号密码、有效主机/端口的 HTTP(S) URL。输入 JSON 拒绝重复键和非有限数字。0.5 冻结件必须显式带 `reader_notes`、每个保留审校项的 `supplements`、content.supplements 和派生 `paragraphs`，并与审校去留快照、分片身份和来源相互吻合；日期必须是原生 ISO 字符串。

两语言读取同一份 `daily_text_rules.json`（固定 Unicode 15.0 分类范围、角色名、括号和换行定义），并实际交叉运行 `docs/contracts/daily-text-cases.json`，避免运行时 Unicode/空白集差异。维护规则表须使用 Python 3.12：`python3.12 scripts/generate-daily-contract-assets.py text`，生成后审阅差异。

唯一顺序是 `supplements(before)` → `问题： + problem` → `优化方法： + method` → `效果与边界： + effect_and_boundary` → `supplements(after)` → `来源：（链接；链接）`。同位置的资料保持数组顺序。`paragraphs` 是只读 `Part[][]`，官网链接键为 `url`，引擎冻结件为 `href`；导入时独立重算并逐项比较，不信任输入派生视图。

## 门禁与坐标

- `scripts/import-pipeline-report.py` 校验 report/manifest、`report_json_sha256`、各产物哈希与原生整数大小、编号与图索引、审校绑定及派生行；终验清单键必须完整且闭合，三个日期一致，状态仅 `completed_program_checks`，审批保持 `publication_ready=false/human_signoff_required=true`，检查项与固定渲染信息完整且无类型强转。发复核指纹前真实解码 PNG（尺寸/非空白），核对 numbers，按受控母版和编号位置重建 SVG，解包/解析 OOXML 并逐条核对受控正文、来源及内嵌流程图，解析 Markdown 并核对日期、编号、三段、资料和来源。重算摘要不能替代这些内容核验。Pillow 和 markdown-it-py 是显式的 wheel 依赖，CI 脚本测试使用已装依赖的 backend venv。`--inspect` 不写盘，`--output` 仅写公开目录外，`--publish` 须提供匹配的 `--reviewed-sha256`。合成金样可离线检查/预览，不能发布。
- `research_workbench.report_release.validate_daily_report/validate_report_indexes` 验证新旧 schema，扫描包括未选中历史版本在内的每份报告。热同步器通过其既有 `validate_snapshot` 调用链自动使用此门禁；应随应用发布新版后端 wheel，不能只更新静态文件或同步器脚本。
- `scripts/check-public-pages.mjs` 在既有快照指纹校验之外调用 `checkDailyReportStructure`，同样扫描全部日期/版本目录。
- 旧版原始字节通过 wheel 内 `legacy_daily_v1.json` 锁定日期、版本和 report.json SHA-256，目前是 61 期 88 版，包含 PR #426 的 2026-12-18 与 2026-12-21 两份历史修订。导入写入、索引、密封同步和 Node 文件门禁均核验该清单。剥掉所有新版字段、重复使用已批准的旧身份或只改空白也不能绕过。生成脚本不会在发布时自动运行：`python3 scripts/generate-daily-contract-assets.py legacy --expected-days 61 --expected-versions 88`。只能从审过的归档树确定性生成并审阅清单，不能把未审新稿登记成历史 v1。新发布须为 0.5/v2，应用和引擎格式切换应放在同一受控窗口。
- 前端 `publicEntryRows` 对 v2 只调用按键行生成器，对 v1 保留 `parsePublicEntryParagraph` 原实现。v2 结构失败时读者页显示错误态，不显示自由正文。
- 前后端划词均保留 `/sections/s/blocks/b/paragraphs/p` 的实际索引。角色标题作为界面标签不进入选文，来源仅去掉「来源：」，保留括号、链接文字和顺序。v2 正文不 trim、不重排、不合并；旧版本坐标不迁移到新版本。
- 搜索和流程图索引只读取经过校验的一份 `paragraphs` 正文，绝不递归遍历 `structured` 再索引一次；编号、workId、来源与论文资料保持原样。
- v2 编号及 workId 唯一，按来源校验连续编号、章节及计数；当前报告的每条工程 flow-index 记录必须逐字段、逐顺序一致，论文不进入流程图。章节导语的原文 span 绑定原有 parts 指针，界面前缀在指针之外，不会混入划词正文。

## 可复现联测

`scripts/tests/fixtures/daily-report-v05/{sample,empty}` 是引擎最终 `917f70b8` 的 v2 共享金样逐字副本，另同步两份 Schema、契约摘要和引擎冻结回执；测试将这 17 份输入的摘要逐一绑定到回执及精确引擎提交，不依赖引擎安装、网络或外部临时目录。sample 含普通工程、brief 与六项资料论文；empty 为零条。两个 `.website.json` 是经真实导入门禁生成的前端测试投影，Python 测试逐项核对；前端测试不因此依赖 Python 图像/Markdown 库。冻结回执用于验证共享测试输入的来源，正常导入仍独立检查六个产物的真实内容，不把可改写的同包摘要当作终验证明。

```sh
python3 -m unittest discover -s scripts
python3 -m pytest -c server/pyproject.toml server/tests/test_daily_report_v2.py
npx vitest run src/pages/daily-report-v2.test.tsx
node --test scripts/tests/daily-report-v2.node.mjs
```

前端测试实际启动 Python 的纯投影模块，与 TypeScript 逐指针、逐码点、逐顺序比较两套金样、额外 Unicode 样例及整个 v1 归档，并核对真实读者 DOM 每条恰三个标签、资料和来源选文一致。后端测试调用真实索引门禁，篡改文件后重新计算文件摘要仍须拒绝。没有跳过或模拟 Linux 存储保护；macOS 全量测试的 Linux 环境限制应单独如实报告。

此应用改动会使原反馈快照的源码指纹失效。发布前须按原流程在官方 Linux 环境生成并提交反馈快照；不要手改指纹、禁用门禁或覆盖旧版本。本地冻结阶段只验证编译和契约，不表示已获发布许可。

## 终验内容与完整索引闭环

PNG 先按白底真实 alpha 合成，不能直接去掉 alpha。`daily_flow_pixels.py` 检查全图墨迹密度、每个固定标题区域、每个活动编号槽及同排每个编号的独立区域和末位数字区域；空槽必须没有编号墨迹。检查基于已与母版逐项比较的 SVG，图片与 numbers 必须同时表达正常期/空期。DOCX 中唯一流程图还须与已核验的 PNG 原始字节一致。

当前批准的固定配置是 `resvg-py 0.5.0`、2200×2100、`skip_system_fonts=true`、`Heiti SC`，字体名 `msyh.ttc`、SHA-256 `c2ce69631a8100d77e8174da0f719ceff8c6196b9b2abba35e8feb4114138cc5`。这是权威金样中的确切组合；任意 family、占位摘要或未经审核的字体组合不能通过。40px 编号字形的固定 advance 度量与该指纹绑定；运行时不读取系统字体、不调用外部渲染命令、不比较两平台重新渲染的逐字节像素。新批准字体需要通过代码审阅同时增加真实指纹、family、度量及正反例，不自动信任提交包自述的渲染配置。

`daily_export_contract.py` 从冻结字段独立列出完整可见段落、标题层级、摘要、章节、分组、条目、三段、资料、来源及图片位置，Word/Markdown 每一个节点都必须被消费，不能仅在已知条目起点局部比对。Word 解析默认/继承/linked 样式及直接格式，正文固定黑色或真实超链接蓝色 `0563C1`，白色背景，拒绝隐藏、非白底纹、高亮、主题覆盖和透明文字效果。无需桌面 Word。正常摘要可以复述标题文字，真实 `w:tab` 与同一原始文本一致。

v2 章节 key 必须属于受控枚举、唯一且按原有顺序排列；可缺少 flow（离线无图报告），不能把内容卡片藏进 summary/flow。summary 仅含摘要段，flow 不含正文 block，内容章节仅含段落、工程分组及条目（论文不分组）。导语块必须唯一、处于原始索引 0，拼接原文与 section.intro 全等，界面与证据投影都使用该块的原文。v1 继续使用锁定旧快照，不套用新版结构限制。

`daily_archive_projection.py` 是写入器与密封校验器共用的唯一 flow-index 投影，直接枚举全部原始条目；论文仍不进入工程 entries，论文导语可进入 chapters。每条工程的 searchText/originalTitle 和完整有序 chapters（含 intro/sources/workIds）都从原文与受控题表重算，完整数组逐项比较。wheel 内的 `daily_pr_search_titles.json` 与 `data/pr-search-titles.json` 有逐字一致性回归；更新已审题表时须同步该资源。导入器写任何文件之前，也先按磁盘原始字节复验目标 catalog 中所有保留的 v1 版本，不能通过预置坏旧档绕开只读白名单。

流程图还必须有至少 95% 浅色背景、合理的深字密度，各标题区须同时有浅底和深字；八个固定框的四边分别验框线分布。编号使用随 wheel 提供的 `daily_flow_glyphs.json`，覆盖批准配置的 A/V/P、0–9 和连接号。按每行实测字迹列切分字符，检查字符总数、顺序、居中范围、物理宽高及归一化轮廓与全部候选的 Dice 相似度；期望字符得分至少 0.72，且比其他候选高至少 0.04，不能让 V1 代替 V2。切分不会累积取整字宽误差；正常期/空期都适用背景和对比度检查，SVG 原始文本独立按冻结母版核对，不改写输入。

字形资源绑定已批准字体摘要、family、40px 和固定度量。运行时与所有普通测试只读取随包模板，不读取本机字体；`scripts/generate-daily-flow-glyphs.py` 仅供审核新资源时显式提供批准字体生成，并在写出前校验字体摘要/face/advance，不自动查找系统字体。CI 和正常导入不运行生成器。

可选 `--proof-directory` 使用批准的 resvg-py 0.5.0 冻结真实渲染正例。随仓 `scripts/tests/fixtures/daily-flow-glyphs/` 保存覆盖全部数字的 48 个多节点编号及 200 个编号的压缩区间图，绑定 SVG、numbers、PNG 摘要与渲染配置；测试仅读取这些固定输入，不重绘或加载字体。

Word 所有受控直接/默认/继承样式的 `w:sz`、`w:szCs` 均限制为半磅值 14–72，`w:w` 水平缩放限制为 80–150；属性顺序不影响检查。当前两份权威模板实际字号区间 16–52，没有水平缩放设置。发布前还要求目标 catalog 的每条 versions 非空且版本 ID 唯一，current 精确属于该列表，随后按原始字节复验全部保留版本。

summary/flow 章节不得携带非空 intro，也不得有 chapterIntro=true；真实内容章节仍使用唯一首段导语及原指针。前端所有挂载回归都断言 DOM 指针无重复，并与 projectDaily 一对一全等，继续覆盖全部 61 期 88 版旧档的 11,285 个指针与 605 个章节导语。
