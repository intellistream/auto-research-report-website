# #174 引用标注复算

GitHub 审阅入口见 [README.md](README.md) 和 [逐条标注表](annotations.md)。任意检出本 PR 的网站仓库根目录都可运行下方相对路径命令；不要求使用取证时的本机目录。

工具需要 Python 3.10+ 和 Git，仅使用 Python 标准库。输入是已冻结的填写标注；脚本验证输入与报告摘句后，分别统计两列标签，不判断引用的语义是否正确。

## 运行

在已确认的 WSL Ubuntu-22.04 独立工作树中：

```bash
cd /home/xmdhb/projects/auto-research-report-website-eval174-20261223
python3 -B benchmarks/citation_174/recompute.py
```

默认读取**脚本同目录**的 `samples.json`，不依赖当前目录。指定其他输入可运行：

```bash
python3 -B benchmarks/citation_174/recompute.py /absolute/path/samples.json
```

Markdown 写到标准输出，允许自行重定向到本地任务目录。例如在 WSL shell 中：

```bash
python3 -B benchmarks/citation_174/recompute.py > '/mnt/c/codex/远程开发/社区研报/2026-12-23_174段落引用误引核验/错误对照表.md'
```

退出码：`0` 表示校验通过并输出统计；`1` 表示输入或报告校验失败，只输出校验问题表；`2` 表示命令行参数错误。重定向后也要核对退出码和文件内容。`--repo-root` 可指定报告所在 Git 仓库内的目录，默认从脚本所在目录定位仓库。

## 输入约束

顶层必须为列表，按顺序恰好包含 `S01` 至 `S12` 的 12 个对象。每条以下字段均为必填、非空字符串：

| 字段 | 内容 |
| --- | --- |
| `id` | 固定样本 ID |
| `output` | 固定日报输出的逐字摘句，两种展示共用 |
| `report` | 仓库内 `public/word-reports/.../report.json` 的 POSIX 相对路径 |
| `report_sha256` | 对应版本报告原始字节的 SHA-256，64 位十六进制 |
| `source` | 共用的原始 PR URL，格式为 `https://github.com/owner/repo/pull/正整数` |
| `position` | PR 内的原文定位；URL 本身不带查询或片段 |
| `excerpt` | 原始证据短摘 |
| `number` | 原始数字和单位说明 |
| `model` | 模型条件 |
| `workload` | 负载条件 |
| `comparison` | 比较臂 |
| `scope` | 实验范围 |
| `finding` | 人工核对说明 |
| `doc_label` | 文档级链接的独立填写标签 |
| `para_label` | 段后定位的独立填写标签 |

标签只能为 `数字错引`、`条件错配`、`正确引用`、`无法核定`。缺少任一标签会报错，不从另一列复制或推断。原文未提供的条件可明确填写“原文未提供”等真实说明；工具只核对字符串是否填写，不补造条件。

可附加其他字段，统计忽略额外字段。可选的 `report_commit` 若提供，必须为完整 40 位十六进制哈希，且在本地 Git 中指向提交对象；否则报错。未填写时，将运行开始时的 `HEAD` 解析为完整提交哈希，全部默认报告沿用该快照。

本批全部样本显式填写 `report_commit=617c4042c761599d6c7a297a069a949ae17f909f`。输出列出实际读取的报告提交版本；验收核对该固定对象，不要求当前工作树 HEAD 仍停在取证基线。创建评估提交或后续检出 PR 不改变这批报告来源。

ID 缺失、重复或错序、重复的 `output` + `source` 样本对、路径穿越、非法标签、重复 JSON 字段、非标准 JSON 常量均会报错。不同摘句可引用同一 PR，同一摘句也可针对不同 PR；同一条记录的两种展示始终读取同一个 `output` 和 `source`。

## 报告核验与计数

脚本使用参数列表调用 `git show <完整提交哈希>:<report>`，关闭外部 diff 和文本转换，读取 Git 对象中的原始字节；无需检出 `public` 或扩大稀疏范围。Git 子进程禁用传输协议、惰性抓取、可选锁写入及替换对象；本地缺少对象时失败，不联网补取。

