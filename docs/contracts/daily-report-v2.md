# 日报结构化正文与双版本读取

新稿只填写「问题、方法、效果与边界」，程序按字段决定三色标签和段落位置。附加的论文资料照常排在正文前后。任何字段缺失或派生段落不一致都会报错，不从一段自由文本中猜回三项内容。

## 两条独立路径

|冻结输入|官网报告|视图摘要域|读取行为|
|---|---|---|---|
|`daily-report/0.4`|`schemaVersion: 1`|`pipeline-report-view/4`|保留原导入路径、历史正文、旧前缀解析与旧指针|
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

三字段严格非空、单段，禁止 CR/LF/U+2028/U+2029 与手写角色标题。附加资料也是非空单段。拒绝 `body`、旧字段及未知字段双写，来源只允许无账号密码的 HTTP(S) URL。输入 JSON 拒绝重复键和非有限数字。0.5 冻结件必须显式带 `supplements`（可为空数组）和派生 `paragraphs`，并与审校去留快照、分片身份和来源相互吻合。

唯一顺序是 `supplements(before)` → `问题： + problem` → `优化方法： + method` → `效果与边界： + effect_and_boundary` → `supplements(after)` → `来源：（链接；链接）`。同位置的资料保持数组顺序。`paragraphs` 是只读 `Part[][]`，官网链接键为 `url`，引擎冻结件为 `href`；导入时独立重算并逐项比较，不信任输入派生视图。

## 门禁与坐标

- `scripts/import-pipeline-report.py` 校验 report/manifest、`report_json_sha256`、各产物哈希与大小、编号与图索引、审校绑定及派生行。`--inspect` 不写盘，`--output` 仅写公开目录外，`--publish` 须提供匹配的 `--reviewed-sha256`。合成金样可离线检查/预览，不能发布。
- `research_workbench.report_release.validate_daily_report/validate_report_indexes` 验证新旧 schema，扫描包括未选中历史版本在内的每份报告。热同步器通过其既有 `validate_snapshot` 调用链自动使用此门禁；应随应用发布新版后端 wheel，不能只更新静态文件或同步器脚本。
- `scripts/check-public-pages.mjs` 在既有快照指纹校验之外调用 `checkDailyReportStructure`，同样扫描全部日期/版本目录。
- 前端 `publicEntryRows` 对 v2 只调用按键行生成器，对 v1 保留 `parsePublicEntryParagraph` 原实现。v2 结构失败时读者页显示错误态，不显示自由正文。
- 前后端划词均保留 `/sections/s/blocks/b/paragraphs/p` 的实际索引。角色标题作为界面标签不进入选文，来源仅去掉「来源：」，保留括号、链接文字和顺序。v2 正文不 trim、不重排、不合并；旧版本坐标不迁移到新版本。
- 搜索和流程图索引只读取经过校验的一份 `paragraphs` 正文，绝不递归遍历 `structured` 再索引一次；编号、workId、来源与论文资料保持原样。

## 可复现联测

`scripts/tests/fixtures/daily-report-v05/{sample,empty}` 是跨仓共享金样的逐字副本，包含真实冻结四件套及清单，不依赖引擎安装、网络或临时外部目录。sample 含普通工程、brief 与六项资料论文；empty 为零条。

```sh
python3 -m unittest discover -s scripts
python3 -m pytest -c server/pyproject.toml server/tests/test_daily_report_v2.py
npx vitest run src/pages/daily-report-v2.test.tsx
node --test scripts/tests/daily-report-v2.node.mjs
```

前端测试实际启动 Python 的纯投影模块，与 TypeScript 逐指针、逐码点、逐顺序比较两套金样、额外 Unicode 样例及整个 v1 归档，并核对真实读者 DOM 每条恰三个标签、资料和来源选文一致。后端测试调用真实索引门禁，篡改文件后重新计算文件摘要仍须拒绝。没有跳过或模拟 Linux 存储保护；macOS 全量测试的 Linux 环境限制应单独如实报告。

此应用改动会使原反馈快照的源码指纹失效。发布前须按原流程在官方 Linux 环境生成并提交反馈快照；不要手改指纹、禁用门禁或覆盖旧版本。本地冻结阶段只验证编译和契约，不表示已获发布许可。
