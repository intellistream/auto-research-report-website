# #174 引用标注离线复算

从仓库根目录运行，或对脚本使用任意检出目录的路径。仅需要 Python 3.10+、Git 和 Python 标准库；无须安装依赖、使用个人目录、访问仓库外说明或调用模型。

本地须已包含报告基线 `617c4042c761599d6c7a297a069a949ae17f909f`、修订基线 `dd77519f054f01cd7ee08296838b497e398b81e1` 及所引用的 Git 对象。离线程序禁止 Git 传输和惰性抓取；对象缺失会失败，不会自动补取。

## 当前修订与冻结初版

[当前修订样本](revisions/s03-a100/samples.json) 仅更改 S03 两列标签及硬件缺证解释；[原冻结样本](samples.json)、[原证据](evidence.json)、[原冻结清单](freeze_manifest.json)、原标注与原始执行记录均保留原字节。[保留清单](revisions/s03-a100/initial_records.json) 逐文件记录原提交和 SHA-256，验收会与 Git 基线再次逐字节比较。

```bash
# 当前待审修订
python3 -B benchmarks/citation_174/recompute.py benchmarks/citation_174/revisions/s03-a100/samples.json
# 冻结初版：默认输入保留历史初标
python3 -B benchmarks/citation_174/recompute.py
# 核对修订派生材料，默认只读
python3 -B benchmarks/citation_174/revise_s03.py
# 核对原版、修订版、展示、报告和交付哈希，默认只读
python3 -B benchmarks/citation_174/validate_bundle.py
```

修订真实结果：两列均为数字错引 1、条件错配 0、正确引用 7、无法核定 4，可核数 8，错误率 1/8（12.50%）；无法核定 S03、S08、S10、S12，无两列分歧。原版 1/9（11.11%）只保留为历史初标。S03 的数字和帧数可核，Suite 1 与 A100 的直接关联缺证；按原口径不能自动认定正确或错误。详见 [复查记录](revisions/s03-a100/review.json) 与 [修订对照表](revisions/s03-a100/comparison.md)。

全部为 Codex 初标或修订初标，尚无人独立复核、定案，不是论文最终结论。程序按已填写标签计数，不作语义分类。

## 输出、退出码和可选写入

`recompute.py` 第一个参数可指定其他样本 JSON；默认读取脚本同目录的原 `samples.json`，不依赖当前工作目录。`--repo-root` 可指定报告所在 Git 仓库内的目录。Markdown 写到标准输出，退出码 0 为通过，1 为输入或报告校验失败，2 为参数错误。

如需保存新的本地输出，使用系统临时目录：

```bash
run_dir=$(mktemp -d "${TMPDIR:-/tmp}/citation174.XXXXXXXX")
python3 -B benchmarks/citation_174/recompute.py benchmarks/citation_174/revisions/s03-a100/samples.json > "$run_dir/recompute.md"
python3 -B benchmarks/citation_174/validate_bundle.py --write-receipts "$run_dir/validation"
```

请逐条核对退出码。验收只有显式传入 `--write-receipts NEW_DIRECTORY` 才写回执，目录须位于材料目录之外且尚不存在；拒绝覆盖原始或已存在的回执。默认命令不会修改 `VALIDATION.md`、`validation.json`、交付清单或其他材料。

`revise_s03.py --write` 可从冻结样本创建缺失的四份修订派生材料：样本、标注表、复算输出和对照表。它预先检查所有输出；相同内容不写入，不同内容拒绝覆盖，新的语义修订应另存版本。再次运行不会改动原始材料或既有修订回执。原 `render_materials.py` 仅用于冻结初版静态展示，本轮验收无须运行。

## 输入契约与计算

顶层须按顺序恰好包含 S01 至 S12。每条必填非空字符串：`id`、`output`、`report`、`report_sha256`、`source`、`position`、`excerpt`、`number`、`model`、`workload`、`comparison`、`scope`、`finding`、`doc_label`、`para_label`。标签仅限数字错引、条件错配、正确引用、无法核定；两列独立填写，不自动复制。缺失条件应明确写出，不由程序补造。

`report` 是 `public/word-reports/.../report.json` 相对路径，禁止路径穿越；`report_sha256` 为原始字节的 64 位十六进制 SHA-256；`source` 为无查询或片段的 GitHub PR URL。可选 `report_commit` 为指向本地提交的 40 位哈希，本批全部显式固定为报告基线；其他输入未填写时读取运行开始的 HEAD。缺失、重复或错序 ID、重复摘句/来源对、非法标签、重复 JSON 字段和非标准常量均失败。

程序通过参数列表调用 Git，关闭外部 diff、文本转换、替换对象、可选锁与网络传输。验证原始报告哈希后，摘句必须是解析后某一个 JSON 字符串值的逐字子串，不拼接字段或规范化文本。全部校验通过才计数：

- 可核数＝数字错引＋条件错配＋正确引用。
- 可核中错误率＝（数字错引＋条件错配）/可核数，分数及两位小数百分比；可核数为 0 则不可算。
- 分别列出两列无法核定 ID 以及两列分歧 ID。

## 单测、回执与复查边界

```bash
python3 -B -m unittest discover -s benchmarks/citation_174 -p 'test_*.py' -v
python3 -B -O benchmarks/citation_174/validate_bundle.py
```

原 31 项测试使用合成输入和模拟 Git 边界；新增测试核对 S03 修订、分母变化、不可覆盖、默认只读、显式写入及优化模式下的校验。合成测试不是论文结果。实际命令、时间、退出码、环境、输出哈希及二次运行保留性见 [执行回执](revisions/s03-a100/run_receipt.json)，完整单测日志见 [unit_tests.log](revisions/s03-a100/unit_tests.log)。

公开来源复查只用于形成修订依据，离线复算无需联网。当前正文和公开评论不等于报告生成时的历史正文版本；未恢复编辑历史或未公开实验日志，未重跑原实验。原取证补查记录保留在 [discussion_checks.json](discussion_checks.json)，新增 S03 复查另存 [review.json](revisions/s03-a100/review.json)。

[delivery_manifest.json](delivery_manifest.json) 递归列出本目录全部交付文件（排除其自身和 Python 缓存）的字节数及 SHA-256，包含代码、原始材料及修订回执。验收会检查覆盖范围和每项摘要；原初标的单测、复算与验收回执仍保留，不能当成本轮执行记录。