逐份计算原始字节 SHA-256。解析 JSON 后，`output` 须为某一个字符串**值**的逐字子串，包含嵌套对象或列表中的字符串。不会拼接字段，不把键名或数字转成正文，不进行空白或 Unicode 规范化。所有样本通过后才输出统计；不会把校验失败的样本转成“无法核定”。

错误对照表对两种展示分别给出四类数量、可核数及错误率：

- 可核数 = 数字错引 + 条件错配 + 正确引用。
- 可核中错误率 = (数字错引 + 条件错配) / 可核数，以分数和两位小数百分比展示。
- 可核数为 0 时显示“不可算”。
- 分别列出两列的“无法核定”ID，并列出两列标签不同的 ID。

脚本不访问 PR，不验证人工标注的语义，不修改输入。统计结果是否可用于论文，仍需逐个原始来源复核与标注验收。

## 单元测试

```bash
python3 -B -m unittest discover -s benchmarks/citation_174 -p test_recompute.py -v
```

测试只使用内存和系统临时目录中的合成 JSON；Git 边界使用模拟返回值，并单独检查真实 Git 调用参数和禁用网络的环境变量。测试不在仓库保存合成样本，也不执行 `git add`、`git commit` 或 `git push`。测试内的标签、计数与百分比仅用于验证程序，不是论文结果。真实 Git 对象只读冒烟验证的具体环境与结果见本轮任务目录的 `复算说明.md`。


## 本轮真实样本交付（2026-12-23）

Codex 已在本对话按后续授权完成真实选样、公开取证和初标，尚无人独立复核，原先由统筹准备真实样本的分工已经更新。`samples.json` 为本轮固定输入，`freeze_manifest.json` 给出固定报告基线、数据哈希与正式冻结时间；`evidence.json` 为必要短摘和来源元数据，`source_specs.json` 为逐条指定的正文行段及全文哈希。

初标结果：两组均为数字错引 1、条件错配 0、正确引用 8、无法核定 3；可核数 9，错误率 1/9（11.11%）。无法核定均为 S08、S10、S12；两组标签没有分歧。全部结论待李昶吾复核。初标不是独立双人标注，不能据此声称减少生成错误、提高真人查错率或具有总体代表性。

打开 `index.html` 可查看两种展示、逐条标注和证据。`document.html` 只提供文档级 PR 引用，`paragraph.html` 在同一输出后指向本轮事后整理的原段/表行短摘。两份展示的固定输出和原段上下文逐字一致；定位不是系统自动生成。

复算和离线材料验收：

```bash
python3 -B benchmarks/citation_174/recompute.py
python3 -B benchmarks/citation_174/validate_bundle.py
```

`recompute_stdout.md` 是本轮 CLI 原始输出；`comparison.md` 在同一统计表外增加初标与适用范围说明。`recompute_run.json` 记录命令、退出码、输入与标准输出哈希。`capture_log.jsonl` 记录 12 个正文版本取证结果。`unit_tests_run.json` 记录合成数据测试，不能当作论文结果；`VALIDATION.md` / `validation.json` 记录离线材料验收。

`render_materials.py` 只从样本和证据生成静态展示与标注表，不判断或修改标签：

```bash
python3 -B benchmarks/citation_174/render_materials.py
```

可选的公开来源复取使用匿名 GET，仅保留逐条指定短摘；它与始终离线的 recompute.py 分开。请指定新的本地来源目录，脚本拒绝覆盖已有证据；正文哈希变化会失败，不自动更新固定版本或标签：

```bash
python3 -B benchmarks/citation_174/capture_sources.py benchmarks/citation_174/source_specs.json --out '/mnt/c/codex/远程开发/社区研报/2026-12-23_174段落引用误引核验/来源文件/复取证据'
```

评论补查时 API 限流，改为只读公开网页；S03/S08/S10/S12 的已渲染讨论覆盖范围与取证回执见 `discussion_checks.json`。没有保存整页，不把页面动态 HTML 哈希当永久正文版本；未恢复历史正文编辑或未展开线程。补查没有改变初标。

复核者若调整任何标签或解释，应保留本轮固定材料并另存新修订及说明，再复算；不要把无法核定自动转为正确或错误。
